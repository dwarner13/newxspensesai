/**
 * Adversarial verification set (owner 2026-11-28: "Include adversarial tests where incorrect transactions
 * could still produce matching financial totals"; cases proposed by Prime HQ).
 *
 * Each case corrupts a correct extraction in a way a real reader could, then runs the PRODUCTION
 * decision: the universal reader reads the printed totals from the statement's own text (independent of
 * the rows), the reconciliation basis is built, and decideReconciliation decides as the commit gate does.
 * Each case records which check caught it, or that NONE did.
 *
 * E4 (owner: required for full verification) now runs after the totals and period checks, exactly as the gate
 * does: every row must be found one-to-one on its own line of the statement text (date + amount + direction +
 * description). The former KNOWN GAPS (A1, A3, A5, A7, A8: totals alone could not see them) are all held by it.
 * Owner requirement: zero false verifications; all eight cases are held, the correct extraction is verified.
 * The statement prints a running balance per row, as real statements do (it is E4's direction evidence).
 * Synthetic data only.
 */
import { describe, it, expect } from 'vitest';
import { readPrintedTotalsUniversal } from '../_shared/universalTotalsReader';
import { buildReconciliationBasis, decideReconciliation } from '../_shared/accountReconciliation';
import { checkRowsWithinPeriod, readPrintedPeriodFromText } from '../_shared/statementPeriodCheck';
import { matchTransactions } from '../_shared/transactionMatch';

type Row = { date: string; merchant: string; amount: number };
const TRUTH: Row[] = [
  { date: '2026-03-02', merchant: 'BLUEFIN FUEL', amount: -50.0 },
  { date: '2026-03-04', merchant: 'CEDAR CAFE', amount: -12.34 },
  { date: '2026-03-06', merchant: 'SUMMIT HARDWARE', amount: -43.21 },
  { date: '2026-03-08', merchant: 'LANTERN BOOKS', amount: -50.0 },
  { date: '2026-03-10', merchant: 'ORCHARD MARKET', amount: -10.0 },
  { date: '2026-03-11', merchant: 'ORCHARD MARKET', amount: -10.0 },
  { date: '2026-03-12', merchant: 'GLACIER TELECOM', amount: -1070.12 },
  { date: '2026-03-15', merchant: 'PAYROLL DEPOSIT ACME LTD', amount: 1500.0 },
  { date: '2026-03-20', merchant: 'E-TRANSFER RECEIVED', amount: 25.0 },
  { date: '2026-03-22', merchant: 'HEARTH UTILITIES', amount: -25.0 },
  { date: '2026-03-25', merchant: 'KESTREL OUTFITTERS', amount: -100.0 },
];
const sum = (rows: Row[], sign: 1 | -1) => Math.round(rows.filter((r) => Math.sign(r.amount) === sign).reduce((a, r) => a + Math.abs(r.amount), 0) * 100) / 100;
const OUT = sum(TRUTH, -1); // 1370.67
const IN = sum(TRUTH, 1); // 1525.00
const OPEN = 2000;
const CLOSE = Math.round((OPEN - OUT + IN) * 100) / 100;
const money = (n: number) => n.toLocaleString('en-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const STATEMENT = (newBalanceWording = false) => [
  'Coastline Savings Bank', 'Everyday Chequing', 'Statement period 2026-03-01 to 2026-03-31',
  `Opening balance ${money(OPEN)}`, `Total withdrawals ${money(OUT)}`, `Total deposits ${money(IN)}`, `${newBalanceWording ? 'New balance' : 'Closing balance'} ${money(CLOSE)}`,
  ...(() => {
    let bal = OPEN;
    return TRUTH.map((r) => { bal = Math.round((bal + r.amount) * 100) / 100; return `${r.date} ${r.merchant} ${money(Math.abs(r.amount))} ${money(bal)}`; });
  })(),
].join('\n');

