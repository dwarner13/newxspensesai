/**
 * GET /.netlify/functions/import-readiness: the approval card's read (owner GO "SHARED IMPORT APPROVAL";
 * design §8.8-3, requested by UI/UX Studio).
 *
 *   ?importId=<id>  → that statement's current evaluation (owner only)
 *   (no id)         → the caller's statements that are not committed yet, each with its evaluation
 *                     (newest first, at most 20), so the Upload Centre and Statement history can list
 *                     "Waiting for your approval" after a reload.
 *
 * - Only a user JWT (the internal job token → 401). Every read is scoped to the caller's user id.
 * - It evaluates NOW from server reads (never rows posted by the browser). Untouched, server-signed evidence
 *   is re-bound to rows the customer edited since; forged evidence stays unverified (held).
 * - It never approves and never commits.
 */
import type { Handler } from '@netlify/functions';
import { admin } from './_shared/supabase.js';
import { verifyAuth } from './_shared/verifyAuth.js';
import { JOB_TOKEN_HEADER } from './_shared/internalJobAuth.js';
import { documentSealValid, evaluateReadinessFromInputs, loadReadinessInputs, refreshSealIfRowsChanged } from './_shared/importReadiness.js';
import { rereadOffer } from './_shared/rereadPolicy.js';
import { holdSentence } from '../../src/shared/importHoldSentences';
import { isOriginalWithinRetention } from '../../src/shared/document-access';

const headers = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
};
const reply = (statusCode: number, body: Record<string, unknown>) => ({ statusCode, headers, body: JSON.stringify(body) });
const ID = /^[0-9a-f-]{8,64}$/i;
const MAX_LIST = 20;

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
function statementLabels(inputs: { importRow: { filename?: string | null; issuer?: string | null; created_at?: string | null; statement_breakdown_json: unknown } }) {
  const sbd = (inputs.importRow.statement_breakdown_json || {}) as Record<string, unknown>;
  const meta = (sbd.statement_meta && typeof sbd.statement_meta === 'object' ? sbd.statement_meta : {}) as Record<string, unknown>;
  const start = str(meta.period_start);
  const end = str(meta.period_end);
  return {
    fileName: str(inputs.importRow.filename),
    institution: str(inputs.importRow.issuer) ?? str(meta.issuer),
    accountLast4: str(meta.account_last4),
    period: start || end ? { start, end } : null,
    uploadedAt: str(inputs.importRow.created_at),
  };
}

export const handler: Handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers, body: '' };
  if (event.httpMethod !== 'GET') return reply(405, { ok: false, error: 'method_not_allowed' });
  const hasJobToken = Object.entries(event.headers || {}).some(([k, v]) => k.toLowerCase() === JOB_TOKEN_HEADER && Boolean(v));
  if (hasJobToken) return reply(401, { ok: false, error: 'Unauthorized' });
  const auth = await verifyAuth(event);
  if (auth.error || !auth.userId) return reply(401, { ok: false, error: 'Unauthorized' });
  const userId = String(auth.userId);
  const sb = admin();

  const evaluateOne = async (importId: string) => {
    const loaded = await loadReadinessInputs(sb, importId, userId);
    if (!loaded.ok) return { importId, error: loaded.error };
    const inputs = await refreshSealIfRowsChanged(sb, loaded.inputs, importId, userId);
    const readiness = evaluateReadinessFromInputs({
      extractedData: inputs.extractedData, sbd: inputs.importRow.statement_breakdown_json, stagedRows: inputs.stagedRows, importId, userId,
      documentId: inputs.importRow.document_id, stagedFetch: inputs.stagedFetch, stagedTotals: inputs.stagedTotals,
    });
    const approval = ((inputs.importRow.statement_breakdown_json || {}) as Record<string, unknown>).customerApproval as { evaluationId?: string } | undefined;
    const originalWithinRetention = isOriginalWithinRetention(inputs.documentCreatedAt ?? null);
    // Plan 10.9 (Arch HQ addition 5): the SAME decision reread-statement uses to accept.
    const offer = rereadOffer({
      importStatus: inputs.importRow.status, sbd: inputs.importRow.statement_breakdown_json, isChatDocument: Boolean(inputs.isChatDocument),
      documentSealValid: documentSealValid(inputs.importRow.document_id, userId, inputs.extractedData), heldCode: readiness.evidence.held?.code ?? null,
      originalWithinRetention, rereadsRecorded: inputs.documentMetadata?.rereads,
    });
    return {
      importId,
      status: inputs.importRow.status,
      readiness,
      // Approved for THIS evaluation (the card then only needs to commit); never shown as approved otherwise.
      approvedCurrent: Boolean(approval && approval.evaluationId === readiness.evaluationId),
      // After commit: Byte's notice and Tag's categorization status (the card continues Tag while it is
      // pending / incomplete / timeout; 'finished' only when Tag answered ok && complete).
      postCommit: ((inputs.importRow.statement_breakdown_json || {}) as Record<string, unknown>).postCommit ?? null,
      // Whether the stored original can still be re-read (72 h); the card's sentence and ONE action come from
      // the shared holdSentence (plan 8.16), never decided by the card.
      originalWithinRetention,
      // Card titles (UI/UX): from the server only, never parsed in the browser (same sources as byte_import_status).
      ...statementLabels(inputs),
      hold: readiness.evidence.held ? holdSentence(readiness.evidence.held.code, readiness.evidence.held.details as Record<string, unknown> | null, { originalWithinRetention, rereadAction: offer.action }) : null,
      reread: { action: offer.action, allowed: offer.allowed, reason: offer.reason },
      rereadsRemaining: offer.rereadsRemaining,
    };
  };

  const one = String(event.queryStringParameters?.importId || '').trim();
  if (one) {
    if (!ID.test(one)) return reply(400, { ok: false, error: 'invalid_import_id' });
    const r = await evaluateOne(one);
    if ('error' in r) return r.error === 'not_found' ? reply(404, { ok: false, error: 'not_found' }) : reply(503, { ok: false, error: 'readiness_unavailable', retryable: true });
    return reply(200, { ok: true, item: r });
  }

  const { data: rows, error } = await sb.from('imports')
    .select('id, status, created_at')
    .eq('user_id', userId)
    .in('status', ['parsed', 'parsed_unreconciled'])
    .is('deleted_at', null)
    .order('created_at', { ascending: false })
    .limit(MAX_LIST);
  if (error) return reply(503, { ok: false, error: 'readiness_unavailable', retryable: true });
  const items = [];
  for (const row of rows || []) items.push(await evaluateOne(String(row.id)));
  return reply(200, { ok: true, items });
};
