/**
 * One code-owned vocabulary for statement verification wording, shared by the approval card and
 * Byte's replies (Prime HQ wires byte_import_status to it).
 *
 * Sources (owner-approved): FINANCIAL_DISCREPANCY_DIAGNOSTICS_DESIGN.md §16A (corrects
 * BYTE_INDEPENDENT_RECONCILIATION_DESIGN_INPUT §10), the states of AR-1c §C6, and the shared import
 * approval plan §4 (limited verification, with UI/UX corrections). Authored by UI/UX Studio at Prime
 * HQ's request (2026-11-28).
 *
 * Rules:
 * - The input is ALWAYS the server's verification result (importReadiness.verification + state +
 *   reason), never a guess made in the browser.
 * - Page coverage, transaction-level matching and totals reconciliation are separate lines and
 *   never merged into one claim. Coverage never implies every transaction was found.
 * - Only an independent reconciliation may say the totals match the statement.
 * - The transaction-level line ("N of M transactions matched against independent statement evidence",
 *   owner 2026-11-28) is produced only from served E4 counts; it is never filled from staged totals or
 *   row counts. A failed or unavailable check is stated honestly when it affects import readiness.
 * - Currency says whether it was read from the statement or assumed (owner 2026-11-28).
 * - Hold-reason sentences are NOT here: they come from the server's code → sentence function
 *   (Attachments HQ).
 */

export type ServerVerification = 'independent' | 'same_source' | 'limited' | 'failed' | null;
export type ServerReadinessState = 'ready' | 'limited' | 'held';

/** §16A phrases, verbatim. */
export const VERIFICATION_PHRASES = {
  independent: "Totals match your statement's printed totals (checked against a separate reading)",
  sameSource: "Totals add up, but weren't checked against a separate reading",
  couldNotCheck: "Couldn't check this statement",
  needsReview: 'Needs your review',
} as const;

/** Plan §4: a statement without printed totals that has sufficient other evidence (P4). */
export const LIMITED_VERIFICATION = {
  headline: "Couldn't check this statement against printed totals",
  noPrintedTotals: "This statement doesn't print totals.",
  balancesAgree: 'The opening and closing balances add up with the transactions read.',
  action: 'Please look over the transactions before approving.',
  acknowledgement: "I've looked over these transactions",
  /**
   * Owner 2026-11-28 (via Prime HQ): limited approval when transaction evidence is unavailable needs
   * this separate, explicit confirmation (server code 'limited_verification_confirmed').
   */
  evidenceUnavailableAcknowledgement:
    "I understand Byte couldn't check each transaction against independent statement evidence, so this statement's checks are limited",
  /** The value approve-statement expects for the acknowledgement. */
  acknowledgementValue: 'looked_over_transactions',
} as const;

/** Action line on a card that can be approved with one confirmation. */
export const APPROVE_ACTION = 'Approve to add these transactions.';

/** §16A footer, verbatim; shown with every verification line. */
export const VERIFICATION_FOOTER =
  'These are automated checks of your uploaded documents. They are not an audit, review, certification or assurance opinion.';

/**
 * Words that must never appear in customer-facing verification wording (test-enforced). The footer
 * is the one exception: it names them only to deny them.
 */
export const BANNED_VERIFICATION_WORDS: readonly RegExp[] = Object.freeze([
  /\baudit(ed)?\b/i,
  /\bcertifi(ed|cation)\b/i,
  /\bassur(ance|ed)\b/i,
  /\bguarantee(d)?\b/i,
  /100\s*%\s*accurate/i,
  /verified correct/i,
  /\bverified\b/i,
]);

export function containsBannedVerificationWord(text: string): boolean {
  return BANNED_VERIFICATION_WORDS.some(re => re.test(text));
}

/**
 * The verification headline for a server result. Returns the §16A phrase for the server's
 * verification state; a limited-verification statement that is ready for approval gets the plan §4
 * headline.
 */