/** The production decision for a set of extracted rows against the statement's own text. */
function decide(text: string, rows: Row[]) {
  const ind = readPrintedTotalsUniversal(text);
  const printed = ind ? { totalDeducted: ind.totalDeducted ?? undefined, totalAdded: ind.totalAdded ?? undefined, openingBalance: ind.openingBalance ?? undefined, closingBalance: ind.closingBalance ?? undefined } : {};
  const basis = buildReconciliationBasis(printed as Record<string, unknown>, printed as Record<string, number>, text);
  const d = decideReconciliation({ totalDeducted: ind?.totalDeducted ?? null, totalAdded: ind?.totalAdded ?? null }, { ...basis, totalsOrientation: 'as_named' }, sum(rows, -1), sum(rows, 1));
  if (d.state !== 'reconciled') return d.state;
  // Step 6 (E4), first check, exactly as the gate runs it after a reconciled decision.
  const period = checkRowsWithinPeriod(readPrintedPeriodFromText(text), rows.map((r) => r.date));
  if (period.status === 'rows_outside_period') return 'held_period';
  // E4, required for full verification (owner): one-to-one against the statement's own text.
  const e4 = matchTransactions({ rows: rows.map((r) => ({ ...r, type: r.amount < 0 ? 'Purchase' : 'Credit' })), statementText: text, rowsSource: 'claude_vision', accountClass: 'deposit' });
  return e4.status === 'pass' ? 'independent' : e4.status === 'fail' ? 'held_e4' : 'e4_unavailable';
}

const replace = (i: number, r: Partial<Row>) => TRUTH.map((t, k) => (k === i ? { ...t, ...r } : t));

describe('control', () => {
  it('the correct extraction is independently reconciled', () => {
    expect(decide(STATEMENT(), TRUTH)).toBe('independent');
  });
});

describe('caught by the totals check', () => {
  it('A2 compensating cross-direction: drop a $25 debit AND a $25 credit → totals off → failed (held)', () => {
    const rows = TRUTH.filter((r) => !(r.merchant === 'HEARTH UTILITIES' || r.merchant === 'E-TRANSFER RECEIVED'));
    expect(decide(STATEMENT(), rows)).toBe('failed');
  });

  it('A2 variant, balances-only statement (no printed totals): the identity still holds → LIMITED, never reconciled', () => {
    const balancesOnly = STATEMENT().split('\n').filter((l) => !/^Total /.test(l)).join('\n');
    const rows = TRUTH.filter((r) => !(r.merchant === 'HEARTH UTILITIES' || r.merchant === 'E-TRANSFER RECEIVED'));
    const ind = readPrintedTotalsUniversal(balancesOnly);
    const basis = buildReconciliationBasis(
      { openingBalance: ind?.openingBalance, closingBalance: ind?.closingBalance },
      { openingBalance: ind?.openingBalance ?? undefined, closingBalance: ind?.closingBalance ?? undefined } as Record<string, number>,
      balancesOnly,
    );
    expect(decideReconciliation({ totalDeducted: null, totalAdded: null }, basis, sum(rows, -1), sum(rows, 1))).toMatchObject({ state: 'limited', balancesAgree: true });
  });

  it('A6 full sign inversion on a deposit account that prints "New balance" (the Batch 2 double fault) → failed', () => {
    const rows = TRUTH.map((r) => ({ ...r, amount: -r.amount }));
    expect(decide(STATEMENT(true), rows)).toBe('failed');
  });
});

describe('caught by the statement-period check (Step 6, first E4 check)', () => {
  it('A4 a row dated outside the statement period → held (rows_outside_period)', () => {
    expect(decide(STATEMENT(), replace(10, { date: '2026-04-09' }))).toBe('held_period');
  });
  it('within the 3-day grace the PERIOD check does not hold; E4 then holds a row whose date is not the one printed on its line', () => {
    const rows = replace(10, { date: '2026-04-02' });
    expect(checkRowsWithinPeriod(readPrintedPeriodFromText(STATEMENT()), rows.map((r) => r.date)).status).not.toBe('rows_outside_period');
    expect(decide(STATEMENT(), rows)).toBe('held_e4');
    // A card layout printing BOTH the transaction and the posting date still matches (E4 reads every date on a line).
    const twoDates = STATEMENT().replace('2026-03-25 KESTREL OUTFITTERS', '2026-03-25 2026-04-02 KESTREL OUTFITTERS');
    expect(decide(twoDates, rows)).toBe('independent');
  });
});

