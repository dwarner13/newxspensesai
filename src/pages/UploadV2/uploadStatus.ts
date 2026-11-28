/**
 * Upload status lines for Byte, Tag and Prime, derived only from server results.
 *
 * Owner live defect 2026-11-27 ("LIVE BMO RETEST RESULT"): a BMO upload refused as a duplicate
 * showed "Byte: All done! / Tag: All categorized! / Prime: Ready for briefing".
 * Owner "UPLOAD CENTRE STATUS" 2026-11-27 (direct): Tag distinguishes completed / needs review /
 * failed / nothing to categorize from actual server confirmation, and Prime's readiness reflects
 * actual available financial data; no separate status system, reuse existing server results.
 * Sources agreed with Tag HQ and Prime HQ:
 * - per statement: the import-scoped apply-category-rules call (non-200, ok !== true or a throw =
 *   failed; its counts are NOT used, they can describe other imports), the committed transaction
 *   count and the import status;
 * - per batch, after commit: financial-summary scoped to the batch's committed importIds
 *   (needsReview, status, transactionCount, dataQuality.allowed.recordedTotals).
 */

import type { SummaryResult } from '@/lib/financialSummary';

/**
 * 'awaiting': processing finished and the statement waits for the customer on its approval card
 * (shared import approval, owner GO 2026-11-28). Nothing is in the ledger until they approve.
 */
export type UploadItemStatus = 'queued' | 'processing' | 'categorizing' | 'awaiting' | 'complete' | 'held' | 'failed';

/** Per statement, from the server: did the import-scoped categorization run, and was anything committed. */
/**
 * After an approved import, commit-import hands the statement to Tag (plan §8.12) and the card follows
 * it: 'pending' while the card follows, 'continuing' when Tag hadn't finished after the card's checks.
 */
export type CategorizationOutcome = 'ran' | 'failed' | 'nothing' | 'pending' | 'continuing';

export interface UploadItemResult {
  status: UploadItemStatus;
  error?: string;
  categorization?: CategorizationOutcome;
}

/** The queue's error text for a file refused as already uploaded (UploadPageV2 duplicate check). */
export const DUPLICATE_ERROR = 'Duplicate file';

/** financial-summary for the batch's committed imports, read once after the batch finishes. */
export type BatchSummary =
  | { state: 'none' }
  /** The finished batch committed no statement with transactions: nothing to read. */
  | { state: 'empty' }
  | { state: 'loading' }
  | { state: 'verified' | 'verified_zero'; transactionCount: number; recordedTotalsAllowed: boolean; needsReviewCount: number; needsReviewComplete: boolean }
  | { state: 'partial' | 'unavailable' };

export interface UploadCounts {
  total: number;
  complete: number;
  held: number;
  failed: number;
  duplicates: number;
  processing: number;
  categorizing: boolean;
  queued: number;
  /** Waiting for the customer on an approval card. */
  awaiting: number;
  /** Imported statements Tag is still working on (card following / continuing later). */
  categorizationPending: number;
  categorizationContinuing: number;
  /** Completed statements whose import-scoped categorization ran / failed / had nothing committed. */
  categorizationRan: number;
  categorizationFailed: number;
  nothingToCategorize: number;
  /** Every item reached a final state (complete, awaiting, held or failed). */
  finished: boolean;
}

