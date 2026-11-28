import { describe, it, expect } from 'vitest';
import {
  VERIFICATION_PHRASES, LIMITED_VERIFICATION, APPROVE_ACTION, VERIFICATION_FOOTER,
  containsBannedVerificationWord, verificationHeadline, pagesReadLine, secondReadingLine, periodLine,
  type ServerReadinessState, type ServerVerification,
} from '../verificationWording';

const STATES: ServerReadinessState[] = ['ready', 'limited', 'held'];
const VERIFICATIONS: ServerVerification[] = ['independent', 'same_source', 'limited', 'failed', null];

describe('verification wording (§16A + plan §4)', () => {
  it('maps the server verification state to the approved phrases', () => {
    expect(verificationHeadline({ state: 'ready', verification: 'independent' })).toBe(VERIFICATION_PHRASES.independent);
    expect(verificationHeadline({ state: 'ready', verification: 'same_source' })).toBe(VERIFICATION_PHRASES.sameSource);
    expect(verificationHeadline({ state: 'held', verification: 'failed' })).toBe('Needs your review');
    expect(verificationHeadline({ state: 'limited', verification: 'limited' })).toBe(LIMITED_VERIFICATION.headline);
    expect(verificationHeadline({ state: 'held', verification: 'limited' })).toBe("Couldn't check this statement");
    expect(verificationHeadline({ state: 'held', verification: null })).toBe("Couldn't check this statement");
  });

  it('a held statement never gets a positive headline, even when its totals reconciled (Prime HQ)', () => {
    expect(verificationHeadline({ state: 'held', verification: 'independent' })).toBe("Couldn't check this statement");
    expect(verificationHeadline({ state: 'held', verification: 'same_source' })).toBe("Couldn't check this statement");
    expect(verificationHeadline({ state: 'held', verification: 'independent' })).not.toBe(VERIFICATION_PHRASES.independent);
    expect(verificationHeadline({ state: 'limited', verification: 'independent' })).toBe(LIMITED_VERIFICATION.headline);
  });

  it('keeps the §16A phrases verbatim', () => {
    expect(VERIFICATION_PHRASES.independent).toBe("Totals match your statement's printed totals (checked against a separate reading)");
    expect(VERIFICATION_PHRASES.sameSource).toBe("Totals add up, but weren't checked against a separate reading");
    expect(VERIFICATION_FOOTER).toBe('These are automated checks of your uploaded documents. They are not an audit, review, certification or assurance opinion.');
  });

  it('only an independent reconciliation says the totals match', () => {
    for (const state of STATES) for (const verification of VERIFICATIONS) {
      const h = verificationHeadline({ state, verification });
      if (verification !== 'independent') expect(h).not.toMatch(/match your statement/);
    }
  });

  it('no output contains a banned word (the footer names them only to deny them)', () => {
    const outputs = [
      ...STATES.flatMap(state => VERIFICATIONS.map(verification => verificationHeadline({ state, verification }))),
      ...Object.values(LIMITED_VERIFICATION).filter(v => !v.includes('_')),
      APPROVE_ACTION,
      pagesReadLine({ read: 6, total: 6 }), pagesReadLine({ read: 1, total: 1 }),
      secondReadingLine({ matched: 84, total: 84 }),
      periodLine('passed (printed period)'), periodLine('passed (estimated window, not exact)'),
    ].filter((s): s is string => typeof s === 'string');
    expect(outputs.length).toBeGreaterThan(10);
    for (const o of outputs) expect(containsBannedVerificationWord(o)).toBe(false);
    expect(containsBannedVerificationWord('Independently verified: matches your statement')).toBe(true);
  });

  it('page coverage is its own line, only when every page was read', () => {
    expect(pagesReadLine({ read: 6, total: 6 })).toBe('All 6 pages read');
    expect(pagesReadLine({ read: 5, total: 6 })).toBeNull();
    expect(pagesReadLine({ read: null, total: 6 })).toBeNull();
    expect(pagesReadLine(null)).toBeNull();
  });

  it('the transaction-level line comes only from served second-reading counts', () => {
    expect(secondReadingLine({ matched: 84, total: 84 })).toBe('84 of 84 transactions matched to a second reading');
    expect(secondReadingLine(null)).toBeNull();
    expect(secondReadingLine(undefined)).toBeNull();
    expect(secondReadingLine({ matched: 90, total: 84 })).toBeNull();
  });

  it('an estimated period window is never an exact check', () => {
    expect(periodLine('passed (estimated window, not exact)')).toMatch(/not an exact period check/);
    expect(periodLine('unavailable (not a pass)')).toBeNull();
  });
});
