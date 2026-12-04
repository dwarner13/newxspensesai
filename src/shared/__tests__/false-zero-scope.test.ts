/**
 * P1 (owner GO 2026-12-03): sentence-scoped false-zero detection (shared module). The legacy corpus lives in
 * financial-grounding.test.ts / empty-evidence-cp41.test.ts and must keep passing unchanged.
 */
import { describe, it, expect } from 'vitest';
import { findZeroClaims, detectsScopedFalseZero, removeZeroClaims, FALSE_ZERO_PATTERNS } from '../false-zero-scope';
import { validateGroundedAnswer } from '../financial-grounding';

const LIMIT = "I couldn't confirm that total from your records.";
const cls = { requiresGrounding: true, queryType: 'aggregate', years: [2026], scope: {} } as never;

describe('P1-a — operational and categorisation zeros are not money false zeros', () => {
  it.each([
    'There are no uncategorized transactions.',
    'None need review.',
    'No duplicates were found.',
    'There are no statements on hold.',
    "There were no import errors.",
    'Tag found no transactions that need your review.',
  ])('not flagged: %s', (t) => {
    expect(findZeroClaims(t)).toEqual([]);
    expect(detectsScopedFalseZero(t)).toBe(false);
  });

  it('a sentence naming a money subject is still flagged even with an operational word', () => {
    expect(detectsScopedFalseZero('There were no expenses in March, and none need review.')).toBe(true);
    expect(detectsScopedFalseZero('In 2025, there were no recorded expenses for gas and fuel. A recent import may not have completed.')).toBe(true);
  });
});

describe('AI Architecture HQ R1 — document-type context never excludes a transaction or money zero', () => {
  it.each([
    'No transactions were found in your March statement.',
    'There were no transactions in the statement you uploaded.',
    'I found no expenses in the documents you imported.',
  ])('still flagged (as the legacy detector did): %s', (t) => {
    expect(detectsScopedFalseZero(t)).toBe(true);
  });
  it.each([
    'No transactions need review.',
    'No statements are held.',
    'None of your uploads failed.',
    'There are no statements on hold.',
  ])('operational status, not flagged: %s', (t) => {
    expect(detectsScopedFalseZero(t)).toBe(false);
  });
});

describe('AI Architecture HQ R2 — a subject-less zero takes its subject from the previous sentence', () => {
  it('after an operational lead-in it is operational (not a money false zero)', () => {
    expect(findZeroClaims('Any duplicates? There were none.')).toEqual([]);
    expect(findZeroClaims('I checked for statements on hold. There were none.')).toEqual([]);
  });
  it('after a money lead-in it is still a money false zero', () => {
    expect(findZeroClaims('Let me check your March spending. There were none.')).toEqual([{ sentence: 1, pattern: expect.any(Number) }]);
    expect(findZeroClaims('I looked for transactions in March. There were none.')).toHaveLength(1);
  });
  it('with no lead-in at all it is still flagged (question-scoped, A1)', () => {
    expect(detectsScopedFalseZero('There were none.')).toBe(true);
  });
});

describe('P1 compound answers (the 30 Nov shape) are kept when their money part is real', () => {
  it.each([
    'You spent $1,177.60 in March. There are no uncategorized transactions; 3 need review.',
    'Your statement was imported; no duplicates were found. Deposits were $1,369.58.',
    'Byte imported 18 transactions. Money in was $1,369.58 and money out $1,177.60. Tag categorized 15, and there are no uncategorized transactions left — 3 need your review.',
  ])('kept: %s', (t) => {
    expect(detectsScopedFalseZero(t)).toBe(false);
    expect(validateGroundedAnswer(t, { grounded: true, queryStatus: 'verified' } as never, cls)).toBeNull();
  });
});

describe('P1 A1 — claims split across sentences are still caught (question-scoped)', () => {
  it.each([
    'Let me check your March spending. There were none.',
    'You had nothing in that category.',
    'I looked at March. Nothing was spent.',
  ])('flagged: %s', (t) => {
    expect(detectsScopedFalseZero(t)).toBe(true);
  });
});

describe('P1 A3 — a genuinely verified zero still stands', () => {
  it('verified_zero evidence allows "you had no spending in X"', () => {
    expect(validateGroundedAnswer('You had no spending in September.', { grounded: true, queryStatus: 'verified_zero' } as never, cls)).toBeNull();
  });
  it('without verified_zero the same claim is still a false zero', () => {
    expect(validateGroundedAnswer('You had no spending in September.', { grounded: true, queryStatus: 'verified' } as never, cls)).toBe('false_zero_without_evidence');
    expect(validateGroundedAnswer('You had no spending in September.', { grounded: false } as never, cls)).toBe('false_zero_ungrounded');
  });
});

describe('P1-b / A2 — partial removal keeps supported content and drops dependent conclusions', () => {
  it('removes only the money false zero; keeps Byte and Tag sentences; one limitation in its place', () => {
    const reply = 'Byte imported 18 transactions from your March statement. There were no expenses in March. Tag categorized 15 and 3 need your review.';
    const r = removeZeroClaims(reply, LIMIT);
    expect(r.removed).toEqual([1]);
    expect(r.text).toBe(`Byte imported 18 transactions from your March statement. ${LIMIT} Tag categorized 15 and 3 need your review.`);
    expect(r.keptContent).toBe(true);
  });

  it('removes a dependent conclusion right after the claim (A2)', () => {
    const r = removeZeroClaims('There were no expenses in March. So your spending was low. Your statement is imported.', LIMIT);
    expect(r.removed).toEqual([0, 1]);
    expect(r.text).toBe(`${LIMIT} Your statement is imported.`);
    expect(r.text.split(LIMIT).length - 1).toBe(1);
  });

  it('a reply that is only a false zero leaves no other content (caller uses the full fallback)', () => {
    const r = removeZeroClaims('There were no expenses in March.', LIMIT);
    expect(r.keptContent).toBe(false);
  });

  it('nothing to remove → reply unchanged', () => {
    const reply = 'You spent $1,177.60 in March.';
    expect(removeZeroClaims(reply, LIMIT)).toMatchObject({ text: reply, removed: [] });
  });
});

describe('P1 A4 — diagnostics are labels only', () => {
  it('findZeroClaims returns sentence ordinals and pattern indexes, never text', () => {
    const claims = findZeroClaims('Byte imported your statement. There were no expenses in March.');
    expect(claims).toEqual([{ sentence: 1, pattern: expect.any(Number) }]);
    expect(Object.keys(claims[0]).sort()).toEqual(['pattern', 'sentence']);
    expect(claims[0].pattern).toBeGreaterThanOrEqual(0);
    expect(claims[0].pattern).toBeLessThan(FALSE_ZERO_PATTERNS.length);
  });
  it('legacy pattern indexes 0–9 are unchanged and in order', () => {
    expect(FALSE_ZERO_PATTERNS[0].source).toBe('no recorded (expense|transaction|spending|charge|purchase|payment)');
    expect(FALSE_ZERO_PATTERNS[6].source).toBe('there (were|are|is) no');
    expect(FALSE_ZERO_PATTERNS[9].source).toBe("i (couldn'?t|can'?t|didn'?t) find any");
  });
});