export function verificationHeadline(input: { state: ServerReadinessState; verification: ServerVerification }): string {
  const { state, verification } = input;
  // Prime HQ review: a statement can reconcile and still be HELD for something else (evidence not
  // verified, incomplete read, page coverage, currency). A held statement never gets a positive
  // headline; the server's hold sentence is the primary line on its card.
  if (state === 'held') return verification === 'failed' ? VERIFICATION_PHRASES.needsReview : VERIFICATION_PHRASES.couldNotCheck;
  if (state === 'limited') return LIMITED_VERIFICATION.headline;
  if (verification === 'independent') return VERIFICATION_PHRASES.independent;
  if (verification === 'same_source') return VERIFICATION_PHRASES.sameSource;
  if (verification === 'failed') return VERIFICATION_PHRASES.needsReview;
  return VERIFICATION_PHRASES.couldNotCheck;
}

/** "All 6 pages read", only when the server reports every page read; otherwise no line. */
export function pagesReadLine(pages: { read: number | null; total: number | null } | null | undefined): string | null {
  if (!pages || pages.read == null || pages.total == null || pages.total <= 0) return null;
  if (pages.read !== pages.total) return null;
  return pages.total === 1 ? 'The 1 page was read' : `All ${pages.total} pages read`;
}

/**
 * "84 of 84 transactions matched against independent statement evidence" (owner 2026-11-28 wording
 * for E4). Only from served E4 counts. Returns null when they are not served, so nothing renders.
 */
export function secondReadingLine(secondReading: { matched: number; total: number } | null | undefined): string | null {
  if (!secondReading) return null;
  const { matched, total } = secondReading;
  if (!Number.isInteger(matched) || !Number.isInteger(total) || total <= 0 || matched < 0 || matched > total) return null;
  return `${matched} of ${total} transaction${total === 1 ? '' : 's'} matched against independent statement evidence`;
}

/** The served E4 result (importReadiness.evidence.transactionMatch). */
export type TransactionMatchResult = { rows: number; matched: number; current: 'pass' | 'fail' | 'unavailable' };

/**
 * The transaction-check line for any served E4 result, including a failed or unavailable check
 * (owner 2026-11-28: explained honestly, never hidden when it affects import readiness).
 */
export const TRANSACTION_CHECK = {
  unavailable: "Byte couldn't check the transactions against independent statement evidence",
  failed: 'Byte found a problem matching the transactions against independent statement evidence',
} as const;

/**
 * Prime HQ review: 'fail' ALWAYS renders a failure line (never the pass line, never null); an unknown
 * `current` is treated as unavailable (never a pass); only a pass with every row matched reads as one.
 */
export function transactionCheckLine(m: TransactionMatchResult | null | undefined): string | null {
  if (!m) return null;
  const validCounts = Number.isInteger(m.rows) && m.rows > 0 && Number.isInteger(m.matched) && m.matched >= 0 && m.matched <= m.rows;
  if (m.current === 'pass') {
    if (!validCounts) return TRANSACTION_CHECK.unavailable;
    const line = secondReadingLine({ matched: m.matched, total: m.rows }) as string;
    return m.matched === m.rows ? line : `${line}; ${m.rows - m.matched} didn't match`;
  }
  if (m.current === 'fail') {
    if (!validCounts || m.matched === m.rows) return TRANSACTION_CHECK.failed;
    return `${secondReadingLine({ matched: m.matched, total: m.rows })}; ${m.rows - m.matched} didn't match`;
  }
  return TRANSACTION_CHECK.unavailable;
}

const CURRENCY_NAMES: Readonly<Record<string, string>> = { CAD: 'Canadian dollars', USD: 'US dollars' };

/** Currency, distinguishing what was read from the statement from what was assumed. */
export function currencyLine(c: { code: string | null; basis: string | null } | null | undefined): string | null {
  if (!c) return null;
  const name = (code: string) => (CURRENCY_NAMES[code] ? `${CURRENCY_NAMES[code]} (${code})` : code);
  if (c.basis === 'printed' && c.code) return `Currency: ${name(c.code)}, read from the statement`;
  if (c.basis === 'assumed_default') return `Currency: assumed to be ${name(c.code || 'CAD')}; it isn't printed on the statement`;
  if (c.basis === 'conflicting') return 'Currency: the statement shows more than one currency';
  return null;
}

