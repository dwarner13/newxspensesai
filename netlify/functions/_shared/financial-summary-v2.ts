/**
 * fst2-summary-2 (owner GO 2026-11-26, UNIFIED FINANCIAL ENGINE). Pure assembly of the additive
 * contract fields from the ONE shared engine — no arithmetic of its own beyond grouping and summing
 * the engine's already-classified cents:
 *   buildPeriodAggregate (labels, refunds, categories) · buildStatementBreakdown (reconciled lines)
 *   · statement-coverage + coverage-insights (comparability, periods, insights)
 *   · TAX_SECTIONS (possible business expenses, needs review only).
 * Contract: Desktop/xspensesai-security-evidence/FST2_SUMMARY_2_CONTRACT.md.
 */
import { buildPeriodAggregate, type AggregateRow, type PeriodAggregate, type AggregateFetchCompleteness } from '../../../src/shared/period-aggregate';
import { buildStatementBreakdown } from '../../../src/shared/statement-breakdown';
import { toBreakdownOutput } from '../../../src/agent/tools/impl/cash_flow_summary';
import type { StatementCoverage } from '../../../src/shared/statement-coverage';
import { comparablePeriods, periodFigures, buildInsights, buildCategoryInsights, comparisonAllowedInRange, STABLE_MIN_PERIODS, type Insight } from '../../../src/shared/coverage-insights';
import { classifyCashFlow } from '../../../src/shared/financial-taxonomy';
import { coverageForPeriod } from '../../../src/shared/statement-coverage';
import { countNeedsCategory } from '../../../src/shared/needs-category-rule';
import { buildNeedsReview } from '../../../src/shared/needs-review-summary';

export const CATEGORY_INSIGHT_TOP_N = 5;
import { classifyTransactions, isOutflowTx } from '../../../src/shared/financial-sections';

const dollars = (c: number) => Math.round(c) / 100;
const money = (cents: number, count?: number) => (count === undefined ? { amount: dollars(cents), cents } : { amount: dollars(cents), cents, count });

export const BUSINESS_EXPENSE_SECTIONS = ['vehicle', 'home', 'meals', 'business'] as const;
export const POSSIBLE_BUSINESS_EXPENSES_WORDING =
  'Possible business expense — requires review by your accountant. {count} transactions, {amount}.';

/**
 * Owner decision 2026-11-26 (FINANCIAL CONTRACT DECISIONS): two separate signals.
 *  - retrieval: every transaction in scope was read from the database (otherwise status 'partial'
 *    and NO totals — this block only exists when retrieval is complete);
 *  - statementCoverage: whether imported statements cover the whole requested range.
 * Unknown / partial coverage prohibits comparisons and completeness claims, but NOT accurately
 * labelled recorded totals.
 */
export type StatementCoverageState = 'complete' | 'partial' | 'unknown' | 'none';
export const TOTALS_LABEL_WORDING: Readonly<Record<StatementCoverageState, string>> = {
  complete: 'Complete for {range} (your imported statements cover this whole period).',
  partial: 'Recorded transactions for {range}. Your imported statements do not cover the whole period, so this is not a complete picture.',
  unknown: 'Recorded transactions for {range}. Statement coverage for this period is unknown, so this may not be a complete picture.',
  none: 'Recorded transactions for {range}. No imported statement covers this period.',
};

/** G9: one wording table, served with every response (screens render, never re-word). */
export const SUMMARY_WORDING = {
  labels: {
    // Owner's casing (2026-11-26 directive): Deposits, Withdrawals, Net Cash Flow, Actual Income, Actual Spending.
    deposits: 'Deposits', withdrawals: 'Withdrawals', netCashFlow: 'Net Cash Flow',
    actualIncome: 'Actual Income', actualSpending: 'Actual Spending', refunds: 'Refunds',
    // AR-1c §C7 / owner O-C7-1 (2026-11-27): included in Deposits; never in income, refunds or
    // transfers. Confirmed income only is "Actual Income".
    unconfirmedMoneyIn: 'Money in — purpose not confirmed',
    // Owner two-tier rule (2026-11-28): automatic category labels are suggestions, not facts.
    incomeSuggested: 'Income suggested by category — not confirmed',
    refundsSuggested: 'Refunds suggested by category — not confirmed',
    netExcludingTransfersAndSavings: 'Net Excluding Transfers and Savings',
  },
  insights: {
    trend_actual_spending: 'Actual spending is {direction} {percent}% compared with the previous statement period.',
    stable_actual_spending: `Actual spending has stayed within 10% across your last ${STABLE_MIN_PERIODS} statement periods.`,
    trend_category: '{category} spending is {direction} {percent}% compared with the previous statement period.',
    stable_category: `{category} spending has stayed within 10% across your last ${STABLE_MIN_PERIODS} statement periods.`,
    not_enough_history: 'Not enough statement history to compare yet ({periodsAvailable} of {periodsRequired} complete statement periods).',
    top_category: '{category} is {percent}% of actual spending ({count} transactions).',
    needs_review: '{count} transactions need your review.',
  },
} as const;

