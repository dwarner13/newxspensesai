/**
 * Owner AR-1c engine review, two tiers (Prime HQ cd54ebd5; rendering approved by the owner directly
 * to UI/UX on 2026-11-27): Actual Income counts only categories the customer set or approved. Income
 * that is only suggested by a category is served separately as labels.incomeSuggested and shown
 * beside Actual Income so income does not seem to disappear. It is never added into Actual Income.
 *
 * Renders the served amount with the served wording, only when served and above zero.
 */
import { FINANCIAL_LABELS } from '@/lib/financialLabels';
import { formatMoney } from './FinancialState';
import type { FinancialSummary } from '@/lib/financialSummary';

/** The served suggested-income amount, or null when not served or zero. Never computed here. */
export function suggestedIncomeAmount(summary: Pick<FinancialSummary, 'labels'> | null | undefined): number | null {
  const m = summary?.labels?.incomeSuggested;
  return m && typeof m.amount === 'number' && m.amount > 0 ? m.amount : null;
}

/** One line of text, e.g. "Income suggested by category — not confirmed $1,240.00". */
export function suggestedIncomeText(summary: Pick<FinancialSummary, 'labels'> | null | undefined, currency?: string): string | null {
  const amount = suggestedIncomeAmount(summary);
  return amount === null ? null : `${FINANCIAL_LABELS.incomeSuggested} ${formatMoney(amount, currency)}`;
}

export function SuggestedIncomeLine({
  summary, currency, color = '#94a3b8', fontSize = 12, style,
}: {
  summary: Pick<FinancialSummary, 'labels'> | null | undefined;
  currency?: string;
  color?: string;
  fontSize?: number;
  style?: React.CSSProperties;
}) {
  const text = suggestedIncomeText(summary, currency);
  if (!text) return null;
  return <div style={{ fontSize, color, lineHeight: 1.4, marginTop: 4, ...style }}>{text}</div>;
}
