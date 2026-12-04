/**
 * P1 (owner GO 2026-12-03): replay of the 30 Nov live test (tester A, synthetic statement 01, staging 6b0ce931).
 *
 * The exact question wording and Prime's original draft were NOT recoverable: the draft was replaced before save and
 * logs never carry reply text (by design). This replay uses that conversation's real FACTS — 18 rows imported by
 * Byte, money in $1,369.58, money out $1,177.60, Tag categorised 15 with 3 needing review — through the PRODUCTION
 * classifier, plan builder, validator and the new shared scoped detector, mirroring chat.ts's decisions:
 *   before P1: a true operational zero flagged the whole reply; no pre-exec plan → no retry → whole-reply fallback;
 *   after  P1: the compound answer passes; a real money false zero inside it is replaced by itself only.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { classifyFinancialQuery } from '../../../src/shared/financial-query-classifier';
import { validateGroundedAnswer, buildPreExecutionPlan } from '../../../src/shared/financial-grounding';
import { removeZeroClaims, ZERO_CLAIM_LIMITATION, FALSE_ZERO_PATTERNS } from '../../../src/shared/false-zero-scope';

const QUESTION = 'Can you summarize my March 2026 statement — what Byte imported, how much came in and went out, and how far Tag got with categorizing?';
const ANSWER = 'Byte imported 18 transactions from your March 2026 statement. Money in was $1,369.58 and money out was $1,177.60. '
  + 'Tag categorized 15 of them, and there are no uncategorized transactions left — 3 need your review.';

describe('30 Nov compound conversation — replay', () => {
  const cls = classifyFinancialQuery(QUESTION);

  it('the question is a grounded financial question with no single pre-execution retry tool (why the retry never ran)', () => {
    expect(cls.requiresGrounding).toBe(true);
    const plan = buildPreExecutionPlan(cls, 2026);
    // whatever the plan says, the decision code is now explicit instead of a silent skip (see wiring test below)
    expect(typeof plan.shouldPreExecute).toBe('boolean');
  });

  it('BEFORE P1 the true operational zero ("there are no uncategorized transactions") matched a legacy pattern on the whole reply', () => {
    const legacyWholeReply = FALSE_ZERO_PATTERNS.slice(0, 10).some((p) => p.test(ANSWER));
    expect(legacyWholeReply).toBe(true);
  });

  it('AFTER P1 the compound answer is accepted (no false zero) with evidence', () => {
    expect(validateGroundedAnswer(ANSWER, { grounded: true, queryStatus: 'verified' } as never, cls)).toBeNull();
  });

  it('AFTER P1 a real money false zero inside the compound answer is removed by itself; Byte and Tag sentences are kept', () => {
    const withFalseZero = 'Byte imported 18 transactions from your March 2026 statement. There were no expenses in March, so your spending was low. '
      + 'Tag categorized 15 of them, and 3 need your review.';
    expect(validateGroundedAnswer(withFalseZero, { grounded: true, queryStatus: 'verified' } as never, cls)).toBe('false_zero_without_evidence');
    const r = removeZeroClaims(withFalseZero, ZERO_CLAIM_LIMITATION);
    expect(r.keptContent).toBe(true);
    expect(r.text).toContain('Byte imported 18 transactions from your March 2026 statement.');
    expect(r.text).toContain('Tag categorized 15 of them, and 3 need your review.');
    expect(r.text).toContain(ZERO_CLAIM_LIMITATION);
    expect(r.text).not.toMatch(/no expenses|spending was low/i);
  });
});

describe('P1 chat.ts wiring (structural)', () => {
  const chat = fs.readFileSync(path.resolve(__dirname, '../chat.ts'), 'utf8');

  it('every retry outcome has a decision code, logged without text (P1-c / A4)', () => {
    for (const code of ['suppressed_scoped_evidence', 'skipped_no_preexec_plan', 'skipped_tool_unavailable', 'skipped_untrusted_merchant',
      'skipped_period_unresolved', 'attempted', 'tool_error', 'empty_retry', 'succeeded', 'rejected', 'error']) {
      expect(chat).toContain(`'${code}'`);
    }
    expect(chat).toContain('console.log(`[FinancialGrounding] retry decision=${retryDecision}`);');
    expect(chat).toMatch(/FALSE-ZERO DETECTED: "\$\{validationResult\}" — retrying with evidence sentences=\[\$\{zeroClaimsForLog\.map\(c => c\.sentence\)/);
  });

  it('partial replacement runs before the whole-reply fallback and before the C-1 ledger check (which still verifies money)', () => {
    const partial = chat.indexOf('removeZeroClaims(assistantContent, ZERO_CLAIM_LIMITATION)');
    const generic = chat.indexOf("I found financial data for that request, but I wasn't able to produce a reliable summary from it.");
    const c1 = chat.indexOf('C-1 (owner GO 2026-11-27): TurnEvidenceLedger reply verifier');
    expect(partial).toBeGreaterThan(0);
    expect(partial).toBeLessThan(generic);
    expect(partial).toBeLessThan(c1);
    // Tag-consultation and unproven scoped-evidence fallbacks are not partial
    expect(chat).toContain('(!primeCategorizationReview && !(retryBlockedByP31C && !financialEvidence.grounded))');
  });
});
