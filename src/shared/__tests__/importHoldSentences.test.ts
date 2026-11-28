import { describe, it, expect } from 'vitest';
import { holdSentence, HOLD_CODES, pagesNotReadSentence } from '../importHoldSentences';

describe('shared import hold sentences (plan 8.16): one sentence and one action per code', () => {
  it('every code the card can receive has a specific sentence and a decided action', () => {
    for (const code of HOLD_CODES) {
      const h = holdSentence(code, {}, { originalWithinRetention: true });
      expect(h.sentence.length).toBeGreaterThan(20);
      expect(h.sentence).not.toMatch(/Byte couldn't confirm this statement, so/); // not the generic fallback
      expect(['reread', 'upload_again', 'retry', 'review_again', 'none']).toContain(h.action);
      expect(h.actionLabel === null).toBe(h.action === 'none');
    }
  });
  it('evidence_unverified / coverage_unsigned: the owner-approved sentence; Re-read only within retention', () => {
    for (const code of ['evidence_unverified', 'coverage_unsigned']) {
      expect(holdSentence(code, null, { originalWithinRetention: true })).toMatchObject({
        sentence: "Byte couldn't confirm this statement's checks, so it's on hold and hasn't been added to your account.",
        action: 'reread', actionLabel: 'Re-read statement',
      });
      expect(holdSentence(code, null, { originalWithinRetention: false })).toMatchObject({ action: 'upload_again', actionLabel: 'Upload this statement again' });
      expect(holdSentence(code).action).toBe('upload_again'); // unknown retention → never offers a re-read
    }
  });
  it('pages_not_read: all variants', () => {
    expect(pagesNotReadSentence({ pagesRead: 2, pagesTotal: 3, reason: 'pages_failed' })).toMatch(/^Only 2 of 3 pages/);
    expect(pagesNotReadSentence({ pagesRead: 2, pagesTotal: 3, reason: 'page_cap' })).toMatch(/^Page 3 of this statement wasn't read/);
    expect(pagesNotReadSentence({ pagesRead: 1, pagesTotal: 4, reason: 'page_cap' })).toMatch(/^Pages 2–4 of this statement weren't read/);
    expect(pagesNotReadSentence({})).toMatch(/^Not every page/);
    expect(holdSentence('pages_not_read', { pagesRead: 1, pagesTotal: 4, reason: 'page_cap' }).action).toBe('upload_again');
  });
  it('currency uses the server\'s exact message when sent; unknown codes fall back without inventing an action', () => {
    expect(holdSentence('currency_not_supported', { message: 'This statement is in US dollars (USD), so it wasn\'t imported.' }).sentence).toBe('This statement is in US dollars (USD), so it wasn\'t imported.');
    expect(holdSentence('something_new')).toMatchObject({ action: 'none', actionLabel: null });
  });
});
