/**
 * Owner decision "FINAL DATE CORRECTION" (Option B; Prime HQ + AI Architecture HQ checklist), digital text path.
 * When both transaction and posting dates are printed, E4 requires the TRANSACTION date; the column is identified
 * from the statement's own header, never by which column matches Claude's rows. Synthetic data only.
 */
import { describe, expect, it } from 'vitest';
import { matchTransactions, statementDateLayout } from '../_shared/transactionMatch';

const NL = String.fromCharCode(10);
const CARD = [
  { t: 'Mar 01', p: 'Mar 02', d: 'NORTHWIND GROCERS', a: '49.79', iso: '2031-03-01', piso: '2031-03-02', credit: false },
  { t: 'Mar 03', p: 'Mar 04', d: 'BLUEFIN FUEL', a: '53.92', iso: '2031-03-03', piso: '2031-03-04', credit: false },
  { t: 'Mar 05', p: 'Mar 06', d: 'REFUND PINECREST PHARMACY', a: '-25.10', iso: '2031-03-05', piso: '2031-03-06', credit: true },
  { t: 'Mar 07', p: 'Mar 08', d: 'SUMMIT HARDWARE', a: '58.33', iso: '2031-03-07', piso: '2031-03-08', credit: false },
];
const header = (h: string) => ['SYNTH REWARDS MASTERCARD', h];
const card = (h = 'Trans date  Posted date  Description  Amount', order: 'tp' | 'pt' = 'tp') =>
  [...header(h), ...CARD.map((c) => `${order === 'tp' ? `${c.t} ${c.p}` : `${c.p} ${c.t}`} ${c.d} ${c.a}`)].join(NL);
const rows = (dateOf: (c: (typeof CARD)[number]) => string = (c) => c.iso) =>
  CARD.map((c) => ({ date: dateOf(c), merchant: c.d, amount: -Number(c.a.replace('-', '')), type: c.credit ? 'Credit' : 'Purchase' }));
const e4 = (r: object[], text: string) => matchTransactions({ rows: r, statementText: text, rowsSource: 'claude_vision', accountClass: 'owed' });
const found = (m: ReturnType<typeof e4>) => m.matched + m.directionUnconfirmed;

describe('Option B on the digital text path', () => {
  it('two labelled date columns: transaction-dated rows are found; the basis is the transaction date', () => {
    const m = e4(rows(), card());
    expect(found(m)).toBe(CARD.length);
    expect(m.dateBasis).toBe('transaction');
  });
  it('OWNER REGRESSION: clean text, Claude uses POSTING dates for EVERY row → E4 FAIL (no column chosen by matches)', () => {
    const m = e4(rows((c) => c.piso), card());
    expect(m.status).toBe('fail');
    expect(found(m)).toBe(0);
  });
  it('one posting-dated row among transaction-dated rows → that row is not found → fail', () => {
    const m = e4(rows((c) => (c.d === 'BLUEFIN FUEL' ? c.piso : c.iso)), card());
    expect(m.status).toBe('fail');
    expect(found(m)).toBe(CARD.length - 1);
  });
  it('the header order decides: "Posted date … Trans date" → the transaction date is the SECOND printed date', () => {
    const text = card('Posted date  Trans date  Description  Amount', 'pt');
    expect(found(e4(rows(), text))).toBe(CARD.length);
    expect(e4(rows((c) => c.piso), text).status).toBe('fail');
  });
  it('an unlabelled two-date layout → the transaction column cannot be identified → held (fail, not unavailable)', () => {
    const m = e4(rows(), card('Description  Amount'));
    expect(m.status).toBe('fail');
    expect(found(m)).toBe(0);
    expect(m.dateBasis).toBe('unknown');
  });
  it('posting date ONLY: provenance kept as "posted"; rows are matched against the printed (posting) date', () => {
    const text = [...header('Posting date  Description  Amount'), ...CARD.map((c) => `${c.p} ${c.d} ${c.a}`)].join(NL);
    const m = e4(rows((c) => c.piso), text);
    expect(found(m)).toBe(CARD.length);
    expect(m.dateBasis).toBe('posted');
  });
  it('a single unlabelled date column keeps today\'s behaviour with basis "unknown"', () => {
    const text = ['Everyday Chequing', 'Date  Description  Amount', '2031-03-01 NORTHWIND GROCERS 49.79', '2031-03-03 BLUEFIN FUEL 53.92', '2031-03-07 SUMMIT HARDWARE 58.33'].join(NL);
    const m = matchTransactions({ rows: rows().filter((r) => r.type === 'Purchase'), statementText: text, rowsSource: 'claude_vision', accountClass: 'deposit' });
    expect(m.dateBasis).toBe('unknown');
    expect(m.status).not.toBe('unavailable');
  });
  // Arch HQ (172ba178 review): prose above the table must never decide the column.
  const PROSE = 'Interest is charged from the posting date of each purchase until paid in full.';
  const withProse = (h: string, order: 'tp' | 'pt' = 'tp') => card(h, order).replace('SYNTH REWARDS MASTERCARD', `SYNTH REWARDS MASTERCARD${NL}${PROSE}`);
  it('disclaimer prose saying "posting date" above a TRANS … POSTED header + Claude posting dates → FAIL', () => {
    const m = e4(rows((c) => c.piso), withProse('TRANS  POSTED  DESCRIPTION  AMOUNT'));
    expect(m.status).toBe('fail');
    expect(found(m)).toBe(0);
  });
  it('the same prose + correct transaction dates → found (the header, not the prose, fixes the column)', () => {
    const m = e4(rows(), withProse('TRANS  POSTED  DESCRIPTION  AMOUNT'));
    expect(found(m)).toBe(CARD.length);
    expect(m.dateBasis).toBe('transaction');
  });
  it('prose only, no column header, two dates per line → transaction column unknown → held', () => {
    const m = e4(rows(), withProse('Your purchases this month are listed below.'));
    expect(m.status).toBe('fail');
    expect(found(m)).toBe(0);
    expect(m.dateBasis).toBe('unknown');
  });
  it('a header split over two adjacent lines ("TRANS POSTED" / "DATE DATE DESCRIPTION AMOUNT") still fixes the order', () => {
    expect(statementDateLayout(['TRANS  POSTED', 'DATE  DATE  DESCRIPTION  AMOUNT'], [2, 2, 2]).transactionIndex).toBe(0);
    expect(statementDateLayout([PROSE, 'POSTED  TRANS', 'DATE  DATE  DESCRIPTION'], [2, 2, 2]).transactionIndex).toBe(1);
  });
  it('the layout is decided from header labels and date counts only (no rows are passed in)', () => {
    expect(statementDateLayout(['TRANS POSTED DESCRIPTION'], [2, 2, 2])).toEqual({ columns: 2, transactionIndex: 0, basis: 'transaction' });
    expect(statementDateLayout(['Transaction details  Amount'], [1, 1, 1])).toEqual({ columns: 1, transactionIndex: null, basis: 'unknown' });
    expect(statementDateLayout(['Description'], [2, 2, 2, 2])).toEqual({ columns: 2, transactionIndex: null, basis: 'unknown' });
  });
});