export interface SummaryV2Row extends AggregateRow { import_id?: string | null; merchant_name?: string | null; merchant?: string | null }

function labelsOf(agg: PeriodAggregate) {
  const c = agg.cents; const n = agg.counts;
  return {
    deposits: money(c.totalInflow, n.income + n.refunds + n.unconfirmedInflow + n.transferIn + n.debtRepaymentsIn),
    withdrawals: money(c.totalOutflow, n.spending + n.transferOut + n.debtPayments + n.savingsInvestment + n.otherNonSpend + n.classificationConflict),
    netCashFlow: money(c.rawNetCashMovement),
    // Owner two-tier rule (2026-11-28): Actual Income and Refunds are CONFIRMED only (customer-set or
    // customer-approved category). Amounts carried only by an automatic category label are served
    // separately as suggestions — never inside Actual Income or Refunds.
    actualIncome: money(agg.confirmed.cents.income, agg.confirmed.counts.income),
    incomeSuggested: money(c.income - agg.confirmed.cents.income, n.income - agg.confirmed.counts.income),
    actualSpending: money(c.spending, n.spending),
    refunds: money(agg.confirmed.cents.refunds, agg.confirmed.counts.refunds),
    refundsSuggested: money(c.refunds - agg.confirmed.cents.refunds, n.refunds - agg.confirmed.counts.refunds),
    unconfirmedMoneyIn: money(c.unconfirmedInflow, n.unconfirmedInflow),
  };
}

/**
 * Deposits / Withdrawals / Net for one import's STAGED rows, before commit (shared import approval
 * plan §8.8: the approval card shows the statement's totals before the customer approves).
 * Same engine and the same labels as perStatement, so the figure the card shows equals the figure
 * served after commit for the same rows. Only direction-based totals are served: categories aren't
 * confirmed before import, so Actual Income / Spending / Refunds are deliberately absent here.
 * `rows` must be read server-side from the database (never posted by the browser).
 */
export function stagedStatementTotals(rows: ReadonlyArray<AggregateRow>, fetch: AggregateFetchCompleteness) {
  // AI Arch: the caller's read completeness (e.g. pagedSelectAll) — staged rows can exceed the 1,000-row
  // cap, and a truncated read must never be shown as the statement's totals.
  const agg = buildPeriodAggregate(rows, { fetch });
  const l = labelsOf(agg);
  const ex = agg.completeness.excluded;
  const excluded = ex.missingAmount + ex.missingDate + ex.unclassifiedType;
  return {
    deposits: l.deposits, withdrawals: l.withdrawals, netCashFlow: l.netCashFlow,
    labels: { deposits: SUMMARY_WORDING.labels.deposits, withdrawals: SUMMARY_WORDING.labels.withdrawals, netCashFlow: SUMMARY_WORDING.labels.netCashFlow },
    count: agg.counts.included,
    // Every staged row must be counted; otherwise the card must not show these as the statement's totals.
    complete: fetch.complete === true && fetch.truncated !== true && excluded === 0,
    readComplete: fetch.complete === true && fetch.truncated !== true,
    excluded,
  };
}

function periodRow(label: string, start: string, end: string, agg: PeriodAggregate) {
  const l = labelsOf(agg);
  return {
    start, end, label,
    deposits: l.deposits.amount, withdrawals: l.withdrawals.amount, netCashFlow: l.netCashFlow.amount,
    actualIncome: l.actualIncome.amount, actualSpending: l.actualSpending.amount, refunds: l.refunds.amount,
    incomeSuggested: l.incomeSuggested.amount, refundsSuggested: l.refundsSuggested.amount,
    unconfirmedMoneyIn: l.unconfirmedMoneyIn.amount,
    count: agg.counts.included,
  };
}

