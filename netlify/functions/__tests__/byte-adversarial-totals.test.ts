/**
 * Adversarial verification set (owner 2026-11-28: "Include adversarial tests where incorrect transactions
 * could still produce matching financial totals"; cases proposed by Prime HQ).
 *
 * Each case corrupts a correct extraction in a way a real reader could, then runs the PRODUCTION
 * decision: the universal reader reads the printed totals from the statement's own text (independent of
 * the rows), the reconciliation basis is built, and decideReconciliation decides as the commit gate does.
 * Each case records which check caught it, or that NONE did.
 *
 * KNOWN GAPS, asserted on purpose so the report stays honest: totals cannot see A1, A3, A5, A7 or A8
 * (A4 is now caught by the statement-period check, the first E4 check).
 * Today they reconcile as 'independent'. That is the evidence that transaction-level evidence (E4, Step 6)
 * must be required before any of them can be caught. When E4 lands, these expectations change to 'held'.
 * Synthetic data only.
 */
import { describe, it, expect } from 'vitest';
import { readPrintedTotalsUniversal } from '../_shared/universalTotalsReader';
import { buildReconciliationBasis, decideReconciliation } from '../_shared/accountReconciliation';
import { checkRowsWithinPeriod, readPrintedPeriodFromText } from '../_shared/statementPeriodCheck';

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
  ...TRUTH.map((r) => `${r.date} ${r.merchant} ${money(Math.abs(r.amount))}`),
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
  return period.status === 'rows_outside_period' ? 'held_period' : 'independent';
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
  it('within the 3-day grace is not a hold (transaction vs posting dates)', () => {
    expect(decide(STATEMENT(), replace(10, { date: '2026-04-02' }))).toBe('independent');
  });
});

describe('KNOWN GAPS: totals alone cannot see these (each needs further E4 transaction-level evidence)', () => {
  it('A1 compensating drop + duplicate: drop one $50.00 debit, duplicate another $50.00 debit → still independent', () => {
    const rows = [...TRUTH.filter((r) => r.merchant !== 'LANTERN BOOKS'), TRUTH[0]];
    expect(decide(STATEMENT(), rows)).toBe('independent');
  });

  it('A3 amount transposition between two rows in the same direction (12.34 ↔ 43.21) → still independent', () => {
    const rows = TRUTH.map((r) => (r.amount === -12.34 ? { ...r, amount: -43.21 } : r.amount === -43.21 ? { ...r, amount: -12.34 } : r));
    expect(decide(STATEMENT(), rows)).toBe('independent');
  });

  it('(moved) A4 is now CAUGHT by the statement-period check: see "caught by the period check"', () => {
    expect(true).toBe(true);
  });

  it('A5 two $10.00 rows read as one $20.00 row → still independent', () => {
    const rows = [...TRUTH.filter((r) => r.amount !== -10), { date: '2026-03-10', merchant: 'ORCHARD MARKET', amount: -20 }];
    expect(decide(STATEMENT(), rows)).toBe('independent');
  });

  it('A7 amounts right, merchants swapped between two rows → still independent (affects categorization only)', () => {
    const rows = TRUTH.map((r, i) => (i === 1 ? { ...r, merchant: TRUTH[2].merchant } : i === 2 ? { ...r, merchant: TRUTH[1].merchant } : r));
    expect(decide(STATEMENT(), rows)).toBe('independent');
  });

  it('A8 one amount misread (1,070.12 → 1,007.12) PLUS another row off by the same +63.00 → still independent', () => {
    const rows = TRUTH.map((r) => (r.amount === -1070.12 ? { ...r, amount: -1007.12 } : r.amount === -100 ? { ...r, amount: -163 } : r));
    expect(decide(STATEMENT(), rows)).toBe('independent');
  });
});
