/**
 * POST /.netlify/functions/reread-statement { importId }: the customer's "Re-read statement" action
 * (owner "complete safe reprocessing"; Prime HQ P5 design OK 2026-11-28; plan section 8.15).
 *
 * For a pending import whose document evidence is not validly signed (held 'evidence_unverified'), ONE fresh
 * read of the stored original is started:
 *   - only a customer JWT (an internal job token is refused); the import and document must be the caller's;
 *   - never for a committed import, an import being normalized, a chat document, or a document whose signed
 *     evidence is already valid, EXCEPT (plan 10.9, owner GO) an import held because its transactions could not be
 *     matched against the independent statement text (rows_not_found_in_statement_text / rows_corrected_from_text);
 *   - the original is used only through the owned-storage check and only within the 72-hour retention
 *     window; outside it, or when the file is gone → 410 { action: 'upload_again' } and nothing is read;
 *   - at most REREAD_DAILY_CAP per document per day (429 reread_limit), and the upload rate limit applies;
 *   - the OCR job gets a token with src 'reread-statement' and retry signed in, so ONLY this request makes
 *     the worker bypass its caches. normalize then re-stages only this import's rows and seals the new
 *     evidence; the earlier approval is removed and is void anyway (new evaluation).
 * Residual (plan 8.15): the per-document counter lives in user_documents.metadata, which the browser may be
 * able to write until the least-privilege hardening; the upload rate limit still applies.
 */
import type { Handler } from '@netlify/functions';
import { admin } from './_shared/supabase.js';
import {
  authenticateUser, claimedUserIdMatches, issueJobToken, jobTokenHeaders, JOB_TOKEN_HEADER, verifyOwnership,
  type OwnershipClient,
} from './_shared/internalJobAuth.js';
import { buildInternalFunctionUrl } from './_shared/internalBaseUrl.js';
import { isChatDocumentRow } from './_shared/documentPurpose.js';
import { ownedStoragePath } from './_shared/ownedStorage.js';
import { documentSealValid, evaluateReadinessFromInputs, loadDocumentEvidence, loadReadinessInputs } from './_shared/importReadiness.js';
import { REREAD_DAILY_CAP, REREAD_SRC, rereadOffer, rereadsInLastDay } from './_shared/rereadPolicy.js';
import { checkRateLimit, uploadLimiter } from './_shared/rateLimit.js';
import { isOriginalWithinRetention, ORIGINAL_RETENTION_HOURS } from '../../src/shared/document-access';

const BUCKET = 'docs';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const headers = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const reply = (statusCode: number, body: Record<string, unknown>) => ({ statusCode, headers, body: JSON.stringify(body) });
const uploadAgain = (reason: string) => reply(410, {
  ok: false, error: reason, action: 'upload_again',
  message: `Please upload this statement again. Originals can be re-read for ${ORIGINAL_RETENTION_HOURS} hours after upload.`,
});