export function buildSummaryV2(input: {
  rows: ReadonlyArray<SummaryV2Row>;
  agg: PeriodAggregate;
  scope: { startDate: string; endDate: string; importIds?: string[] | null };
  coverage: StatementCoverage;
  accountLabels: Map<string, string>;
}) {
  const { rows, agg, scope, coverage, accountLabels } = input;
  const inRange = rows.filter(r => typeof r.date === 'string' && r.date.slice(0, 10) >= scope.startDate && r.date.slice(0, 10) <= scope.endDate);
  const breakdown = buildStatementBreakdown(inRange);
  // The ONE review rule (shared with the client's needsCategory): no category / Uncategorized / Needs Review.
  const needsReviewCount = countNeedsCategory(inRange);
  // LA-4: the served review count AND amount (this block exists only after a complete read).
  const needsReview = buildNeedsReview(inRange, { complete: true });

  // Spending by category: purpose 'spending' only.
  const spendCats = agg.categories.filter(c => c.purpose === 'spending');
  const spendingByCategory = spendCats.map(c => ({
    category: c.category, amount: dollars(c.totalCents), cents: c.totalCents, count: c.count,
    share: agg.cents.spending > 0 ? Math.round((c.totalCents / agg.cents.spending) * 100) : 0,
  }));

  // Comparable periods inside the requested range (fully covered only).
  const accountScoped = Array.isArray(scope.importIds) && scope.importIds.length > 0;
  const comparable = accountScoped ? [] : comparablePeriods(coverage).filter(p => p.start >= scope.startDate && p.end <= scope.endDate);
  const figures = periodFigures(inRange, comparable);
  const periods = figures.map(f => periodRow(f.label, f.start, f.end, f.agg));
  const insights: Insight[] = [
    ...buildInsights(agg, figures, needsReviewCount),
    ...buildCategoryInsights(figures, spendCats.slice(0, CATEGORY_INSIGHT_TOP_N).map(c => c.category)),
  ];

  // Calendar months the transactions fall in (UI/UX Q4): totals with their coverage, NEVER comparable.
  const monthKeys = [...new Set(inRange.map(r => String(r.date).slice(0, 7)))].sort();
  const calendarMonths = monthKeys.map(k => {
    const start = `${k}-01`;
    const y = +k.slice(0, 4); const m = +k.slice(5, 7);
    const end = new Date(Date.UTC(m === 12 ? y + 1 : y, m === 12 ? 0 : m, 0)).toISOString().slice(0, 10);
    const a = buildPeriodAggregate(inRange, { fetch: { complete: true, truncated: false, rowsFetched: inRange.length }, period: { start, end } });
    const cov = coverageForPeriod(coverage, start, end).overall;
    const monthCov = accountScoped ? 'unknown' as const : cov === 'complete' ? 'complete' as const : cov === 'incomplete' ? 'partial' as const : cov === 'none' ? 'none' as const : 'unknown' as const;
    return { ...periodRow(k, start, end, a), coverage: monthCov, comparable: false as const };
  });
  // G1: range-scoped; G2: account-scoped requests are conservative (unknown coverage, no comparisons).
  const comparison = accountScoped
    ? { allowed: false, periodsAvailable: 0, reason: 'statement coverage is not evaluated for a selection of accounts' }
    : comparisonAllowedInRange(coverage, scope.startDate, scope.endDate);
  const rangeCov = accountScoped ? 'unknown' : coverageForPeriod(coverage, scope.startDate, scope.endDate).overall;
  const statementCoverage: StatementCoverageState = rangeCov === 'complete' ? 'complete' : rangeCov === 'incomplete' ? 'partial' : rangeCov === 'none' ? 'none' : 'unknown';
  const dataQuality = {
    retrieval: 'complete' as const,
    statementCoverage,
    allowed: { recordedTotals: true, completenessClaims: statementCoverage === 'complete', comparisons: comparison.allowed },
    totalsLabel: TOTALS_LABEL_WORDING[statementCoverage].replace('{range}', `${scope.startDate} to ${scope.endDate}`),
  };

  // Per statement (import) within the range.
  const byImport = new Map<string, SummaryV2Row[]>();
  for (const r of inRange) {
    const id = String(r.import_id ?? '');
    if (!id) continue;
    if (!byImport.has(id)) byImport.set(id, []);
    byImport.get(id)!.push(r);
  }
  const perStatement = [...byImport.entries()].map(([importId, list]) => {
    const a = buildPeriodAggregate(list, { fetch: { complete: true, truncated: false, rowsFetched: list.length } });
    const dates = list.map(r => String(r.date).slice(0, 10)).sort();
    return { importId, label: accountLabels.get(importId) ?? 'Imported statement', ...periodRow(accountLabels.get(importId) ?? 'Imported statement', dates[0], dates[dates.length - 1], a), periodStart: dates[0], periodEnd: dates[dates.length - 1] };
  }).sort((a, b) => a.periodStart.localeCompare(b.periodStart));

  // Goals / Score inputs: only from comparable periods; never "latest month income − expenses".
  const goals = {
    averageNetCashFlowPerPeriod: periods.length ? Math.round((periods.reduce((s, p) => s + p.netCashFlow * 100, 0) / periods.length)) / 100 : null,
    periodsUsed: periods.length,
    savingsContributions: dollars(agg.cents.savingsInvestment),
  };

  // Possible business expenses: shared tax sections on outflows, ENGINE cents (G8), refunds on the
  // same categories netted, per-section amounts. Needs review; never a deduction.
  const outflows = inRange.filter(r => isOutflowTx(r as never)) as never[];
  const sections = classifyTransactions(outflows);
  let pbCents = 0; let pbCount = 0; const pbCats = new Set<string>();
  const pbSections: Array<{ section: string; count: number; cents: number; amount: number }> = [];
  for (const id of BUSINESS_EXPENSE_SECTIONS) {
    const sec = sections.get(id);
    if (!sec) continue;
    let secCents = 0;
    for (const tx of sec.transactions as Array<AggregateRow & { category?: string | null }>) {
      secCents += classifyCashFlow(tx).amountCents ?? 0;
      pbCount++;
      if (tx.category) pbCats.add(tx.category);
    }
    pbCents += secCents;
    pbSections.push({ section: id, count: sec.transactions.length, cents: secCents, amount: dollars(secCents) });
  }
  const refundCents = inRange.reduce((s2, r) => {
    const c = classifyCashFlow(r);
    return c.purpose === 'refund' && r.category && pbCats.has(String(r.category)) ? s2 + (c.amountCents ?? 0) : s2;
  }, 0);
  const pbNetCents = Math.max(0, pbCents - refundCents);

  return {
    dataQuality,
    labels: labelsOf(agg),
    netExcludingTransfersAndSavings: money(agg.cents.netExcludingTransfersAndSavings),
    spendingByCategory,
    statementBreakdown: toBreakdownOutput(breakdown),
    coverage: {
      status: coverage.status,
      accounts: coverage.accounts.map(a => ({ label: a.label, statementCount: a.statementCount, periods: a.periods ?? [], gaps: a.gaps })),
      completedWithoutPeriod: coverage.completedWithoutPeriod,
      limitations: coverage.limitations,
      comparison,
    },
    periods,
    calendarMonths,
    needsReviewCount,
    needsReview,
    /**
     * Owner O-C7-1 (2026-11-27): the separate review count and amount for money in whose purpose is
     * not confirmed. Part of Deposits; never income, refunds or transfers. Served only after a
     * complete read (this summary is built from one), so Tag's queue and Prime cite the same figure.
     */
    unconfirmedMoneyIn: {
      complete: true as const,
      count: agg.counts.unconfirmedInflow,
      cents: agg.cents.unconfirmedInflow,
      amount: dollars(agg.cents.unconfirmedInflow),
      label: SUMMARY_WORDING.labels.unconfirmedMoneyIn,
    },
    perStatement,
    goals,
    possibleBusinessExpenses: {
      status: 'needs_review' as const, count: pbCount, amount: dollars(pbNetCents), cents: pbNetCents,
      refundsNettedCents: refundCents, sections: pbSections, categories: [...pbCats].sort(), wording: POSSIBLE_BUSINESS_EXPENSES_WORDING,
    },
    insights,
    // G9: labels and insight wording are served by the engine (clients render these strings).
    wording: SUMMARY_WORDING,
  };
}
