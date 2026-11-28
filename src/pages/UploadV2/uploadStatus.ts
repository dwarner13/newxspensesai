/**
 * Upload status lines for Byte, Tag and Prime, derived only from each queue item's result.
 *
 * Owner live defect 2026-11-27 ("LIVE BMO RETEST RESULT", relayed by Prime HQ; the owner's standing
 * rule is that statuses reflect actual results): after a BMO upload was refused as a duplicate, the
 * page said "Byte: All done! / Tag: All categorized! / Prime: Ready for briefing". The old lines only
 * looked at processing / held / allDone, never at failures. Success wording now needs at least one
 * item that actually completed.
 */

export type UploadItemStatus = 'queued' | 'processing' | 'categorizing' | 'complete' | 'held' | 'failed';

export interface UploadItemResult {
  status: UploadItemStatus;
  error?: string;
}

/** The queue's error text for a file refused as already uploaded (UploadPageV2 duplicate check). */
export const DUPLICATE_ERROR = 'Duplicate file';

export interface UploadCounts {
  total: number;
  complete: number;
  held: number;
  failed: number;
  duplicates: number;
  processing: number;
  categorizing: boolean;
  queued: number;
  /** Every item reached a final state (complete, held or failed). */
  finished: boolean;
}

export function countUploads(items: ReadonlyArray<UploadItemResult>): UploadCounts {
  const by = (s: UploadItemStatus) => items.filter(i => i.status === s).length;
  const failedItems = items.filter(i => i.status === 'failed');
  const complete = by('complete');
  const held = by('held');
  const failed = failedItems.length;
  return {
    total: items.length,
    complete,
    held,
    failed,
    duplicates: failedItems.filter(i => i.error === DUPLICATE_ERROR).length,
    processing: by('processing') + by('categorizing'),
    categorizing: items.some(i => i.status === 'categorizing'),
    queued: by('queued'),
    finished: items.length > 0 && complete + held + failed === items.length,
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
  if (c.processing > 0) return `Processing ${Math.min(c.complete + c.held + c.failed + 1, c.total)} of ${c.total}...`;
  if (c.total === 0) return 'Idle — waiting for files';
  if (!c.finished) return 'Ready';
  if (c.complete === c.total) return 'All done!';
  const parts: string[] = [];
  if (c.complete > 0) parts.push(`${c.complete} done`);
  if (c.held > 0) parts.push(`${c.held} ${plural(c.held, 'needs', 'need')} review`);
  parts.push(...failureParts(c));
  return parts.join(' · ');
}

export function tagStatusLine(c: UploadCounts): string {
  if (c.categorizing) return 'Categorizing...';
  if (c.processing > 0) return 'Waiting for Byte...';
  if (!c.finished) return 'Standing by';
  if (c.complete === 0) return c.held > 0 ? 'Waiting for your review' : 'Nothing to categorize';
  if (c.complete === c.total) return 'All categorized!';
  return `Categorized ${c.complete} of ${c.total}`;
}

export function primeStatusLine(c: UploadCounts): string {
  if (c.processing > 0) return 'Waiting...';
  if (!c.finished) return 'Standing by';
  if (c.held > 0) return 'Waiting for review';
  if (c.complete === 0) return 'Nothing new to brief yet';
  return 'Ready for briefing';
}

/** Byte panel header line and pipeline step state. Steps count as done only when an item completed. */
export function panelStatus(c: UploadCounts): { line: string; step: 0 | 1 | 2 | 3; stopped: boolean } {
  if (c.processing > 0) return { line: byteStatusLine(c), step: c.categorizing ? 2 : 1, stopped: false };
  if (c.total === 0) return { line: 'Idle - waiting for files', step: 0, stopped: false };
  if (!c.finished) return { line: 'Ready', step: 0, stopped: false };
  if (c.complete === 0) return { line: byteStatusLine(c), step: 0, stopped: true };
  return { line: c.complete === c.total ? 'All done' : byteStatusLine(c), step: 3, stopped: false };
}
