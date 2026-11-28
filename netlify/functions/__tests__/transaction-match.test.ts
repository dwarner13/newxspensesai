/**
 * E4 transaction-level verification (owner Step 6; joint review 9.9; Arch: one-to-one, the SAME source row,
 * date + amount + direction + description, a channel other than the row extractor). Synthetic data only.
 */
import { describe, it, expect } from 'vitest';
import { matchTransactions, transactionMatchHolds, rowMatchKey } from '../_shared/transactionMatch';

const deposit = (rows: Array<Record<string, unknown>>, text: string, rowsSource = 'claude_vision') =>
  matchTransactions({ rows, statementText: text, rowsSource, accountClass: 'deposit' });

const ROWS = [
  { date: '2031-03-05', merchant: 'Synthetic Grocer', amount: -42.1, type: 'Purchase' },
  { date: '2031-03-09', merchant: 'Synthetic Transit', amount: -3.25, type: 'Purchase' },
  { date: '2031-03-15', merchant: 'Synthetic Payroll', amount: 1500, type: 'Credit' },
];
const TEXT = [
  'Synthetic Bank chequing statement',
  'Date Description Amount',
  'Mar 5 SYNTHETIC GROCER #12 42.10',
  'Mar 9 SYNTHETIC TRANSIT 3.25',
  'Mar 15 SYNTHETIC PAYROLL DEP 1,500.00 CR',
].join('\n');

describe('E4: transaction-level verification', () => {
  it('every row found once in the statement text, with date + amount + direction + description → pass; the gate re-check passes', () => {
    const e = deposit(ROWS, TEXT)!;
    expect(e).toMatchObject({ rows: 3, matched: 3, unmatched: 0, directionUnconfirmed: 0, pass: true, channel: 'statement_text' });
    expect(transactionMatchHolds(e, ROWS)).toBe('pass');
    expect(JSON.stringify(e)).not.toMatch(/GROCER|42\.1|Synthetic/i); // only hashes and counts are kept
  });

  it('unavailable is decided from the TEXT only: rows read from the text itself, or no date + amount lines at all', () => {
    const same = deposit(ROWS, TEXT, 'ocr_text');
    expect(same).toMatchObject({ status: 'unavailable', unavailableReason: 'rows_from_text', pass: false });
    expect(transactionMatchHolds(same, ROWS)).toBe('unavailable');
    const noLines = deposit(ROWS, ['Synthetic Bank', 'Thank you for banking with us'].join(String.fromCharCode(10)));
    expect(noLines).toMatchObject({ status: 'unavailable', unavailableReason: 'no_candidate_lines' });
    expect(transactionMatchHolds(noLines, ROWS)).toBe('unavailable');
    // No record at all is a processing failure: 'missing', never 'unavailable' and never a pass.
    expect(transactionMatchHolds(null, ROWS)).toBe('missing');
    // An 'unavailable' record for a different number of rows does not carry over.
    expect(transactionMatchHolds(noLines, ROWS.slice(0, 2))).toBe('missing');
  });

  it('candidate lines exist but nothing matches (0 of N) → FAIL, never unavailable (Arch)', () => {
    const e = deposit(ROWS.map((r) => ({ ...r, amount: Number(r.amount) * 3 })), TEXT)!;
    expect(e).toMatchObject({ status: 'fail', matched: 0 });
    expect(transactionMatchHolds(e, ROWS.map((r) => ({ ...r, amount: Number(r.amount) * 3 })))).toBe('fail');
  });

  it('ADVERSARIAL: compensating amount errors that keep the totals equal → fail', () => {
    const wrong = [{ ...ROWS[0], amount: -32.1 }, { ...ROWS[1], amount: -13.25 }, ROWS[2]]; // sum unchanged
    const e = deposit(wrong, TEXT)!;
    expect(e.pass).toBe(false);
    expect(e.unmatched).toBe(2);
  });

  it('ADVERSARIAL: right amounts on the wrong dates (or swapped between rows) → fail', () => {
    expect(deposit([{ ...ROWS[0], date: '2031-03-06' }, ROWS[1], ROWS[2]], TEXT)!.pass).toBe(false);
    const swapped = [{ ...ROWS[0], amount: -3.25 }, { ...ROWS[1], amount: -42.1 }, ROWS[2]];
    expect(deposit(swapped, TEXT)!.pass).toBe(false);
  });

  it('ADVERSARIAL: a duplicated row cannot reuse one source line (one-to-one)', () => {
    const e = deposit([...ROWS, ROWS[0]], TEXT)!;
    expect(e.matched).toBe(3);
    expect(e.pass).toBe(false);
  });

  it('ADVERSARIAL: the description must be on the same source line; another merchant with the same date and amount does not count', () => {
    expect(deposit([{ ...ROWS[0], merchant: 'Other Store' }, ROWS[1], ROWS[2]], TEXT)!.pass).toBe(false);
  });

  it('ADVERSARIAL: direction — a credit read as a debit (the line says CR) → fail', () => {
    expect(deposit([ROWS[0], ROWS[1], { ...ROWS[2], amount: -1500, type: 'Purchase' }], TEXT)!.pass).toBe(false);
  });

  it('no direction printed anywhere (no marker, no convention) → direction unconfirmed → not a pass', () => {
    const plain = TEXT.replace(' CR', '');
    const e = deposit(ROWS, plain)!;
    expect(e.directionUnconfirmed).toBe(3);
    expect(e.pass).toBe(false);
  });

  it('card statement: purchases unmarked, payment printed with a minus (a credit to the card) → pass', () => {
    const rows = [
      { date: '2031-04-02', merchant: 'Synthetic Cafe', amount: -6.5, type: 'Purchase' },
      { date: '2031-04-10', merchant: 'Payment Thank You', amount: -500, type: 'Payment' },
    ];
    const text = ['04/02 SYNTHETIC CAFE 6.50', '04/10 PAYMENT THANK YOU -500.00'].join('\n');
    const e = matchTransactions({ rows, statementText: text, rowsSource: 'claude_vision', accountClass: 'owed' })!;
    expect(e.pass).toBe(true);
  });

  it('the gate re-check: an edited, added or removed staged row after matching → fail', () => {
    const e = deposit(ROWS, TEXT)!;
    expect(transactionMatchHolds(e, [{ ...ROWS[0], amount: -42.11 }, ROWS[1], ROWS[2]])).toBe('fail');
    expect(transactionMatchHolds(e, [...ROWS, ROWS[1]])).toBe('fail');
    expect(transactionMatchHolds(e, ROWS.slice(0, 2))).toBe('fail');
    expect(transactionMatchHolds({ ...e, matchedKeys: [...e.matchedKeys.slice(0, 2), rowMatchKey({ ...ROWS[0], amount: -1 })] }, ROWS)).toBe('fail');
    expect(transactionMatchHolds({ ...e, rowsSource: 'ocr_text' }, ROWS)).toBe('missing'); // a passing record from the text channel is not valid
    expect(transactionMatchHolds({ ...e, status: 'unavailable', unavailableReason: 'no_rows' }, ROWS)).toBe('missing');
  });

  it('benchmark mw-card-scan shape: sums equal, but no row is on its source line → fail (the false verification is caught)', () => {
    const misread = ROWS.map((r, i) => ({ ...r, date: `2031-03-2${i}` })); // every date wrong, amounts and sums right
    const e = deposit(misread, TEXT)!;
    expect(e.matched).toBe(0);
    expect(e.pass).toBe(false);
    expect(e.status).toBe('fail');
  });
});
