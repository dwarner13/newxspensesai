/**
 * stagedStatementTotals (shared import approval plan §8.8): the approval card's Deposits / Withdrawals
 * come from the same engine and labels as the served per-statement figures — never summed by the UI.
 */
import { describe, it, expect } from 'vitest';
import { stagedStatementTotals } from '../_shared/financial-summary-v2';
import { buildPeriodAggregate } from '../../../src/shared/period-aggregate';

const FULL = { complete: true, truncated: false, rowsFetched: 4 };
const row = (date: string, amount: number, type: string, category: string | null = null) =>
  ({ date, amount, type, category, category_source: null }) as never;

describe('stagedStatementTotals', () => {
  const rows = [
    row('2026-10-02', 2500, 'income'),
    row('2026-10-05', -16.26, 'expense', 'Transportation'),
    row('2026-10-05', 16.26, 'income'),
    row('2026-10-09', -120.4, 'expense'),
  ];

  it('serves Deposits / Withdrawals / Net with the engine labels, categories not needed', () => {
    const t = stagedStatementTotals(rows, FULL);
    expect(t.labels).toEqual({ deposits: 'Deposits', withdrawals: 'Withdrawals', netCashFlow: 'Net Cash Flow' });
    expect(t.deposits.amount).toBeCloseTo(2516.26, 2);
    expect(t.withdrawals.amount).toBeCloseTo(136.66, 2);
    expect(t.netCashFlow.amount).toBeCloseTo(2379.6, 2);
    expect(t.count).toBe(4);
    expect(t.complete).toBe(true);
  });

  it('equals the engine aggregate the served per-statement figures use', () => {
    const agg = buildPeriodAggregate(rows as never, { fetch: { complete: true, truncated: false, rowsFetched: rows.length } });
    const t = stagedStatementTotals(rows, FULL);
    expect(t.deposits.cents).toBe(agg.cents.totalInflow);
    expect(t.withdrawals.cents).toBe(agg.cents.totalOutflow);
  });

  it('serves no income, spending or refund figures before categories are confirmed', () => {
    const t = stagedStatementTotals(rows, FULL) as Record<string, unknown>;
    for (const k of ['actualIncome', 'actualSpending', 'refunds', 'incomeSuggested']) expect(t[k]).toBeUndefined();
  });

  it('a row the engine cannot count makes the totals incomplete (the card must not show them as the statement)', () => {
    const t = stagedStatementTotals([...rows, row("not-a-date", -5, "expense")], FULL);
    expect(t.complete).toBe(false);
    expect(t.excluded).toBe(1);
  });
});

describe('stagedStatementTotals read completeness (AI Arch)', () => {
  const rows = [row('2026-10-02', 100, 'income'), row('2026-10-03', -40, 'expense')];
  it('a truncated read is never complete, even with no excluded rows', () => {
    const t = stagedStatementTotals(rows, { complete: false, truncated: true, rowsFetched: 1000 });
    expect(t.complete).toBe(false);
    expect(t.readComplete).toBe(false);
  });
  it('an incomplete read is never complete', () => {
    expect(stagedStatementTotals(rows, { complete: false, truncated: false, rowsFetched: 2 }).complete).toBe(false);
  });
});