export function countUploads(items: ReadonlyArray<UploadItemResult>): UploadCounts {
  const by = (s: UploadItemStatus) => items.filter(i => i.status === s).length;
  const failedItems = items.filter(i => i.status === 'failed');
  const completeItems = items.filter(i => i.status === 'complete');
  const complete = completeItems.length;
  const held = by('held');
  const failed = failedItems.length;
  const awaiting = by('awaiting');
  return {
    total: items.length,
    complete,
    held,
    failed,
    duplicates: failedItems.filter(i => i.error === DUPLICATE_ERROR).length,
    processing: by('processing') + by('categorizing'),
    categorizing: items.some(i => i.status === 'categorizing'),
    queued: by('queued'),
    awaiting,
    categorizationPending: completeItems.filter(i => i.categorization === 'pending').length,
    categorizationContinuing: completeItems.filter(i => i.categorization === 'continuing').length,
    categorizationRan: completeItems.filter(i => i.categorization === 'ran').length,
    // A completed statement with no recorded outcome is not confirmed: count it as failed.
    categorizationFailed: completeItems.filter(i => i.categorization === 'failed' || i.categorization === undefined).length,
    nothingToCategorize: completeItems.filter(i => i.categorization === 'nothing').length,
    finished: items.length > 0 && complete + awaiting + held + failed === items.length,
  };
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/** "2 already uploaded, skipped" / "1 couldn't be processed" — failures, duplicates named apart. */
function failureParts(c: UploadCounts): string[] {
  const parts: string[] = [];
  if (c.duplicates > 0) parts.push(`${c.duplicates} already uploaded, skipped`);
  const other = c.failed - c.duplicates;
  if (other > 0) parts.push(`${other} couldn't be processed`);
  return parts;
}

export function byteStatusLine(c: UploadCounts): string {
  if (c.processing > 0) return `Processing ${Math.min(c.complete + c.awaiting + c.held + c.failed + 1, c.total)} of ${c.total}...`;
  if (c.total === 0) return 'Idle — waiting for files';
  if (!c.finished) return 'Ready';
  if (c.complete === c.total) return 'All done!';
  const parts: string[] = [];
  if (c.complete > 0) parts.push(`${c.complete} done`);
  if (c.awaiting > 0) parts.push(`${c.awaiting} waiting for you`);
  if (c.held > 0) parts.push(`${c.held} ${plural(c.held, 'needs', 'need')} review`);
  parts.push(...failureParts(c));
  return parts.join(' · ');
}

export function tagStatusLine(c: UploadCounts, batch: BatchSummary = { state: 'none' }): string {
  if (c.categorizing) return 'Categorizing...';
  if (c.processing > 0) return 'Waiting for Byte...';
  if (!c.finished) return 'Standing by';
  if (c.complete === 0) return c.awaiting > 0 ? 'Waiting for your approval' : c.held > 0 ? 'Waiting for your review' : 'Nothing to categorize';
  if (c.categorizationPending > 0) return 'Categorizing...';
  const continuingPart = c.categorizationContinuing > 0
    ? `Still categorizing ${c.categorizationContinuing} ${plural(c.categorizationContinuing, 'statement', 'statements')}`
    : null;
  if (c.categorizationRan === 0 && c.categorizationFailed === 0) return continuingPart ?? 'Nothing to categorize';
  const failedPart = c.categorizationFailed > 0
    ? `${c.categorizationFailed} ${plural(c.categorizationFailed, "statement couldn't", "statements couldn't")} be categorized`
    : null;
  if (c.categorizationRan === 0) return failedPart ?? "Couldn't confirm categorization";
  if (batch.state === 'loading' || batch.state === 'none') return failedPart ? `Checking categories... · ${failedPart}` : 'Checking categories...';
  if ((batch.state !== 'verified' && batch.state !== 'verified_zero') || !batch.needsReviewComplete) {
    return failedPart ? `Couldn't confirm categorization · ${failedPart}` : "Couldn't confirm categorization";
  }
  const parts: string[] = [];
  if (continuingPart) parts.push(continuingPart);
  if (batch.needsReviewCount > 0) parts.push(`${batch.needsReviewCount} ${plural(batch.needsReviewCount, 'transaction needs', 'transactions need')} review`);
  if (failedPart) parts.push(failedPart);
  return parts.length > 0 ? parts.join(' · ') : 'Categorization complete';
}

export function primeStatusLine(c: UploadCounts, batch: BatchSummary = { state: 'none' }): string {
  if (c.processing > 0) return 'Waiting...';
  if (!c.finished) return 'Standing by';
  if (c.held > 0) return 'Waiting for review';
  if (c.complete === 0) return c.awaiting > 0 ? 'Waiting for your approval' : 'Nothing new to brief yet';
  // Prime HQ 2026-11-27: ready = verified AND transactionCount > 0 AND recordedTotals allowed.
  switch (batch.state) {
    case 'empty':
      return 'Nothing new to brief yet';
    case 'none':
    case 'loading':
      return 'Checking your figures...';
    case 'verified':
      if (batch.transactionCount > 0 && batch.recordedTotalsAllowed) return 'Ready for briefing';
      return batch.transactionCount === 0 ? 'Nothing new to brief yet' : "Some figures couldn't be read yet — Prime will wait for a complete read";
    case 'verified_zero':
      return 'Nothing new to brief yet';
    case 'partial':
      return "Some figures couldn't be read yet — Prime will wait for a complete read";
    case 'unavailable':
    default:
      return "Couldn't load your figures right now";
  }
}

/** Byte panel header line and pipeline step state. Steps count as done only when an item completed. */
export function panelStatus(c: UploadCounts): { line: string; step: 0 | 1 | 2 | 3; stopped: boolean } {
  if (c.processing > 0) return { line: byteStatusLine(c), step: c.categorizing ? 2 : 1, stopped: false };
  if (c.total === 0) return { line: 'Idle - waiting for files', step: 0, stopped: false };
  if (!c.finished) return { line: 'Ready', step: 0, stopped: false };
  if (c.complete === 0) return { line: byteStatusLine(c), step: 0, stopped: true };
  return { line: c.complete === c.total ? 'All done' : byteStatusLine(c), step: 3, stopped: false };
}

/** Reads a financial-summary result for the batch into BatchSummary. Never invents figures. */
export function batchSummaryFrom(result: SummaryResult): BatchSummary {
  if (result.status === 'verified' || result.status === 'verified_zero') {
    const s = result.summary;
    const nr = s.needsReview;
    return {
      state: result.status,
      transactionCount: s.transactionCount,
      recordedTotalsAllowed: s.dataQuality?.allowed?.recordedTotals === true,
      needsReviewCount: nr && typeof nr.count === 'number' ? nr.count : s.needsReviewCount,
      // No served needsReview, or a null count, = not confirmed (never assume a complete read).
      needsReviewComplete: !!nr && nr.complete === true && typeof nr.count === 'number',
    };
  }
  if (result.status === 'partial') return { state: 'partial' };
  if (result.status === 'no_data') return { state: 'verified_zero', transactionCount: 0, recordedTotalsAllowed: false, needsReviewCount: 0, needsReviewComplete: true };
  return { state: 'unavailable' };
}