/** The period line from the server's periodCheck; an estimated window is never an exact check. */
export function periodLine(periodCheck: string | null | undefined): string | null {
  if (periodCheck === 'passed (printed period)') return 'Transactions fall within the printed statement period';
  if (periodCheck === 'passed (estimated window, not exact)') return "Transactions fall within the statement's estimated dates (not an exact period check)";
  return null;
}

/**
 * Checkbox wording for the server's required confirmations (import-readiness requiredConfirmations),
 * keyed by the server's exact codes. The single source (Prime HQ, 2026-11-28). Every label below is
 * owner-approved (direct to UI/UX, 2026-11-28: "Use the proposed plain-language checkbox wording").
 * A code not listed here can't be confirmed, so the card offers no Approve.
 * Customer-corrected limited approval (E5 corrections_confirmed) remains disabled (owner 2026-11-28):
 * it has no label here, so the card can never offer Approve for it.
 */
export const CONFIRMATION_LABELS: Readonly<Record<string, string>> = {
  transactions_reviewed: LIMITED_VERIFICATION.acknowledgement,
  limited_verification_confirmed: LIMITED_VERIFICATION.evidenceUnavailableAcknowledgement,
  currency_confirmed: 'These amounts are in Canadian dollars (CAD)',
  // Spreadsheets (section 9, Attachments HQ 9c9c18d0).
  mapping_confirmed: "I've checked the columns Byte matched in this file",
  direction_confirmed: "I've checked which amounts are money in and which are money out",
  excluded_rows_confirmed: "I've checked the rows Byte left out as totals or summaries",
};

/**
 * Confirmations about something the customer must be SHOWN first (the matched columns, the money in / out
 * convention, the rows left out). Until the card renders that served detail, these codes can't be
 * confirmed, so the card offers no Approve (fails closed): a customer never ticks what they can't see.
 */
export const CONFIRMATIONS_NEEDING_DETAIL: readonly string[] = Object.freeze([
  'mapping_confirmed', 'direction_confirmed', 'excluded_rows_confirmed',
]);

const COLUMN_ROLE_NAMES: Readonly<Record<string, string>> = {
  date: 'Date', description: 'Description', amount: 'Amount', debit: 'Money out', credit: 'Money in',
  type: 'Type', balance: 'Balance', currency: 'Currency', category: 'Category', subcategory: 'Subcategory',
};

type SpreadsheetDetailInput = {
  mapping: { method: string; columns: Array<{ role: string; header: string }> } | null;
  direction: { method: string; convention?: string };
  excludedTotals: Array<{ sheet: string; row: number; date: string | null; amount: number | null; description: string }>;
  examples?: Array<{ date: string | null; description: string; amount: number | null; direction: 'in' | 'out' }>;
  counts?: unknown;
};

/**
 * What a spreadsheet confirmation is about, from served detail only. Returns the lines shown beside its
 * checkbox, or null when the detail isn't served or can't be worded, so the confirmation stays
 * unconfirmable (a customer never ticks what they can't see).
 */
