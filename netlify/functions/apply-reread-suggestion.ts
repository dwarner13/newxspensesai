/**
 * POST /.netlify/functions/apply-reread-suggestion { importId, suggestionId, decision: 'accept' | 'keep', evaluationId }
 * E5 Tier A (plan 10, 10.7, 10.8; Prime HQ + AI Architecture HQ).
 *
 * - Customer JWT only (a job token is refused); the import must be the caller's and not committed.
 * - R2: only the suggestion ID is sent. The server applies the value from the SEALED E4 evidence, and only for the
 *   evaluation the card showed (a different current evaluation, an unknown id or one already decided → 409).
 * - Accept: the staged row is corrected (or the missing row added) with a text_only marker
 *   { correctedFrom, acceptedBy, acceptedAt, secondReadingAgreed: false }. Such a row is never 'matched': the
 *   statement is held 'rows_corrected_from_text' (joint default) until a second reading agrees.
 * - Keep: recorded; the statement stays as it is.
 * - Either way the rows' new fingerprint means a new evaluation; any earlier approval no longer applies.
 */
import type { Handler } from '@netlify/functions';
import { admin } from './_shared/supabase.js';
import { verifyAuth } from './_shared/verifyAuth.js';
import { claimedUserIdMatches, JOB_TOKEN_HEADER } from './_shared/internalJobAuth.js';
import {
  evaluateReadinessFromInputs, loadReadinessInputs, refreshSealIfRowsChanged, signRereadDecisions, verifiedRereadDecisions, type RereadDecision,
} from './_shared/importReadiness.js';
import { rowMatchKey, type RereadSuggestion } from './_shared/transactionMatch.js';

