/**
 * AR-1c §C7 income-purpose reconciliation (owner 2026-11-27; display O-C7-1 approved).
 * Architecture rules from the design:
 *  - unknown purpose never maps to refund (nor to income by default);
 *  - every standard income synonym maps to income;
 *  - payment method ("E-Transfer" as a category) never decides purpose;
 *  - custom categories survive classification unchanged and are unconfirmed, not refunds;
 *  - Deposits and Net Cash Flow are unchanged (direction only); unconfirmed money in is in Deposits
 *    and never in income, refunds or transfers.
 * Plus the before/after comparison (synthetic fixture; totals and counts only).
 */
import { describe, it, expect } from 'vitest';
import { classifyCashFlow, STANDARD_INCOME_CATEGORIES, canonicalSpendingCategories } from '../../../../src/shared/financial-taxonomy';
import { buildPeriodAggregate } from '../../../../src/shared/period-aggregate';
import { buildStatementBreakdown } from '../../../../src/shared/statement-breakdown';
import { SUMMARY_WORDING } from '../../_shared/financial-summary-v2';
import { FINANCIAL_LABELS } from '../../../../src/lib/financialLabels';
import { legacyInflowPurpose } from '../../../../src/shared/__tests__/fixtures/ar1c-legacy-inflow-purpose';

const inflow = (category: string | null, subcategory: string | null = null) =>
  classifyCashFlow({ type: 'income', category, subcategory, amount: 100 }).purpose;

describe('AR-1c §C7: purpose precedence for money in', () => {
  it('unknown purpose is never a refund and never income by default', () => {
    for (const c of [null, '', 'Uncategorized', 'Other', 'Needs Review', 'Deposit', 'Misc', 'Something New']) {
      expect(inflow(c), String(c)).toBe('unconfirmed_inflow');
    }
  });
  it('every standard income synonym maps to income', () => {
    for (const c of STANDARD_INCOME_CATEGORIES) expect(inflow(c), c).toBe('income');
    for (const c of ['Salary', 'Payroll', 'Wages', 'Pension', 'Interest', 'Dividends', 'Employment Income', 'Business Income']) {
      expect(inflow(c), c).toBe('income');
    }
  });
  it('payment method never decides purpose: "E-Transfer" as a category is unconfirmed', () => {
    expect(inflow('E-Transfer')).toBe('unconfirmed_inflow');
    expect(inflow('e-transfer')).toBe('unconfirmed_inflow');
    // canonical transfer subcategory under Transfers stays a transfer
    expect(inflow('Transfers', 'E-Transfer')).toBe('transfer_in');
  });
  it('custom categories are unconfirmed (not refunds) and the stored category is untouched', () => {
    const tx = { type: 'income', category: "Mom's Rent Share", subcategory: null, amount: 450 };
    const before = JSON.stringify(tx);
    expect(classifyCashFlow(tx).purpose).toBe('unconfirmed_inflow');
    expect(JSON.stringify(tx)).toBe(before);
  });
  it('canonical spending categories on money in stay refunds (P-LIVE-03 unchanged)', () => {
    for (const c of ['Groceries', 'Shopping', 'Food & Dining']) {
      expect(canonicalSpendingCategories().has(c.toLowerCase()), c).toBe(true);
      expect(inflow(c), c).toBe('refund');
    }
  });
  it('transfers and card/loan payments received are unchanged', () => {
    expect(inflow('Transfers')).toBe('transfer_in');
    expect(inflow('Debt Payments')).toBe('debt_repayment_in');
  });
});

