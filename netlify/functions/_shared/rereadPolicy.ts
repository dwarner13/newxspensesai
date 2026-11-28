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
 * Cache (1), "already processed": skipped (no read) unless this is a customer re-read of a document whose
 * evidence is NOT validly sealed. A sealed document is never re-read (nothing to fix, no paid read).
 */
export function skipAsAlreadyProcessed(input: {
  alreadyProcessed: boolean;
  hasUsableCachedEvidence: boolean;
  customerReread: boolean;
  documentSealValid: boolean;
}): boolean {
  if (!input.alreadyProcessed || !input.hasUsableCachedEvidence) return false;
  if (input.customerReread && !input.documentSealValid) return false;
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
