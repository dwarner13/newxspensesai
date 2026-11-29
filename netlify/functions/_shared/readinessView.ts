/**
 * The ONE served readiness view of an import (Prime HQ request; owner GO "FINAL BYTE INTEGRATION": posting-date
 * wording in Byte). import-readiness serves exactly this item to the approval card, and Byte reports the same object,
 * so the card and Byte can never disagree: state, verification, hold sentence + action, re-read offer, the sealed
 * date basis (readiness.evidence.dateBasis) and the evidence summaries.
 *
 * Server reads only; it never approves and never commits. Untouched, server-signed evidence is re-bound to rows the
 * customer edited since (refreshSealIfRowsChanged); forged evidence stays unverified (held).
 */
import { documentSealValid, evaluateReadinessFromInputs, loadReadinessInputs, refreshSealIfRowsChanged } from './importReadiness.js';
import { rereadOffer } from './rereadPolicy.js';
import { holdSentence } from '../../../src/shared/importHoldSentences';
import { isOriginalWithinRetention } from '../../../src/shared/document-access';

type Sb = Parameters<typeof loadReadinessInputs>[0];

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

export async function readinessView(sb: Sb, importId: string, userId: string) {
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
}

export type ReadinessView = Exclude<Awaited<ReturnType<typeof readinessView>>, { error: unknown }>;