describe('AR-1c §C7: totals (owner O-C7-1)', () => {
  const rows = [
    { date: '2026-10-01', type: 'income', amount: 3000, category: 'Salary' },
    { date: '2026-10-02', type: 'income', amount: 200, category: 'E-Transfer' },
    { date: '2026-10-03', type: 'income', amount: 50, category: null },
    { date: '2026-10-04', type: 'income', amount: 20, category: 'Groceries' },
    { date: '2026-10-05', type: 'income', amount: 500, category: 'Transfers' },
    { date: '2026-10-06', type: 'expense', amount: -400, category: 'Groceries' },
  ];
  const agg = buildPeriodAggregate(rows, { fetch: { complete: true, truncated: false, rowsFetched: rows.length } });

  it('unconfirmed money in is in Deposits, never in income, refunds or transfers; separate amount and count', () => {
    expect(agg.cents.unconfirmedInflow).toBe(25000);
    expect(agg.counts.unconfirmedInflow).toBe(2);
    expect(agg.cents.income).toBe(300000);
    expect(agg.cents.refunds).toBe(2000);
    expect(agg.cents.transferIn).toBe(50000);
    expect(agg.cents.totalInflow).toBe(300000 + 25000 + 2000 + 50000);
  });
  it('statement breakdown keeps unconfirmed money in as a deposit line (reconciles)', () => {
    const b = buildStatementBreakdown(rows);
    // every deposit is on a line: nothing unexplained (an unhandled purpose would leave a difference)
    expect(b.unexplainedDifferenceCents.deposits).toBe(0);
    const other = b.lines.find(l => l.key === 'other_deposits');
    expect(other).toBeDefined();
  });
  it('Prime can never present unconfirmed money in as income (meaning check)', async () => {
    const { verifyReplyFigures } = await import('../../../../src/shared/turn-evidence-ledger');
    const { figuresFromToolResult, meaningFiguresFromToolResult } = await import('../../../../src/shared/statement-reconciliation-guard');
    // real cash_flow_summary shape: income/incomeConfirmed = confirmed; suggested and unconfirmed served apart
    const tool = { queryStatus: 'verified', income: 3000, incomeConfirmed: 3000, incomeSuggestedByCategory: 900, unconfirmedMoneyIn: 250, totalInflow: 4150 };
    const ev = { toolFigures: figuresFromToolResult(tool, []), meaningFigures: meaningFiguresFromToolResult(tool), userMessage: 'how much did I earn?' };
    expect(verifyReplyFigures('Your income was $3,000.00.', ev).ok).toBe(true);
    expect(verifyReplyFigures('Your income was $250.00.', ev).ok).toBe(false);   // unconfirmed money in
    expect(verifyReplyFigures('Your income was $900.00.', ev).ok).toBe(false);   // suggested by an automatic label
    // a by-category bucket alone (no confirmed figure served) never verifies an income claim
    const raw = { queryStatus: 'verified', cents: { income: 390000 } };
    expect(verifyReplyFigures('Your income was $3,900.00.', { toolFigures: figuresFromToolResult(raw, []), meaningFigures: meaningFiguresFromToolResult(raw), userMessage: 'x' }).ok).toBe(false);
    // the suggestion may be described as a suggestion
    expect(verifyReplyFigures('Tag suggests $900.00 might be income, based on automatic category labels.', ev).ok).toBe(true);
  });
  it('the label is the owner\'s wording, identical on server and client', () => {
    expect(SUMMARY_WORDING.labels.unconfirmedMoneyIn).toBe('Money in — purpose not confirmed');
    expect(FINANCIAL_LABELS.unconfirmedMoneyIn).toBe(SUMMARY_WORDING.labels.unconfirmedMoneyIn);
  });
});

describe('owner two-tier rule (2026-11-28): automatic labels are suggestions', () => {
  it('confirmed category sources = Tag\'s verified-customer sources + tag_confirmed (kept in step)', async () => {
    const { CUSTOMER_CONFIRMED_CATEGORY_SOURCES } = await import('../../../../src/shared/financial-taxonomy');
    const { VERIFIED_CUSTOMER_SOURCES } = await import('../../../../src/shared/tag-status');
    // set comparison: holds both before and after Tag adds 'tag_confirmed' to VERIFIED_CUSTOMER_SOURCES
    expect([...CUSTOMER_CONFIRMED_CATEGORY_SOURCES].sort()).toEqual([...new Set([...VERIFIED_CUSTOMER_SOURCES, 'tag_confirmed'])].sort());
  });
  it('the same deposits split into confirmed vs suggested by who set the category; totals unchanged', () => {
    const rows = [
      { date: '2026-10-01', type: 'income', amount: 3000, category: 'Salary', category_source: 'user_edit' },
      { date: '2026-10-02', type: 'income', amount: 1200, category: 'Salary', category_source: 'ai' },
      { date: '2026-10-03', type: 'income', amount: 20, category: 'Groceries', category_source: 'merchant_map' },
      { date: '2026-10-04', type: 'income', amount: 500, category: 'Transfers', category_source: 'user_edit' },
    ];
    const agg = buildPeriodAggregate(rows, { fetch: { complete: true, truncated: false, rowsFetched: rows.length } });
    expect(agg.cents.income).toBe(420000);              // by category (internal)
    expect(agg.confirmed.cents.income).toBe(300000);    // Actual Income
    expect(agg.confirmed.cents.refunds).toBe(0);        // the Groceries refund is only suggested
    expect(agg.confirmed.cents.transferIn).toBe(50000);
    expect(agg.cents.totalInflow).toBe(472000);         // Deposits include everything
  });
});

