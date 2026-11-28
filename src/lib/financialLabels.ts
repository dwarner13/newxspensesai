/**
 * The shared financial label map (owner 2026-11-26; AR-1b R6). Every screen uses these words for the
 * fst2-summary-2 fields. Never "Net Flow", "Income" for deposits, or "Deductions Found".
 */
export const FINANCIAL_LABELS = {
  deposits: 'Deposits',
  withdrawals: 'Withdrawals',
  netCashFlow: 'Net Cash Flow',
  actualIncome: 'Actual Income',
  actualSpending: 'Actual Spending',
  refunds: 'Refunds',
  // Owner O-C7-1 (2026-11-27): included in Deposits; never income, refunds or transfers.
  unconfirmedMoneyIn: 'Money in — purpose not confirmed',
  // Owner two-tier rule (2026-11-28): automatic category labels are suggestions, not facts.
  incomeSuggested: 'Income suggested by category — not confirmed',
  refundsSuggested: 'Refunds suggested by category — not confirmed',
  netExcludingTransfersAndSavings: 'Net Excluding Transfers and Savings',
  // Owner wording 2026-11-27: "Possible business expense — requires review by your accountant."
  possibleBusinessExpenses: 'Possible business expense',
  possibleBusinessExpensesSub: 'Requires review by your accountant',
  needsReview: 'Need review',
} as const;

/** One-line definitions for tooltips / Show Me How. */
export const FINANCIAL_LABEL_HELP = {
  deposits: 'Every amount that came into your accounts.',
  withdrawals: 'Every amount that left your accounts.',
  netCashFlow: 'Deposits minus withdrawals.',
  actualIncome: 'Confirmed income only: pay, business and other income. Excludes transfers in, refunds, card or loan payments received, and money in whose purpose is not confirmed.',
  unconfirmedMoneyIn: 'Money that came in but whose purpose is not confirmed yet (for example an e-Transfer or an uncategorized deposit). It is part of Deposits, and is not counted as income, a refund or a transfer until you or Tag confirm it.',
  actualSpending: 'Everyday spending. Excludes transfers, cash withdrawals, debt payments (including mortgage) and savings.',
} as const;
