/**
 * POST /.netlify/functions/approve-statement: the customer's ONE approval of a statement
 * (owner GO "SHARED IMPORT APPROVAL", design §8.3 / §8.9 / §8.10 of SHARED_IMPORT_APPROVAL_PLAN.md).
 *
 * - Only a user JWT. The internal job token is refused, and the user id comes from the token.
 * - Body: { importId, evaluationId, rowsFingerprint, acknowledgement? }: what the approval card showed.
 * - The server re-evaluates NOW from its own reads (never rows posted by the browser):
 *     not found / not yours            → 404
 *     evidence or rows changed         → 409 approval_stale (the card re-reads; never retried on its own)
 *     held, or limited before P4       → 409 not_approvable
 *     ready                            → writes a SIGNED customerApproval and approved_at → 200
 * - Idempotent: approving the same evaluation again returns the existing approval.
 * - It never commits. The card calls commit-import next, which re-checks everything.
 * - The legacy approve-import (approved_at only) does NOT create a customerApproval, so older automatic
 *   callers cannot approve on the customer's behalf.
 */
import type { Handler } from '@netlify/functions';
import { admin } from './_shared/supabase.js';
import { verifyAuth } from './_shared/verifyAuth.js';
import { claimedUserIdMatches, JOB_TOKEN_HEADER } from './_shared/internalJobAuth.js';
import {
  approvalKindFor, approvalSignatureValid, confirmationSet, evaluateReadinessFromInputs, loadReadinessInputs, sameConfirmations, signApproval,
  type CustomerApproval,
} from './_shared/importReadiness.js';

const headers = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const reply = (statusCode: number, body: Record<string, unknown>) => ({ statusCode, headers, body: JSON.stringify(body) });
const ID = /^[0-9a-f-]{8,64}$/i;

export const handler: Handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers, body: '' };
  if (event.httpMethod !== 'POST') return reply(405, { ok: false, error: 'method_not_allowed' });

  const hasJobToken = Object.entries(event.headers || {}).some(([k, v]) => k.toLowerCase() === JOB_TOKEN_HEADER && Boolean(v));
  if (hasJobToken) return reply(401, { ok: false, error: 'Unauthorized' });
  const auth = await verifyAuth(event);
  if (auth.error || !auth.userId) return reply(401, { ok: false, error: 'Unauthorized' });
  const userId = String(auth.userId);

  let body: Record<string, unknown>;
  try { body = JSON.parse(event.body || '{}'); } catch { return reply(400, { ok: false, error: 'invalid_json' }); }
  const claimedHeader = event.headers?.['x-user-id'] || event.headers?.['X-User-Id'];
  if (!claimedUserIdMatches(claimedHeader, userId) || !claimedUserIdMatches(body.userId, userId)) return reply(403, { ok: false, error: 'Forbidden' });

  const importId = String(body.importId || '').trim();
  const evaluationId = String(body.evaluationId || '');
  const fingerprint = String(body.rowsFingerprint || '');
  if (!ID.test(importId) || !/^[0-9a-f]{64}$/.test(evaluationId) || !/^[0-9a-f]{64}$/.test(fingerprint)) {
    return reply(400, { ok: false, error: 'missing_or_invalid_fields' });
  }

  const sb = admin();
  const loaded = await loadReadinessInputs(sb, importId, userId);
  if (!loaded.ok) return loaded.error === 'not_found' ? reply(404, { ok: false, error: 'not_found' }) : reply(503, { ok: false, error: 'approval_check_unavailable', retryable: true });
  const { importRow, extractedData, stagedRows, stagedFetch, stagedTotals } = loaded.inputs;
  if (importRow.status === 'committed') return reply(200, { ok: true, error: 'already_committed', importId });

  const readiness = evaluateReadinessFromInputs({ extractedData, sbd: importRow.statement_breakdown_json, stagedRows, importId, userId, documentId: importRow.document_id, stagedFetch, stagedTotals });
  if (readiness.evaluationId !== evaluationId || readiness.rowsFingerprint !== fingerprint) {
    return reply(409, { ok: false, error: 'approval_stale', importId, readiness });
  }
  const kind = approvalKindFor(readiness);
  if (!kind) return reply(409, { ok: false, error: 'not_approvable', importId, readiness });
  // P4: a limited approval needs the customer's acknowledgement of EXACTLY what the server requires.
  const ack = (body.acknowledgement && typeof body.acknowledgement === 'object' ? body.acknowledgement : null) as { kind?: unknown; confirms?: unknown } | null;
  const required = readiness.requiredConfirmations;
  const given = ack && ack.kind === 'limited_verification' && Array.isArray(ack.confirms) ? ack.confirms : [];
  if ((required.length > 0 || kind === 'limited' || kind === 'customer_attested') && (!ack || ack.kind !== 'limited_verification' || !sameConfirmations(given, required))) {
    return reply(409, { ok: false, error: 'confirmations_required', requiredConfirmations: required, importId, readiness });
  }
  const confirms = confirmationSet(required);

  // Idempotent: the same evaluation already approved.
  const existing = (importRow.statement_breakdown_json as Record<string, unknown> | null)?.customerApproval as CustomerApproval | undefined;
  if (approvalSignatureValid(existing) && existing.evaluationId === evaluationId && existing.rowsFingerprint === fingerprint && existing.userId === userId && existing.importId === importId
    && existing.kind === kind && sameConfirmations(Array.isArray(existing.confirms) ? existing.confirms : [], confirms)) {
    return reply(200, { ok: true, approved: true, kind: existing.kind, importId, readiness });
  }

  const approvedAt = new Date().toISOString();
  const approval = signApproval({ importId, userId, evaluationId, rowsFingerprint: fingerprint, kind, confirms, approvedAt, via: 'user_jwt' });
  if (!approval) {
    // Fails closed: without the server signing secret nothing can be approved (or committed).
    return reply(503, { ok: false, error: 'approval_unavailable', retryable: false });
  }
  // Fresh read immediately before the write; only customerApproval is set (never copied from older reads).
  const { data: fresh, error: freshErr } = await sb.from('imports').select('statement_breakdown_json').eq('id', importId).eq('user_id', userId).maybeSingle();
  if (freshErr || !fresh) return reply(503, { ok: false, error: 'approval_check_unavailable', retryable: true });
  const sbd = (fresh.statement_breakdown_json && typeof fresh.statement_breakdown_json === 'object' ? fresh.statement_breakdown_json : {}) as Record<string, unknown>;
  const { error: writeErr } = await sb.from('imports')
    .update({ statement_breakdown_json: { ...sbd, customerApproval: approval }, approved_at: approvedAt, updated_at: approvedAt })
    .eq('id', importId).eq('user_id', userId);
  if (writeErr) return reply(503, { ok: false, error: 'approval_not_saved', retryable: true });
  return reply(200, { ok: true, approved: true, kind, importId, readiness });
};