describe('AR-1c before/after comparison (synthetic; totals and counts only)', () => {
  const sample: Array<[string | null, number]> = [
    ['Salary', 3000], ['Payroll', 2800], ['Wages', 900], ['E-Transfer', 200], ['Deposit', 150], [null, 50],
    ['Uncategorized', 40], ['Other', 30], ["Mom's Rent Share", 450], ['Groceries', 20], ['Income', 100],
    ['Cashback', 5], ['Transfers', 500],
  ];
  const tally = (fn: (c: string | null) => string) => {
    const t: Record<string, { cents: number; count: number }> = {};
    for (const [c, amt] of sample) {
      const p = fn(c);
      t[p] = t[p] ?? { cents: 0, count: 0 };
      t[p].cents += amt * 100; t[p].count++;
    }
    return t;
  };
  const before = tally(c => legacyInflowPurpose(c, null));
  const after = tally(c => inflow(c));

  it('Deposits are unchanged; income/refunds shift exactly as the design predicts', () => {
    const sum = (t: typeof before) => Object.values(t).reduce((s, x) => s + x.cents, 0);
    expect(sum(after)).toBe(sum(before)); // Deposits unchanged (direction only)
    // before: Salary/Payroll/Wages/E-Transfer/Deposit/custom/Groceries = refund; uncategorized/other/null/Income/Cashback = income
    expect(before.refund.cents).toBe((3000 + 2800 + 900 + 200 + 150 + 450 + 20) * 100);
    expect(before.income.cents).toBe((50 + 40 + 30 + 100 + 5) * 100);
    // after: salary-type → income ↑; refunds ↓ to real spending refunds; unconfirmed holds the rest
    expect(after.income.cents).toBe((3000 + 2800 + 900 + 100 + 5) * 100);
    expect(after.refund.cents).toBe(20 * 100);
    expect(after.unconfirmed_inflow).toEqual({ cents: (200 + 150 + 50 + 40 + 30 + 450) * 100, count: 6 });
    expect(after.transfer_in.cents).toBe(before.transfer_in.cents);
  });

  it('owner check: Deposits, Net Cash Flow and the internal-movement net are unchanged over 2,000 random rows', () => {
    // deterministic pseudo-random rows over every category family, both directions, all sign quirks
    let seed = 20261128;
    const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const cats = [null, '', 'Uncategorized', 'Other', 'Needs Review', 'Salary', 'Payroll', 'Income', 'Business Income', 'Interest',
      'Cashback', 'E-Transfer', 'Deposit', "Mom's Rent Share", 'Groceries', 'Shopping', 'Food & Dining', 'Transfers',
      'Debt Payments', 'Savings', 'Investments', 'Bank Fees', 'Utilities'];
    const subs = [null, 'E-Transfer', 'Car Loan', 'TFSA', 'ATM Withdrawal', 'Mortgage', null, null];
    const rows = Array.from({ length: 2000 }, (_, i) => ({
      date: `2026-10-${String(1 + (i % 28)).padStart(2, '0')}`,
      type: rnd() < 0.5 ? 'income' : 'expense',
      amount: Math.round((rnd() * 4000 - 200) * 100) / 100,
      category: cats[Math.floor(rnd() * cats.length)],
      subcategory: subs[Math.floor(rnd() * subs.length)],
    }));
    const after = buildPeriodAggregate(rows, { fetch: { complete: true, truncated: false, rowsFetched: rows.length } }).cents;
    // BEFORE: the same aggregate with the legacy inflow rule (outflow rules are unchanged by AR-1c)
    let inBefore = 0; let incomeRefundBefore = 0;
    for (const r of rows) {
      const c = classifyCashFlow(r);
      if (c.direction !== 'inflow' || c.amountCents === null) continue;
      inBefore += c.amountCents;
      const p = legacyInflowPurpose(r.category, r.subcategory);
      if (p === 'income' || p === 'refund') incomeRefundBefore += c.amountCents;
    }
    const outflowNetPart = after.spending + after.debtPayments + after.otherNonSpend + after.classificationConflict;
    expect(after.totalInflow).toBe(inBefore);                                        // Deposits unchanged
    expect(after.rawNetCashMovement).toBe(inBefore - after.totalOutflow);            // Net Cash Flow unchanged
    expect(after.netExcludingInternalMovements).toBe(incomeRefundBefore - outflowNetPart); // internal-movement net unchanged
    expect(after.unconfirmedInflow).toBeGreaterThan(0);
  });
});