export function spreadsheetConfirmationDetail(
  code: string,
  sheet: SpreadsheetDetailInput | null | undefined,
  money: (amount: number) => string,
): string[] | null {
  if (!sheet) return null;
  if (code === 'mapping_confirmed') {
    const cols = sheet.mapping?.columns ?? [];
    if (cols.length === 0 || cols.some(c => !COLUMN_ROLE_NAMES[c.role] || !c.header)) return null;
    return ['Columns: ' + cols.map(c => `${COLUMN_ROLE_NAMES[c.role]} \u2190 \u201c${c.header}\u201d`).join(', ')];
  }
  if (code === 'direction_confirmed') {
    const c = sheet.direction?.convention;
    if (c !== 'all_out' && c !== 'all_in') return null;
    // Prime HQ (agreed Q2 rule): the convention is shown WITH the customer's own rows; without served
    // example rows it can't be checked, so it stays unconfirmable.
    // Prime HQ: at least min(3, rows parsed) examples; missing counts -> unconfirmable.
    const rowsParsed = (sheet.counts as { rowsParsed?: unknown } | null | undefined)?.rowsParsed;
    if (typeof rowsParsed !== 'number' || !Number.isInteger(rowsParsed) || rowsParsed <= 0) return null;
    const examples = (sheet.examples ?? []).filter(e => typeof e.amount === 'number' && (e.direction === 'in' || e.direction === 'out')).slice(0, 3);
    if (examples.length < Math.min(3, rowsParsed)) return null;
    return [
      c === 'all_out' ? 'Byte treated every amount as money out, for example:' : 'Byte treated every amount as money in, for example:',
      ...examples.map(e => [e.date, e.description || null, `${money(Math.abs(e.amount as number))} ${e.direction}`].filter(Boolean).join(' \u00b7 ')),
    ];
  }
  if (code === 'excluded_rows_confirmed') {
    const rows = sheet.excludedTotals ?? [];
    if (rows.length === 0) return null;
    const multiSheet = new Set(rows.map(r => r.sheet)).size > 1;
    return [
      `Byte left out ${rows.length} row${rows.length === 1 ? '' : 's'} that look${rows.length === 1 ? 's' : ''} like totals:`,
      ...rows.slice(0, 10).map(r => [
        `${multiSheet && r.sheet ? `${r.sheet}, ` : ''}row ${r.row}`, r.date, r.description || null,
        typeof r.amount === 'number' ? money(r.amount) : null,
      ].filter(Boolean).join(' \u00b7 ')),
      ...(rows.length > 10 ? [`and ${rows.length - 10} more`] : []),
    ];
  }
  return null;
}

/**
 * E5 correction panel, Option 1 (owner-approved 2026-11-28, direct): the panel, individual choices and
 * this wording. Customer-made changes are held until a second reading agrees; the hold sentence itself
 * is served (rows_corrected_from_text). No Accept-all.
 */
export const CORRECTION_TEXT = {
  heading: (n: number) => `Byte noticed ${n} difference${n === 1 ? '' : 's'} with the statement text`,
  note: 'Choose which to keep. Byte needs to confirm the changes you make with another reading before this statement can be added.',
  amountTitle: (statement: string) => `The statement shows ${statement} here`,
  amountByte: (byte: string) => `Byte read ${byte}`,
  missingTitle: "The statement shows a transaction Byte didn't read",
  acceptAmount: "Use the statement's value",
  keepAmount: "Keep Byte's reading",
  acceptMissing: 'Add this transaction',
  keepMissing: 'Leave it out',
  accepted: 'You changed this from the statement text',
  kept: "You kept Byte's reading",
  /** Error text for a choice that couldn't be saved (no state change). */
  notSaved: "Couldn't save your choice right now. Try again.",
} as const;

/**
 * Re-read recovery (owner GO 2026-11-28 via Prime HQ; this wording awaits the owner's DIRECT
 * confirmation): the warning before the tap, and the served remaining count.
 */
export const REREAD_TEXT = {
  discardsCorrections: 'Reading this statement again replaces the changes you accepted. Byte will check the new reading against the statement text.',
  remaining: (n: number) => `${n} of 3 re-reads left today`,
} as const;

/**
 * What the statement's dates are (owner GO via Prime HQ, 2026-11-28; wording awaits the owner's direct
 * confirmation). Only the server's dateBasis decides; posting dates are never called transaction
 * dates, and an unknown basis makes no claim.
 */
export function dateBasisLine(basis: string | null | undefined): string | null {
  return basis === 'posted' ? 'Dates shown are posting dates from the statement' : null;
}

/**
 * The label for a statement's date column (Attachments HQ: evidence.dateBasis, statement-wide).
 * 'posted' -> "Posting date" (never "Transaction date"); 'transaction' -> "Transaction date";
 * 'unknown' or anything else -> "Date" (no claim either way).
 */
export function dateLabel(basis: string | null | undefined): 'Posting date' | 'Transaction date' | 'Date' {
  if (basis === 'posted') return 'Posting date';
  if (basis === 'transaction') return 'Transaction date';
  return 'Date';
}
