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

  // Owner (E4 AND E5): legitimate layouts must not cause unnecessary holds; wrong rows must still fail.
  describe('real layouts: multi-line descriptions and difficult scanned text', () => {
    const NL = String.fromCharCode(10);
    const rows = [
      { date: '2031-05-03', merchant: 'Synthetic Hardware Depot', amount: -88.4, type: 'Purchase' },
      { date: '2031-05-03', merchant: 'Synthetic Pharmacy', amount: -12.99, type: 'Purchase' },
      { date: '2031-05-07', merchant: 'Synthetic Employer Payroll', amount: 2100, type: 'Credit' },
    ];

    it('a description wrapped onto the NEXT line → pass', () => {
      const text = ['May 3 PURCHASE 88.40', 'SYNTHETIC HARDWARE DEPOT #221', 'May 3 SYNTHETIC PHARMACY 12.99', 'May 7 DIRECT DEPOSIT 2,100.00 CR', 'SYNTHETIC EMPLOYER PAYROLL'].join(NL);
      expect(deposit(rows, text)!.status).toBe('pass');
    });

    it('a description printed on the line BEFORE the date + amount line (OCR reading order) → pass', () => {
      const text = ['SYNTHETIC HARDWARE DEPOT', '05/03 88.40', 'SYNTHETIC PHARMACY', '05/03 12.99', 'SYNTHETIC EMPLOYER PAYROLL', '05/07 2,100.00 CR'].join(NL);
      expect(deposit(rows, text)!.status).toBe('pass');
    });

    it('a date-grouped layout (date header, then undated amount lines) → pass; the header date is required', () => {
      const text = ['Saturday, May 3', 'SYNTHETIC HARDWARE DEPOT 88.40', 'SYNTHETIC PHARMACY 12.99', 'Wednesday, May 7', 'SYNTHETIC EMPLOYER PAYROLL 2,100.00 CR'].join(NL);
      expect(deposit(rows, text)!.status).toBe('pass');
      // A row placed under the wrong date header is not matched.
      expect(deposit([{ ...rows[0], date: '2031-05-07' }, rows[1], rows[2]], text)!.status).toBe('fail');
    });

    it('scanned OCR with noise: running balance column, extra spaces, $ signs → pass', () => {
      const text = ['2031-05-03   Synthetic  Hardware Depot   $88.40    1,911.60', '2031-05-03 Synthetic Pharmacy $12.99 1,898.61', '2031-05-07 Synthetic Employer Payroll $2,100.00 CR 3,998.61'].join(NL);
      expect(deposit(rows, text)!.status).toBe('pass');
    });

    it('a running balance with "CR" does not decide the marker convention (Arch); unmarked debits stay unconfirmed → never a false pass', () => {
      const text = ['2031-05-03 SYNTHETIC HARDWARE DEPOT 88.40 1,911.60 CR', '2031-05-03 SYNTHETIC PHARMACY 12.99 1,898.61 CR', '2031-05-07 SYNTHETIC EMPLOYER PAYROLL 2,100.00 3,998.61 CR'].join(NL);
      const e = deposit(rows, text)!;
      expect(e.status).toBe('fail'); // no transaction-level direction printed → held (never verified), not passed
      expect(e.directionUnconfirmed).toBeGreaterThan(0);
    });

    it('column-wise OCR (all dates, then all descriptions, then all amounts): no line carries a row → UNAVAILABLE (text), never a pass', () => {
      const text = ['2031-05-03', '2031-05-03', '2031-05-07', 'SYNTHETIC HARDWARE DEPOT', 'SYNTHETIC PHARMACY', 'SYNTHETIC EMPLOYER PAYROLL', '88.40', '12.99', '2,100.00 CR'].join(NL);
      const e = deposit(rows, text)!;
      expect(e.status).toBe('unavailable');
      expect(e.unavailableReason).toBe('no_candidate_lines');
    });

    it('withdrawal / deposit COLUMNS with no markers: the running balance proves each direction (from the forward balance) → pass', () => {
      const text = ['Balance forward 2,000.00', '2031-05-03 SYNTHETIC HARDWARE DEPOT 88.40 1,911.60', '2031-05-03 SYNTHETIC PHARMACY 12.99 1,898.61', '2031-05-07 SYNTHETIC EMPLOYER PAYROLL 2,100.00 3,998.61'].join(NL);
      expect(deposit(rows, text)!.status).toBe('pass');
      // A deposit read as a withdrawal contradicts the balance movement → fail.
      expect(deposit([rows[0], rows[1], { ...rows[2], amount: -2100, type: 'Purchase' }], text)!.status).toBe('fail');
      // Glued PDF text ("88.401,911.60") reads the same way.
      const glued = ['Balance forward2,000.00', '2031-05-03SYNTHETIC HARDWARE DEPOT88.401,911.60', '2031-05-03SYNTHETIC PHARMACY12.991,898.61', '2031-05-07SYNTHETIC EMPLOYER PAYROLL2,100.003,998.61'].join(NL);
      expect(deposit(rows, glued)!.status).toBe('pass');
    });

    it('owed account (line of credit): the balance owing going UP is an advance (out), DOWN a payment (in)', () => {
      const loc = [
        { date: '2031-06-01', merchant: 'Advance To Chequing', amount: -50, type: 'Purchase' },
        { date: '2031-06-05', merchant: 'Payment Received Thank You', amount: -200, type: 'Payment' },
      ];
      const text = ['Opening balance owing 1,000.00', '01/06/2031 ADVANCE TO CHEQUING 50.00 1,050.00', '05/06/2031 PAYMENT RECEIVED THANK YOU 200.00 850.00'].join(NL);
      expect(matchTransactions({ rows: loc, statementText: text, rowsSource: 'claude_vision', accountClass: 'owed' }).status).toBe('pass');
    });

    it('no opening balance printed: the first row direction is not proven → fail (an honest hold, never a pass)', () => {
      const text = ['2031-05-03 SYNTHETIC HARDWARE DEPOT 88.40 1,911.60', '2031-05-03 SYNTHETIC PHARMACY 12.99 1,898.61', '2031-05-07 SYNTHETIC EMPLOYER PAYROLL 2,100.00 3,998.61'].join(NL);
      const e = deposit(rows, text)!;
      expect(e.status).toBe('fail');
      expect(e.matched).toBe(2);
      expect(e.directionUnconfirmed).toBe(1);
    });

    it('ADVERSARIAL on the same layouts: swapped amounts between same-day rows → fail', () => {
      const text = ['May 3 SYNTHETIC HARDWARE DEPOT 88.40', 'May 3 SYNTHETIC PHARMACY 12.99', 'May 7 SYNTHETIC EMPLOYER PAYROLL 2,100.00 CR'].join(NL);
      const swapped = [{ ...rows[0], amount: -12.99 }, { ...rows[1], amount: -88.4 }, rows[2]];
      expect(deposit(swapped, text)!.status).toBe('fail');
    });
  });

  // E5 Tier A (plan 10 / 10.7 / 10.8): deterministic suggestions from the independent text only.
  describe('E5 Tier A suggestions', () => {
    const NL = String.fromCharCode(10);
    const TXT = ['Balance forward 1,000.00', '2031-05-03 SYNTHETIC HARDWARE DEPOT 88.40 911.60', '2031-05-04 SYNTHETIC PHARMACY 12.99 898.61', '2031-05-07 SYNTHETIC EMPLOYER PAYROLL 2,100.00 2,998.61', 'Closing balance 2,998.61'].join(NL);
    const good = [
      { date: '2031-05-03', merchant: 'Synthetic Hardware Depot', amount: -88.4, type: 'Purchase' },
      { date: '2031-05-04', merchant: 'Synthetic Pharmacy', amount: -12.99, type: 'Purchase' },
      { date: '2031-05-07', merchant: 'Synthetic Employer Payroll', amount: 2100, type: 'Credit' },
    ];
    it('a misread amount → ONE correction suggestion with the statement\'s value; nothing is applied', () => {
      const misread = [{ ...good[0], amount: -84.4 }, good[1], good[2]];
      const e = deposit(misread, TXT)!;
      expect(e.status).toBe('fail');
      expect(e.suggestions).toHaveLength(1);
      expect(e.suggestions![0]).toMatchObject({ kind: 'correction', amount: -88.4, type: 'Purchase', rowKey: rowMatchKey(misread[0]) });
      expect(e.suggestions![0].id).toMatch(/^[0-9a-f]{32}$/);
      expect(misread[0].amount).toBe(-84.4); // the rows themselves are untouched
    });
    it('a missed row (with E4 failing on another row) → a missing_row suggestion (date, description, amount, direction from the balance)', () => {
      // E4 checks rows against lines; a missed row alone is caught by the printed totals, not by E4.
      const e = deposit([{ ...good[0], amount: -84.4 }, good[2]], TXT)!;
      expect(e.status).toBe('fail');
      const m = e.suggestions!.find((x) => x.kind === 'missing_row')!;
      expect(m).toMatchObject({ date: '2031-05-04', amount: -12.99, type: 'Purchase' });
      expect(m.description).toMatch(/SYNTHETIC PHARMACY/);
    });
    it('never from balance / total / summary lines, and nothing when E4 passes', () => {
      expect(deposit(good, TXT)!.suggestions).toBeUndefined();
      const e = deposit([{ ...good[0], amount: -84.4 }, good[1]], TXT + NL + '2031-05-31 TOTAL DEPOSITS 2,100.00')!;
      expect(e.status).toBe('fail');
      expect((e.suggestions || []).length).toBeGreaterThan(0);
      expect(e.suggestions!.every((x) => !/TOTAL|BALANCE/.test(x.description))).toBe(true);
      // Multi-word summary phrases are excluded too (the phrase list must really match them).
      const e2 = deposit([{ ...good[0], amount: -84.4 }, good[1], good[2]], [TXT, '2031-05-20 MINIMUM PAYMENT 25.00 CR', '2031-05-21 PAYMENT DUE 25.00 CR', '2031-05-22 SYNTHETIC BAKERY 4.50 CR'].join(NL))!;
      const missing = (e2.suggestions || []).filter((x) => x.kind === 'missing_row').map((x) => x.description);
      expect(missing.some((d) => /BAKERY/.test(d))).toBe(true);
      expect(missing.some((d) => /MINIMUM|DUE/.test(d))).toBe(false);
    });
    it('ambiguous (two candidate lines for one disputed row) → no correction suggestion', () => {
      const two = ['Balance forward 1,000.00', '2031-05-03 SYNTHETIC HARDWARE DEPOT 88.40 911.60', '2031-05-03 SYNTHETIC HARDWARE DEPOT 7.10 904.50'].join(NL);
      const e = deposit([{ ...good[0], amount: -50 }], two)!;
      expect((e.suggestions || []).filter((x) => x.kind === 'correction')).toHaveLength(0);
    });
  });
});
