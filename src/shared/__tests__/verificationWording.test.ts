import { describe, it, expect } from 'vitest';
import {
  VERIFICATION_PHRASES, LIMITED_VERIFICATION, APPROVE_ACTION, VERIFICATION_FOOTER,
  containsBannedVerificationWord, verificationHeadline, pagesReadLine, secondReadingLine, periodLine, transactionCheckLine, currencyLine, CONFIRMATION_LABELS,
  CONFIRMATIONS_NEEDING_DETAIL, spreadsheetConfirmationDetail, dateBasisLine, dateLabel,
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
    expect(secondReadingLine({ matched: 84, total: 84 })).toBe('84 of 84 transactions matched against independent statement evidence');
    expect(secondReadingLine(null)).toBeNull();
    expect(secondReadingLine(undefined)).toBeNull();
    expect(secondReadingLine({ matched: 90, total: 84 })).toBeNull();
  });

  it('a failed or unavailable transaction check is stated honestly (owner 2026-11-28)', () => {
    expect(transactionCheckLine({ rows: 84, matched: 84, current: 'pass' })).toBe('84 of 84 transactions matched against independent statement evidence');
    expect(transactionCheckLine({ rows: 84, matched: 80, current: 'fail' })).toBe("80 of 84 transactions matched against independent statement evidence; 4 didn't match");
    expect(transactionCheckLine({ rows: 84, matched: 0, current: 'unavailable' })).toBe("Byte couldn't check the transactions against independent statement evidence");
    expect(transactionCheckLine(null)).toBeNull();
  });
  it('a failed check never reads as a pass and is never hidden (Prime HQ review)', () => {
    const failed = 'Byte found a problem matching the transactions against independent statement evidence';
    expect(transactionCheckLine({ rows: 84, matched: 84, current: 'fail' })).toBe(failed);
    expect(transactionCheckLine({ rows: 0, matched: 0, current: 'fail' })).toBe(failed);
    expect(transactionCheckLine({ rows: NaN, matched: 3, current: 'fail' } as never)).toBe(failed);
    for (const m of [{ rows: 84, matched: 84, current: 'fail' }, { rows: 84, matched: 80, current: 'fail' }]) {
      expect(transactionCheckLine(m as never)).not.toBe('84 of 84 transactions matched against independent statement evidence');
    }
  });
  it('an unknown result is treated as unavailable, never a pass', () => {
    expect(transactionCheckLine({ rows: 84, matched: 84, current: 'maybe' } as never)).toBe("Byte couldn't check the transactions against independent statement evidence");
    expect(transactionCheckLine({ rows: 0, matched: 0, current: 'pass' })).toBe("Byte couldn't check the transactions against independent statement evidence");
  });
  it('the evidence-unavailable acknowledgement has no banned word', () => {
    expect(containsBannedVerificationWord(LIMITED_VERIFICATION.evidenceUnavailableAcknowledgement)).toBe(false);
  });
  it('spreadsheet confirmations show only served detail; anything missing stays unconfirmable', () => {
    const money = (n: number) => `$${n.toFixed(2)}`;
    const sheet = {
      mapping: { method: 'model', columns: [{ role: 'date', header: 'Posted Date' }, { role: 'description', header: 'Payee' }, { role: 'amount', header: 'Amount' }] },
      direction: { method: 'convention', convention: 'all_out' },
      excludedTotals: [{ sheet: 'Oct', row: 41, date: '2026-10-31', amount: 1234.5, description: 'Total' }],
      counts: { rowsParsed: 1 },
    };
    expect(spreadsheetConfirmationDetail('mapping_confirmed', sheet, money)).toEqual(['Columns: Date \u2190 \u201cPosted Date\u201d, Description \u2190 \u201cPayee\u201d, Amount \u2190 \u201cAmount\u201d']);
    // no served example rows -> unconfirmable (Prime HQ: shown with the customer's own rows)
    expect(spreadsheetConfirmationDetail('direction_confirmed', sheet, money)).toBeNull();
    expect(spreadsheetConfirmationDetail('direction_confirmed', { ...sheet, examples: [{ date: null, description: 'X', amount: null, direction: 'out' as const }] }, money)).toBeNull();
    expect(spreadsheetConfirmationDetail('excluded_rows_confirmed', sheet, money)).toEqual(['Byte left out 1 row that looks like totals:', 'row 41 \u00b7 2026-10-31 \u00b7 Total \u00b7 $1234.50']);
    expect(spreadsheetConfirmationDetail('mapping_confirmed', { ...sheet, mapping: null }, money)).toBeNull();
    expect(spreadsheetConfirmationDetail('mapping_confirmed', { ...sheet, mapping: { method: 'model', columns: [{ role: 'mystery', header: 'X' }] } }, money)).toBeNull();
    expect(spreadsheetConfirmationDetail('direction_confirmed', { ...sheet, direction: { method: 'convention' } }, money)).toBeNull();
    expect(spreadsheetConfirmationDetail('excluded_rows_confirmed', { ...sheet, excludedTotals: [] }, money)).toBeNull();
    expect(spreadsheetConfirmationDetail('mapping_confirmed', null, money)).toBeNull();
    const withExamples = { ...sheet, examples: [{ date: 'Oct 2', description: 'COFFEE', amount: -4.5, direction: 'out' as const }] };
    expect(spreadsheetConfirmationDetail('direction_confirmed', withExamples, money)).toEqual(['Byte treated every amount as money out, for example:', 'Oct 2 \u00b7 COFFEE \u00b7 $4.50 out']);
    // Prime HQ: at least min(3, rows parsed) examples; missing counts -> unconfirmable
    const ex = (n: number) => Array.from({ length: n }, (_, i) => ({ date: `Oct ${i + 1}`, description: 'X', amount: -1, direction: 'out' as const }));
    expect(spreadsheetConfirmationDetail('direction_confirmed', { ...sheet, counts: { rowsParsed: 50 }, examples: ex(1) }, money)).toBeNull();
    expect(spreadsheetConfirmationDetail('direction_confirmed', { ...sheet, counts: { rowsParsed: 50 }, examples: ex(2) }, money)).toBeNull();
    expect(spreadsheetConfirmationDetail('direction_confirmed', { ...sheet, counts: { rowsParsed: 50 }, examples: ex(3) }, money)).toHaveLength(4);
    expect(spreadsheetConfirmationDetail('direction_confirmed', { ...sheet, counts: { rowsParsed: 2 }, examples: ex(2) }, money)).toHaveLength(3);
    expect(spreadsheetConfirmationDetail('direction_confirmed', { ...sheet, counts: null, examples: ex(3) }, money)).toBeNull();
    for (const c of ['mapping_confirmed', 'direction_confirmed', 'excluded_rows_confirmed']) {
      for (const l of spreadsheetConfirmationDetail(c, withExamples, money) ?? []) expect(containsBannedVerificationWord(l)).toBe(false);
    }
  });
  it('customer-corrected limited approval stays disabled: corrections_confirmed has no label (owner 2026-11-28)', () => {
    expect(CONFIRMATION_LABELS.corrections_confirmed).toBeUndefined();
  });
  it('posting dates are said accurately; anything else makes no claim', () => {
    expect(dateBasisLine('posted')).toBe('Dates shown are posting dates from the statement');
    for (const b of ['unknown', null, undefined, 'transaction', '']) expect(dateBasisLine(b as never)).toBeNull();
    expect(dateBasisLine('posted')).not.toMatch(/transaction date/i);
  });
  it('date column label: posting dates are never called transaction dates; unknown stays "Date"', () => {
    expect(dateLabel('posted')).toBe('Posting date');
    expect(dateLabel('transaction')).toBe('Transaction date');
    for (const b of ['unknown', null, undefined, '', 'other']) expect(dateLabel(b as never)).toBe('Date');
  });
  it('confirmation labels: one source, keyed by the server codes', () => {
    expect(CONFIRMATION_LABELS).toEqual({
      transactions_reviewed: "I've looked over these transactions",
      limited_verification_confirmed: "I understand Byte couldn't check each transaction against independent statement evidence, so this statement's checks are limited",
      currency_confirmed: 'These amounts are in Canadian dollars (CAD)',
      mapping_confirmed: "I've checked the columns Byte matched in this file",
      direction_confirmed: "I've checked which amounts are money in and which are money out",
      excluded_rows_confirmed: "I've checked the rows Byte left out as totals or summaries",
    });
    expect([...CONFIRMATIONS_NEEDING_DETAIL].sort()).toEqual(['direction_confirmed', 'excluded_rows_confirmed', 'mapping_confirmed']);
    for (const l of Object.values(CONFIRMATION_LABELS)) expect(containsBannedVerificationWord(l)).toBe(false);
  });
  it('currency says whether it was read or assumed (owner 2026-11-28)', () => {
    expect(currencyLine({ code: 'CAD', basis: 'printed' })).toBe('Currency: Canadian dollars (CAD), read from the statement');
    expect(currencyLine({ code: 'CAD', basis: 'assumed_default' })).toBe("Currency: assumed to be Canadian dollars (CAD); it isn't printed on the statement");
    expect(currencyLine({ code: null, basis: 'conflicting' })).toBe('Currency: the statement shows more than one currency');
    expect(currencyLine(null)).toBeNull();
  });
  it('an estimated period window is never an exact check', () => {
    expect(periodLine('passed (estimated window, not exact)')).toMatch(/not an exact period check/);
    expect(periodLine('unavailable (not a pass)')).toBeNull();
  });
});