describe('caught by E4 (formerly KNOWN GAPS: totals alone could not see these)', () => {
  it('A1 compensating drop + duplicate: drop one $50.00 debit, duplicate another $50.00 debit → held by E4', () => {
    const rows = [...TRUTH.filter((r) => r.merchant !== 'LANTERN BOOKS'), TRUTH[0]];
    expect(decide(STATEMENT(), rows)).toBe('held_e4');
  });

  it('A3 amount transposition between two rows in the same direction (12.34 ↔ 43.21) → held by E4', () => {
    const rows = TRUTH.map((r) => (r.amount === -12.34 ? { ...r, amount: -43.21 } : r.amount === -43.21 ? { ...r, amount: -12.34 } : r));
    expect(decide(STATEMENT(), rows)).toBe('held_e4');
  });

  it('(moved) A4 is now CAUGHT by the statement-period check: see "caught by the period check"', () => {
    expect(true).toBe(true);
  });

  it('A5 two $10.00 rows read as one $20.00 row → held by E4', () => {
    const rows = [...TRUTH.filter((r) => r.amount !== -10), { date: '2026-03-10', merchant: 'ORCHARD MARKET', amount: -20 }];
    expect(decide(STATEMENT(), rows)).toBe('held_e4');
  });

  it('A7 amounts right, merchants swapped between two rows → held by E4 (the description must be on the same line)', () => {
    const rows = TRUTH.map((r, i) => (i === 1 ? { ...r, merchant: TRUTH[2].merchant } : i === 2 ? { ...r, merchant: TRUTH[1].merchant } : r));
    expect(decide(STATEMENT(), rows)).toBe('held_e4');
  });

  it('A8 one amount misread (1,070.12 → 1,007.12) PLUS another row off by the same +63.00 → held by E4', () => {
    const rows = TRUTH.map((r) => (r.amount === -1070.12 ? { ...r, amount: -1007.12 } : r.amount === -100 ? { ...r, amount: -163 } : r));
    expect(decide(STATEMENT(), rows)).toBe('held_e4');
  });
});

describe('owner: all eight adversarial cases (A1-A8) → never verified', () => {
  it('A1-A8 are each held (totals, period or E4); the correct extraction alone is verified', () => {
    const cases: Record<string, Row[]> = {
      A1: [...TRUTH.filter((r) => r.merchant !== 'LANTERN BOOKS'), TRUTH[0]],
      A2: TRUTH.filter((r) => !(r.merchant === 'HEARTH UTILITIES' || r.merchant === 'E-TRANSFER RECEIVED')),
      A3: TRUTH.map((r) => (r.amount === -12.34 ? { ...r, amount: -43.21 } : r.amount === -43.21 ? { ...r, amount: -12.34 } : r)),
      A4: replace(10, { date: '2026-04-09' }),
      A5: [...TRUTH.filter((r) => r.amount !== -10), { date: '2026-03-10', merchant: 'ORCHARD MARKET', amount: -20 }],
      A6: TRUTH.map((r) => ({ ...r, amount: -r.amount })),
      A7: TRUTH.map((r, i) => (i === 1 ? { ...r, merchant: TRUTH[2].merchant } : i === 2 ? { ...r, merchant: TRUTH[1].merchant } : r)),
      A8: TRUTH.map((r) => (r.amount === -1070.12 ? { ...r, amount: -1007.12 } : r.amount === -100 ? { ...r, amount: -163 } : r)),
    };
    const outcome = Object.fromEntries(Object.entries(cases).map(([k, rows]) => [k, decide(STATEMENT(k === 'A6'), rows)]));
    for (const [k, v] of Object.entries(outcome)) expect(v, k).not.toBe('independent');
    expect(decide(STATEMENT(), TRUTH)).toBe('independent');
  });
});