export const handler: Handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers, body: '' };
  if (event.httpMethod !== 'POST') return reply(405, { ok: false, error: 'method_not_allowed' });
  // Customer-initiated only: never a job token (no automatic, sync or sweep re-reads).
  const hasJobToken = Object.entries(event.headers || {}).some(([k, v]) => k.toLowerCase() === JOB_TOKEN_HEADER && Boolean(v));
  if (hasJobToken) return reply(401, { ok: false, error: 'Unauthorized' });
  const authn = await authenticateUser(event);
  if (!authn.ok) return reply(401, { ok: false, error: 'Unauthorized' });
  const userId = authn.principal.userId;

  let body: Record<string, unknown>;
  try { body = JSON.parse(event.body || '{}'); } catch { return reply(400, { ok: false, error: 'invalid_json' }); }
  if (!claimedUserIdMatches(body.userId, userId)) return reply(403, { ok: false, error: 'Forbidden' });
  const importId = String(body.importId || '').trim();
  if (!UUID.test(importId)) return reply(400, { ok: false, error: 'invalid_import_id' });

  const sb = admin();
  const { data: imp, error: impErr } = await sb.from('imports')
    .select('id, user_id, status, document_id, statement_breakdown_json').eq('id', importId).eq('user_id', userId).maybeSingle();
  if (impErr) return reply(503, { ok: false, error: 'reread_unavailable', retryable: true });
  if (!imp || !imp.document_id) return reply(404, { ok: false, error: 'not_found' });
  // Copied now: the compare-and-set below must use the status THIS request saw.
  const seenStatus = String(imp.status ?? '');

  const { data: doc, error: docErr } = await sb.from('user_documents').select('*').eq('id', imp.document_id).eq('user_id', userId).maybeSingle();
  if (docErr) return reply(503, { ok: false, error: 'reread_unavailable', retryable: true });
  if (!doc) return reply(404, { ok: false, error: 'not_found' });

  // Plan 10.9: the SAME decision import-readiness uses to offer the action (status, pending, chat document,
  // eligibility incl. the E4 recovery holds with a valid seal, retention, daily cap).
  const sealValid = documentSealValid(String(doc.id), userId, await loadDocumentEvidence(sb, String(doc.id), userId, doc.extracted_data));
  let heldCode: string | null = null;
  if (sealValid) {
    const l = await loadReadinessInputs(sb, importId, userId);
    if (!l.ok) return reply(503, { ok: false, error: 'reread_unavailable', retryable: true });
    heldCode = evaluateReadinessFromInputs({
      extractedData: l.inputs.extractedData, sbd: l.inputs.importRow.statement_breakdown_json, stagedRows: l.inputs.stagedRows, importId, userId,
      documentId: l.inputs.importRow.document_id, stagedFetch: l.inputs.stagedFetch, stagedTotals: l.inputs.stagedTotals,
    }).evidence.held?.code ?? null;
  }
  const meta = (doc.metadata && typeof doc.metadata === 'object' ? doc.metadata : {}) as Record<string, unknown>;
  const offer = rereadOffer({
    importStatus: seenStatus, sbd: imp.statement_breakdown_json, isChatDocument: isChatDocumentRow(doc), documentSealValid: sealValid, heldCode,
    originalWithinRetention: isOriginalWithinRetention(doc.created_at ?? null), rereadsRecorded: meta.rereads,
  });
  if (!offer.allowed) {
    switch (offer.reason) {
      case 'committed': return reply(409, { ok: false, error: 'already_committed' });
      case 'in_progress': return reply(409, { ok: false, error: 'reread_in_progress' });
      case 'not_a_statement': return reply(409, { ok: false, error: 'not_a_statement' });
      case 'not_needed': return reply(409, { ok: false, error: 'reread_not_needed' });
      case 'original_expired': return uploadAgain('original_expired');
      case 'reread_limit': return reply(429, { ok: false, error: 'reread_limit', limit: REREAD_DAILY_CAP, rereadsRemaining: 0, message: 'You can re-read this statement again tomorrow.' });
    }
  }

  const owned = await verifyOwnership(sb as unknown as OwnershipClient, authn.principal, { documentId: String(doc.id), importId });
  if (!owned.ok) return owned.status === 500 ? reply(503, { ok: false, error: 'reread_unavailable', retryable: true }) : reply(403, { ok: false, error: 'Forbidden' });

  // F1: the stored path must be inside the owner's folder before ANY storage call.
  const storagePath = ownedStoragePath(doc.storage_path, userId, { site: 'reread-statement', docId: String(doc.id) });
  if (!storagePath) return reply(403, { ok: false, error: 'storage_path_not_owned' });
  const dir = storagePath.split('/').slice(0, -1).join('/');
  const name = storagePath.split('/').pop() || '';
  const { data: listed, error: listErr } = await sb.storage.from(BUCKET).list(dir, { limit: 100, search: name });
  if (listErr) return reply(503, { ok: false, error: 'reread_unavailable', retryable: true });
  if (!Array.isArray(listed) || !listed.some((f: { name?: string }) => f?.name === name)) return uploadAgain('original_missing');

  const recent = rereadsInLastDay(meta.rereads);
  const rl = await checkRateLimit(uploadLimiter, userId);
  if (!rl.allowed) return reply(429, { ok: false, error: 'rate_limited' });

  let token: string;
  let url: string;
  try {
    token = issueJobToken(owned.proof, { scope: 'ocr.run', src: REREAD_SRC, retry: true });
    url = buildInternalFunctionUrl('smart-import-ocr-background');
  } catch {
    return reply(503, { ok: false, error: 'reread_unavailable', retryable: true });
  }

  // Claim the import (compare-and-set on its current status): a concurrent re-read or commit loses.
  const now = new Date().toISOString();
  const sbd = { ...((imp.statement_breakdown_json || {}) as Record<string, unknown>) };
  delete sbd.customerApproval; // void anyway (the evaluation changes); removed so nothing reads it as current
  sbd.reread = { pending: true, requestedAt: now };
  const { data: claimed, error: claimErr } = await sb.from('imports')
    .update({ status: 'ocr_processing', statement_breakdown_json: sbd, updated_at: now })
    .eq('id', importId).eq('user_id', userId).eq('status', seenStatus).select('id');
  if (claimErr) return reply(503, { ok: false, error: 'reread_unavailable', retryable: true });
  if (!Array.isArray(claimed) || claimed.length === 0) return reply(409, { ok: false, error: 'reread_in_progress' });
  await sb.from('user_documents')
    .update({ status: 'ocr_processing', metadata: { ...meta, rereads: [...recent, now] }, updated_at: now })
    .eq('id', doc.id).eq('user_id', userId);

  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...jobTokenHeaders(token) },
      body: JSON.stringify({ docId: doc.id, importRunId: `reread-${importId}-${Date.now()}`, source: REREAD_SRC, caller: REREAD_SRC }),
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    // The background function may still have started; the card follows import-readiness either way.
  }
  return reply(202, { ok: true, started: true, importId, rereadsToday: recent.length + 1, limit: REREAD_DAILY_CAP, rereadsRemaining: Math.max(0, REREAD_DAILY_CAP - recent.length - 1) });
};
