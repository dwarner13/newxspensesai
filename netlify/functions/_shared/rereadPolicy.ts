/**
 * Safe reprocessing ("Re-read statement"): owner "complete safe reprocessing"; Prime HQ P5 design OK
 * (2026-11-28), conditions 1-6, design in SHARED_IMPORT_APPROVAL_PLAN.md section 8.15.
 *
 * An older pending import whose document was never signed by the OCR worker (or whose signed evidence is
 * invalid) stays held as 'evidence_unverified'. The customer can ask for ONE fresh read of the stored original:
 *   - customer-initiated only (the reread-statement endpoint, with the customer's JWT); never automatic,
 *     never by sync, never in a sweep;
 *   - the original is read only through the owned-storage check and only within the 72-hour retention
 *     window; otherwise the customer is asked to upload the statement again (no read);
 *   - the fresh run gets a new run id and document seal; normalize re-stages ONLY this uncommitted import's
 *     staged rows and seals the new evidence; any earlier customer approval is void (new evaluation);
 *   - at most REREAD_DAILY_CAP re-reads per document per day.
 * These are the pure decisions; the endpoint, the OCR worker and normalize call them.
 */

/** The job-token `src` of a customer re-read. Only reread-statement issues it (with retry signed in). */
export const REREAD_SRC = 'reread-statement';
export const REREAD_DAILY_CAP = 3;
const DAY_MS = 24 * 3600 * 1000;

/** True only for a job token issued by reread-statement with retry signed in. */
export function isCustomerReread(claims: { src?: unknown } | null | undefined, retryAllowed: boolean): boolean {
  return retryAllowed === true && claims?.src === REREAD_SRC;
}

/**
 * Cache (1), "already processed": skipped (no read) unless this is a CUSTOMER re-read (its token exists only after
 * rereadOffer allowed it). Nothing else ever triggers a fresh paid read.
 */
export function skipAsAlreadyProcessed(input: {
  alreadyProcessed: boolean;
  hasUsableCachedEvidence: boolean;
  customerReread: boolean;
  documentSealValid: boolean;
}): boolean {
  if (!input.alreadyProcessed || !input.hasUsableCachedEvidence) return false;
  // A customer re-read token is issued only after rereadOffer allowed it (an unsigned document, or plan 10.9's
  // recovery holds with a valid seal), so it always reads fresh. Without that token: never re-read automatically.
  if (input.customerReread) return false;
  return true;
}

/**
 * Cache (2), the user + file_hash ocr_jobs result: never applied to a STATEMENT document. Its text would have
 * to be re-signed for another document, and ocr_jobs may be browser-writable until the least-privilege access
 * check shows otherwise; re-signing would launder whatever was written there. A same-file statement
 * re-upload therefore does a fresh read (one paid read; recorded in plan 8.15). Chat documents keep the cache
 * (they are never imported, so they carry no import evidence).
 */
export function mayApplyOcrJobCache(input: { isChatDocument: boolean }): boolean {
  return input.isChatDocument === true;
}

/** Re-reads recorded in the last 24 hours (ISO timestamps; anything unparsable is ignored). */
export function rereadsInLastDay(recorded: unknown, now: Date = new Date()): string[] {
  if (!Array.isArray(recorded)) return [];
  const t0 = now.getTime() - DAY_MS;
  return recorded.filter((x): x is string => typeof x === 'string' && Number.isFinite(Date.parse(x)) && Date.parse(x) > t0 && Date.parse(x) <= now.getTime());
}

/** Import statuses from which a re-read may start (never committed, never mid-normalization). */
export function rereadableImportStatus(status: unknown): boolean {
  const s = String(status || '').toLowerCase();
  return s !== '' && s !== 'committed' && s !== 'normalizing';
}

/** A re-read that has not finished blocks another (one paid read at a time); after this long it may be retried. */
export const REREAD_PENDING_STALE_MS = 15 * 60 * 1000;
export function rereadPending(sbd: unknown, now: Date = new Date()): boolean {
  const r = ((sbd && typeof sbd === 'object' ? sbd : {}) as { reread?: { pending?: unknown; requestedAt?: unknown } }).reread;
  if (!r || r.pending !== true) return false;
  const t = typeof r.requestedAt === 'string' ? Date.parse(r.requestedAt) : NaN;
  return !Number.isFinite(t) || now.getTime() - t < REREAD_PENDING_STALE_MS;
}

/**
 * Plan 10.9 (owner GO 2026-11-28: "one paid re-reading per explicit customer request, limited to three per
 * statement per day"; Prime HQ + AI Architecture HQ): a statement held because its transactions could not be matched
 * against the independent statement text may be re-read even though its evidence is validly signed. The fresh run is
 * checked by E4 against the NEW independent text; a second Claude reading alone never counts.
 */
export const REREAD_RECOVERY_HOLDS: ReadonlySet<string> = new Set(['rows_not_found_in_statement_text', 'rows_corrected_from_text']);

export type RereadOffer = {
  allowed: boolean;
  reason: 'ok' | 'committed' | 'in_progress' | 'not_a_statement' | 'not_needed' | 'original_expired' | 'reread_limit';
  /** What the card offers: 'reread' (accepted now), 'retry' (cap reached: again tomorrow), 'upload_again' (past retention). */
  action: 'reread' | 'retry' | 'upload_again' | 'none';
  rereadsRemaining: number;
};

/**
 * The ONE decision (Arch HQ addition 5): import-readiness offers exactly what reread-statement accepts. (The
 * endpoint additionally confirms the stored file exists; if it is gone it answers upload_again.)
 */
export function rereadOffer(input: {
  importStatus: unknown; sbd: unknown; isChatDocument: boolean; documentSealValid: boolean; heldCode: string | null | undefined;
  originalWithinRetention: boolean; rereadsRecorded: unknown; now?: Date;
}): RereadOffer {
  const remaining = Math.max(0, REREAD_DAILY_CAP - rereadsInLastDay(input.rereadsRecorded, input.now).length);
  const no = (reason: RereadOffer['reason'], action: RereadOffer['action'] = 'none'): RereadOffer => ({ allowed: false, reason, action, rereadsRemaining: remaining });
  const s = String(input.importStatus || '').toLowerCase();
  if (s === 'committed') return no('committed');
  if (!rereadableImportStatus(s) || rereadPending(input.sbd, input.now)) return no('in_progress');
  if (input.isChatDocument) return no('not_a_statement');
  const eligible = !input.documentSealValid || REREAD_RECOVERY_HOLDS.has(String(input.heldCode || ''));
  if (!eligible) return no('not_needed');
  if (!input.originalWithinRetention) return no('original_expired', 'upload_again');
  if (remaining <= 0) return no('reread_limit', 'retry');
  return { allowed: true, reason: 'ok', action: 'reread', rereadsRemaining: remaining };
}
