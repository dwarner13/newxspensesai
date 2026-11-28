/**
 * Owner live defect 2026-11-27 ("LIVE BMO RETEST RESULT"): a BMO upload refused as a duplicate showed
 * "Byte: All done! / Tag: All categorized! / Prime: Ready for briefing". Statuses must reflect the
 * actual result of each item.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
  countUploads, byteStatusLine, tagStatusLine, primeStatusLine, panelStatus, DUPLICATE_ERROR,
  type UploadItemResult,
} from '../uploadStatus';

const lines = (items: UploadItemResult[]) => {
  const c = countUploads(items);
  return { byte: byteStatusLine(c), tag: tagStatusLine(c), prime: primeStatusLine(c), panel: panelStatus(c) };
};
const SUCCESS = /All done|All categorized|Ready for briefing/;

describe('upload status lines', () => {
  it('duplicate-only queue (the BMO case) claims no success', () => {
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
    expect(l.panel.step).toBe(0);
  });

  it('mixed queue reports each outcome and no blanket success', () => {
    const l = lines([
      { status: 'complete' },
      { status: 'failed', error: DUPLICATE_ERROR },
      { status: 'failed', error: 'Server issue' },
    ]);
    expect(l.byte).toBe("1 done · 1 already uploaded, skipped · 1 couldn't be processed");
    expect(l.tag).toBe('Categorized 1 of 3');
    expect(l.prime).toBe('Ready for briefing');
    expect(l.panel.step).toBe(3);
    expect(l.panel.line).not.toBe('All done');
  });

  it('held statements wait for review', () => {
    const onlyHeld = lines([{ status: 'held' }]);
    expect(onlyHeld.byte).toBe('1 needs review');
    expect(onlyHeld.tag).toBe('Waiting for your review');
    expect(onlyHeld.prime).toBe('Waiting for review');
    expect(onlyHeld.panel.stopped).toBe(true);
    const withComplete = lines([{ status: 'complete' }, { status: 'held' }, { status: 'held' }]);
    expect(withComplete.byte).toBe('1 done · 2 need review');
    expect(withComplete.prime).toBe('Waiting for review');
  });

  it('all complete is the only case for the full success lines', () => {
    const l = lines([{ status: 'complete' }, { status: 'complete' }]);
    expect(l.byte).toBe('All done!');
    expect(l.tag).toBe('All categorized!');
    expect(l.prime).toBe('Ready for briefing');
    expect(l.panel).toEqual({ line: 'All done', step: 3, stopped: false });
  });

  it('in progress and idle', () => {
    expect(lines([]).byte).toBe('Idle — waiting for files');
    const running = lines([{ status: 'failed', error: DUPLICATE_ERROR }, { status: 'processing' }]);
    expect(running.byte).toBe('Processing 2 of 2...');
    expect(running.tag).toBe('Waiting for Byte...');
    expect(lines([{ status: 'complete' }, { status: 'categorizing' }]).tag).toBe('Categorizing...');
  });
});

describe('Upload page uses these rules', () => {
  const page = fs.readFileSync(path.resolve(__dirname, '../UploadPageV2.tsx'), 'utf8');
  it('derives all three lines and the panel from countUploads', () => {
    expect(page).toMatch(/const uploadCounts = countUploads\(queue\);/);
    expect(page).toMatch(/const byteStatus = byteStatusLine\(uploadCounts\);/);
    expect(page).toMatch(/const tagStatus = tagStatusLine\(uploadCounts\);/);
    expect(page).toMatch(/const primeStatus = primeStatusLine\(uploadCounts\);/);
    expect(page).toMatch(/const panel = panelStatus\(uploadCounts\);/);
    expect(page).not.toMatch(/allDone \? \(hasHeld \? "Review required" : "All categorized!"\)/);
  });
  it('makes no PII protection claim in the Byte panel footer', () => {
    expect(page).not.toMatch(/PII protection on/);
  });
});