const headers = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const reply = (statusCode: number, body: Record<string, unknown>) => ({ statusCode, headers, body: JSON.stringify(body) });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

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
  if (!claimedUserIdMatches(body.userId, userId)) return reply(403, { ok: false, error: 'Forbidden' });
  const importId = String(body.importId || '').trim();
  const suggestionId = String(body.suggestionId || '');
  const evaluationId = String(body.evaluationId || '');
  const decision = body.decision === 'accept' || body.decision === 'keep' ? body.decision : null;
  if (!UUID.test(importId) || !/^[0-9a-f]{32}$/.test(suggestionId) || !/^[0-9a-f]{64}$/.test(evaluationId) || !decision) {
    return reply(400, { ok: false, error: 'missing_or_invalid_fields' });
  }

  const sb = admin();
  const loaded = await loadReadinessInputs(sb, importId, userId);
  if (!loaded.ok) return loaded.error === 'not_found' ? reply(404, { ok: false, error: 'not_found' }) : reply(503, { ok: false, error: 'suggestion_unavailable', retryable: true });
  const { importRow, extractedData, stagedRows, stagedFetch, stagedTotals } = loaded.inputs;
  if (importRow.status === 'committed') return reply(409, { ok: false, error: 'already_committed' });
  const readiness = evaluateReadinessFromInputs({ extractedData, sbd: importRow.statement_breakdown_json, stagedRows, importId, userId, documentId: importRow.document_id, stagedFetch, stagedTotals });
  if (readiness.evaluationId !== evaluationId) return reply(409, { ok: false, error: 'suggestion_stale', readiness });
  if (readiness.reason === 'evidence_unverified') return reply(409, { ok: false, error: 'suggestion_stale', readiness }); // only SEALED evidence is applied

  const sbd = (importRow.statement_breakdown_json || {}) as Record<string, unknown>;
  const suggestions = ((sbd.transactionMatch as { suggestions?: RereadSuggestion[] } | undefined)?.suggestions) || [];
  const sug = suggestions.find((x) => x.id === suggestionId);
  if (!sug) return reply(409, { ok: false, error: 'suggestion_stale', readiness });
  // Only the SIGNED decision record counts (a forged or deleted one is treated as empty, never as a decision).
  if (verifiedRereadDecisions(sbd.rereadDecisions, importId, userId).some((d) => d.suggestionId === suggestionId)) {
    return reply(409, { ok: false, error: 'already_decided', readiness });
  }

  const now = new Date().toISOString();
  let afterKey: string | null = null;
  if (decision === 'accept') {
    const marker = { correctedFrom: { suggestionId, kind: sug.kind, source: 'statement_text', beforeKey: sug.rowKey }, acceptedBy: userId, acceptedAt: now, secondReadingAgreed: false };
    if (sug.kind === 'correction') {
      const targets = stagedRows.filter((r) => sug.rowKey && rowMatchKey((r.data_json || {}) as Record<string, unknown>) === sug.rowKey);
      if (targets.length !== 1) return reply(409, { ok: false, error: 'suggestion_stale', readiness });
      const dj = (targets[0].data_json || {}) as Record<string, unknown>;
      const applied = { ...dj, amount: sug.amount, type: sug.type, ...marker };
      const { error } = await sb.from('transactions_staging')
        .update({ data_json: applied })
        .eq('id', targets[0].id).eq('import_id', importId).eq('user_id', userId);
      if (error) return reply(503, { ok: false, error: 'suggestion_not_applied', retryable: true });
      afterKey = rowMatchKey(applied);
    } else {
      const currency = ((stagedRows[0]?.data_json || {}) as { currency?: unknown }).currency ?? 'CAD';
      const added = { date: sug.date, posted_at: new Date(`${sug.date}T00:00:00Z`).toISOString(), merchant: sug.description, description: sug.description, amount: sug.amount, type: sug.type, currency, category: null, ...marker };
      // Idempotent (Arch / Prime: double-accept race): one row per suggestion via the existing (import_id, hash) key.
      const { error } = await sb.from('transactions_staging').upsert(
        { import_id: importId, user_id: userId, hash: `reread-${suggestionId}`, data_json: added },
        { onConflict: 'import_id,hash', ignoreDuplicates: true },
      );
      if (error) return reply(503, { ok: false, error: 'suggestion_not_applied', retryable: true });
      afterKey = rowMatchKey(added);
    }
  }
  // Record the decision in the SERVER-SIGNED record (fresh read; only rereadDecisions is set).
  const { data: fresh } = await sb.from('imports').select('statement_breakdown_json').eq('id', importId).eq('user_id', userId).maybeSingle();
  const freshSbd = (fresh?.statement_breakdown_json && typeof fresh.statement_breakdown_json === 'object' ? fresh.statement_breakdown_json : {}) as Record<string, unknown>;
  const entries: RereadDecision[] = [
    ...verifiedRereadDecisions(freshSbd.rereadDecisions, importId, userId).filter((d) => d.suggestionId !== suggestionId),
    { suggestionId, decision, beforeKey: sug.rowKey, afterKey, at: now },
  ];
  const signedRecord = signRereadDecisions(importId, userId, entries);
  if (!signedRecord) return reply(503, { ok: false, error: 'suggestion_unavailable', retryable: false });
  await sb.from('imports').update({ statement_breakdown_json: { ...freshSbd, rereadDecisions: signedRecord }, updated_at: now })
    .eq('id', importId).eq('user_id', userId);

  // The server re-binds its own (untouched) evidence to the edited rows; then the new evaluation is served.
  const reloaded = await loadReadinessInputs(sb, importId, userId);
  if (!reloaded.ok) return reply(200, { ok: true, decision, importId });
  const inputs = await refreshSealIfRowsChanged(sb, reloaded.inputs, importId, userId);
  const next = evaluateReadinessFromInputs({
    extractedData: inputs.extractedData, sbd: inputs.importRow.statement_breakdown_json, stagedRows: inputs.stagedRows, importId, userId,
    documentId: inputs.importRow.document_id, stagedFetch: inputs.stagedFetch, stagedTotals: inputs.stagedTotals,
  });
  return reply(200, { ok: true, decision, importId, readiness: next });
};
