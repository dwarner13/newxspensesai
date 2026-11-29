/**
 * Owner live defect 2026-11-27 ("LIVE BMO RETEST RESULT") and owner "UPLOAD CENTRE STATUS"
 * 2026-11-27: statuses reflect actual server results. Tag distinguishes categorization completed /
 * transactions need review / categorization failed / nothing to categorize; Prime's readiness
 * reflects actual available financial data (financial-summary for the batch's committed imports).
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
  countUploads, byteStatusLine, tagStatusLine, primeStatusLine, panelStatus, batchSummaryFrom,
  DUPLICATE_ERROR, type UploadItemResult, type BatchSummary,
} from '../uploadStatus';

const verified = (over: Partial<Extract<BatchSummary, { state: 'verified' }>> = {}): BatchSummary => ({
  state: 'verified', transactionCount: 40, recordedTotalsAllowed: true, needsReviewCount: 0, needsReviewComplete: true, ...over,
});
const lines = (items: UploadItemResult[], batch: BatchSummary = { state: 'none' }) => {
  const c = countUploads(items);
  return { byte: byteStatusLine(c), tag: tagStatusLine(c, batch), prime: primeStatusLine(c, batch), panel: panelStatus(c) };
};
const SUCCESS = /All done|Categorization complete|Ready for briefing/;
const ran: UploadItemResult = { status: 'complete', categorization: 'ran' };

describe('duplicates and failures (BMO live defect)', () => {
  it('duplicate-only queue claims no success', () => {
    const l = lines([{ status: 'failed', error: DUPLICATE_ERROR }]);
    expect(l.byte).toBe('1 already uploaded, skipped');
    expect(l.tag).toBe('Nothing to categorize');
    expect(l.prime).toBe('Nothing new to brief yet');
    expect(l.panel).toEqual({ line: '1 already uploaded, skipped', step: 0, stopped: true });
    for (const s of [l.byte, l.tag, l.prime, l.panel.line]) expect(s).not.toMatch(SUCCESS);
  });
  it('all-failed queue claims no success', () => {
    const l = lines([{ status: 'failed', error: 'Server issue' }, { status: 'failed', error: 'Timed out' }]);
    expect(l.byte).toBe("2 couldn't be processed");
    expect(l.tag).toBe('Nothing to categorize');
    expect(l.prime).toBe('Nothing new to brief yet');
    expect(l.panel.stopped).toBe(true);
  });
  it('mixed queue reports each outcome', () => {
    const items: UploadItemResult[] = [ran, { status: 'failed', error: DUPLICATE_ERROR }, { status: 'failed', error: 'Server issue' }];
    const l = lines(items, verified({ needsReviewCount: 3 }));
    expect(l.byte).toBe("1 done · 1 already uploaded, skipped · 1 couldn't be processed");
    expect(l.tag).toBe('3 transactions need review');
    expect(l.prime).toBe('Ready for briefing');
  });
});

describe('Tag: categorization from server results', () => {
  it('completed: the rules ran and the engine reports nothing to review', () => {
    expect(lines([ran, ran], verified()).tag).toBe('Categorization complete');
  });
  it('transactions require review: the engine count', () => {
    expect(lines([ran], verified({ needsReviewCount: 1 })).tag).toBe('1 transaction needs review');
  });
  it('categorization failed: the rules call was not confirmed', () => {
    expect(lines([{ status: 'complete', categorization: 'failed' }]).tag).toBe("1 statement couldn't be categorized");
    expect(lines([ran, { status: 'complete', categorization: 'failed' }], verified({ needsReviewCount: 2 })).tag)
      .toBe("2 transactions need review · 1 statement couldn't be categorized");
  });
  it('an outcome never recorded is not success', () => {
    expect(lines([{ status: 'complete' }], verified()).tag).toBe("1 statement couldn't be categorized");
  });
  it('nothing to categorize: committed with zero transactions', () => {
    expect(lines([{ status: 'complete', categorization: 'nothing' }]).tag).toBe('Nothing to categorize');
  });
  it('waits for the server read, and never claims success without a complete one', () => {
    expect(lines([ran], { state: 'loading' }).tag).toBe('Checking categories...');
    expect(lines([ran], { state: 'partial' }).tag).toBe("Couldn't confirm categorization");
    expect(lines([ran], { state: 'unavailable' }).tag).toBe("Couldn't confirm categorization");
    expect(lines([ran], verified({ needsReviewComplete: false })).tag).toBe("Couldn't confirm categorization");
  });
  it('held statements wait for review', () => {
    expect(lines([{ status: 'held' }]).tag).toBe('Waiting for your review');
  });
});

describe('Prime: readiness from actual financial data', () => {
  it('ready only when verified, with transactions and presentable totals', () => {
    expect(lines([ran], verified()).prime).toBe('Ready for briefing');
    expect(lines([ran], verified({ recordedTotalsAllowed: false })).prime).toBe("Some figures couldn't be read yet — Prime will wait for a complete read");
    expect(lines([ran], verified({ transactionCount: 0 })).prime).toBe('Nothing new to brief yet');
  });
  it('no committed statement with transactions: nothing to brief, never waiting', () => {
    const c = countUploads([{ status: 'complete', categorization: 'failed' }]);
    expect(primeStatusLine(c, { state: 'empty' })).toBe('Nothing new to brief yet');
  });
  it('honest wording for every other server state', () => {
    expect(lines([ran], { state: 'loading' }).prime).toBe('Checking your figures...');
    expect(lines([ran], { state: 'verified_zero', transactionCount: 0, recordedTotalsAllowed: false, needsReviewCount: 0, needsReviewComplete: true }).prime).toBe('Nothing new to brief yet');
    expect(lines([ran], { state: 'partial' }).prime).toBe("Some figures couldn't be read yet — Prime will wait for a complete read");
    expect(lines([ran], { state: 'unavailable' }).prime).toBe("Couldn't load your figures right now");
    expect(lines([{ status: 'held' }], verified()).prime).toBe('Waiting for review');
  });
});

describe('reading the batch summary', () => {
  it('maps the served fields and treats a missing review read as unconfirmed', () => {
    const r = batchSummaryFrom({ status: 'verified', summary: { transactionCount: 12, dataQuality: { allowed: { recordedTotals: true } }, needsReviewCount: 4, needsReview: { complete: true, count: 4 } } });
    expect(r).toEqual({ state: 'verified', transactionCount: 12, recordedTotalsAllowed: true, needsReviewCount: 4, needsReviewComplete: true });
    const noReview = batchSummaryFrom({ status: 'verified', summary: { transactionCount: 12, needsReviewCount: 0 } });
    expect(noReview).toMatchObject({ needsReviewComplete: false, recordedTotalsAllowed: false });
    expect(batchSummaryFrom({ status: 'partial' })).toEqual({ state: 'partial' });
    expect(batchSummaryFrom({ status: 'signed_out' })).toEqual({ state: 'unavailable' });
  });
});

describe('progress and idle', () => {
  it('counts finished items', () => {
    expect(lines([]).byte).toBe('Idle — waiting for files');
    expect(lines([{ status: 'failed', error: DUPLICATE_ERROR }, { status: 'processing' }]).byte).toBe('Processing 2 of 2...');
    expect(lines([ran, { status: 'categorizing' }]).tag).toBe('Categorizing...');
  });
});

describe('Upload page uses these rules', () => {
  const page = fs.readFileSync(path.resolve(__dirname, '../UploadPageV2.tsx'), 'utf8');
  it('derives every line from countUploads and the batch summary', () => {
    expect(page).toMatch(/const uploadCounts = countUploads\(queue\);/);
    expect(page).toMatch(/const tagStatus = tagStatusLine\(uploadCounts, batchSummary\);/);
    expect(page).toMatch(/const primeStatus = primeStatusLine\(uploadCounts, batchSummary\);/);
  });
  it('reads financial-summary once per finished batch, scoped to its committed imports', () => {
    expect(page).toMatch(/fetchFinancialSummary\(\{ \.\.\.allTimeRange\(\), importIds: ids \}\)/);
    expect(page).toMatch(/if \(batchKeyRef\.current === batchImportKey\) return;/);
  });
  it('never approves, commits or runs Tag before the customer approves (shared import approval)', () => {
    expect(page).not.toMatch(/functions\/(approve-import|commit-import|apply-category-rules|fix-post-import|tag-categorize-committed)/);
    expect(page).not.toMatch(/autoCommit/);
  });
  it('each upload ends at its approval cards, one per statement the pipeline produced', () => {
    expect(page).toMatch(/updateItem\(next\.id, \{ status: "awaiting", progress: 100, stepText: undefined, importId: importIds\[0\], importIds, approvals: \{\} \}\);/);
    expect(page).toMatch(/\(item\.importIds \|\| \[\]\)\.map\(importId => \(\s*<ImportApprovalCard/);
  });
  it('resume and spreadsheets end at the card too', () => {
    expect(page).toMatch(/updateItem\(queueItemId, \{ status: "awaiting"/);
    expect(page).toMatch(/Resume processes only; it never commits/);
  });
  it('a file already waiting for approval shows its card, not the recovery dialog', () => {
    expect(page).toMatch(/dupeResult\.importStatus === 'parsed' \|\| dupeResult\.importStatus === 'parsed_unreconciled'/);
  });
  it('statements waiting from earlier visits are listed from import-readiness', () => {
    expect(page).toMatch(/listWaiting\(token\)/);
    expect(page).toMatch(/aria-label="Waiting for your approval"/);
  });
  it('reads Tag and Prime figures only after every imported statement\'s Tag pass settled', () => {
    expect(page).toMatch(/queue\.every\(q => q\.categorization !== 'pending'\)/);
    expect(page).toMatch(/\.flatMap\(q => q\.importIds && q\.importIds\.length > 0 \? q\.importIds/);
    expect(page).toMatch(/if \(!batchImportKey\) \{ batchKeyRef\.current = ''; setBatchSummary\(\{ state: 'empty' \}\); return; \}/);
  });
  it('the browser no longer writes file_hash to user_documents (Attachments HQ c51f4935)', () => {
    expect(page).not.toMatch(/storeFileHash/);
    expect(page).not.toMatch(/from\(["']user_documents["']\)\s*\.update/);
    expect(page).toMatch(/checkDuplicateHash\(fileHash, userId\)/);
  });
  it('makes no PII protection claim in the Byte panel footer', () => {
    expect(page).not.toMatch(/PII protection on/);
  });
});

describe('shared import approval: awaiting the customer (owner GO 2026-11-28)', () => {
  it('a statement waiting on its approval card is finished processing but claims no import', () => {
    const l = lines([{ status: 'awaiting' }]);
    expect(l.byte).toBe('1 waiting for you');
    expect(l.tag).toBe('Waiting for your approval');
    expect(l.prime).toBe('Waiting for your approval');
    for (const s of [l.byte, l.tag, l.prime]) expect(s).not.toMatch(SUCCESS);
  });
  it('after approval, Tag is followed by the card, then may continue later', () => {
    expect(lines([{ status: 'complete', categorization: 'pending' }]).tag).toBe('Categorizing...');
    expect(lines([{ status: 'complete', categorization: 'continuing' }]).tag).toBe('Still categorizing 1 statement');
    expect(lines([{ status: 'complete', categorization: 'continuing' }, ran], verified({ needsReviewCount: 2 })).tag)
      .toBe('Still categorizing 1 statement · 2 transactions need review');
  });
  it('mixed: one imported, one waiting', () => {
    const l = lines([ran, { status: 'awaiting' }], verified());
    expect(l.byte).toBe('1 done · 1 waiting for you');
    expect(l.prime).toBe('Ready for briefing');
  });
});
