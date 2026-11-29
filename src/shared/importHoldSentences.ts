/**
 * The customer's sentence and the one action for every import hold / approval code (shared by the approval
 * card, Byte and commit-import, so the wording and the action are decided in ONE place, not by the card).
 * Plan section 8.16. Never blames the customer; names the outcome; real options only.
 *
 * Actions:
 *   reread        "Re-read statement": only for unsigned evidence with the original still within retention
 *                 (the server re-checks everything; reread-statement may still answer upload_again)
 *   upload_again  "Upload this statement again"
 *   retry         "Try again" (a temporary server condition)
 *   review_again  "Review again" (the statement changed since the customer reviewed it)
 *   none          no customer action
 */
export type HoldAction = 'reread' | 'upload_again' | 'retry' | 'review_again' | 'none';
export type HoldSentence = { code: string; sentence: string; action: HoldAction; actionLabel: string | null };

/** The action labels (exported so the card never duplicates them; e.g. after reread-statement answers upload_again). */
export const HOLD_ACTION_LABELS: Readonly<Record<HoldAction, string | null>> = {
  reread: 'Re-read statement',
  upload_again: 'Upload this statement again',
  retry: 'Try again',
  review_again: 'Review again',
  none: null,
};

const HELD = "so it's on hold and hasn't been added to your account.";

/** Page coverage sentence (also used by commit-import's pages_not_read hold). */
export function pagesNotReadSentence(details: { pagesRead?: unknown; pagesTotal?: unknown; reason?: unknown } | null | undefined): string {
  const pagesRead = Number(details?.pagesRead) || 0;
  const pagesTotal = Number(details?.pagesTotal) || 0;
  const reason = String(details?.reason || 'incomplete');
  if (!pagesTotal) return `Not every page of this statement could be read, so it wasn't imported. You can upload the full statement again to try reading every page.`;
  if (reason === 'pages_failed' || pagesRead >= pagesTotal) {
    return `Only ${pagesRead} of ${pagesTotal} pages of this statement could be read, so it wasn't imported. You can upload a clearer copy of the full statement to try reading every page.`;
  }
  if (pagesTotal === pagesRead + 1) {
    return `Page ${pagesTotal} of this statement wasn't read, so it wasn't imported. You can upload the full statement again to try reading every page.`;
  }
  return `Pages ${pagesRead + 1}–${pagesTotal} of this statement weren't read, so it wasn't imported. You can upload the full statement again to try reading every page.`;
}

export const NO_STATEMENT_TOTALS_SENTENCE =
  "We couldn't check this statement against printed totals because none were found on it, so it wasn't imported.";
export const ROWS_OUTSIDE_PERIOD_SENTENCE =
  `Some transactions read from this statement are dated outside its statement period, ${HELD}`;

function make(code: string, sentence: string, action: HoldAction): HoldSentence {
  return { code, sentence, action, actionLabel: HOLD_ACTION_LABELS[action] };
}

/**
 * @param code     the hold / refusal code (evidence.held.code, commit-import's error, or approve-statement's)
 * @param details  the code's details as the server sent them (coverage for pages_not_read; currency message)
 * @param ctx.originalWithinRetention  whether the stored original can still be re-read (server-provided)
 */
export function holdSentence(
  code: string,
  details?: Record<string, unknown> | null,
  ctx: { originalWithinRetention?: boolean; rereadAction?: 'reread' | 'retry' | 'upload_again' | 'none' } = {},
): HoldSentence {
  const d = details ?? {};
  // Plan 10.9: for the holds a re-read can resolve, the action is the server's rereadOffer (the SAME decision
  // reread-statement accepts), never a guess. 'retry' = the daily re-read limit is reached.
  const recovery = (code: string, sentence: string, fallback: HoldAction): HoldSentence => {
    const a = ctx.rereadAction;
    if (a === 'reread' || a === 'upload_again') return make(code, sentence, a);
    if (a === 'retry') return make(code, `${sentence} You can re-read this statement again tomorrow.`, 'retry');
    return make(code, sentence, fallback);
  };
  switch (code) {
    case 'pages_not_read':
      return make(code, pagesNotReadSentence(d), 'upload_again');
    case 'currency_not_supported':
    case 'currency_unclear':
      return make(code, typeof d.message === 'string' && d.message
        ? d.message
        : "This statement's currency couldn't be confirmed as Canadian dollars, so it wasn't imported. Only statements in Canadian dollars can be imported right now.", 'none');
    case 'reconciliation_failed':
      return make(code, `The transactions read from this statement don't add up to its printed totals, ${HELD}`, 'upload_again');
    case 'no_statement_totals':
      return make(code, NO_STATEMENT_TOTALS_SENTENCE, 'none');
    case 'rows_outside_period':
      return make(code, ROWS_OUTSIDE_PERIOD_SENTENCE, 'upload_again');
    case 'page_coverage_unavailable':
      return make(code, `Byte couldn't confirm that every page of this statement was read, ${HELD}`, 'upload_again');
    case 'evidence_unverified':
    case 'coverage_unsigned':
      return recovery(code, `Byte couldn't confirm this statement's checks, ${HELD}`, ctx.originalWithinRetention ? 'reread' : 'upload_again');
    case 'read_incomplete':
      return make(code, `Byte couldn't load all of this statement's transactions just now, ${HELD} Please try again in a moment.`, 'retry');
    case 'coverage_check_unavailable':
    case 'approval_check_unavailable':
      return make(code, "Byte couldn't check this statement just now, so nothing was added to your account. Please try again in a moment.", 'retry');
    case 'approval_stale':
      return make(code, 'This statement changed since you reviewed it, so nothing was added to your account. Please review it again.', 'review_again');
    case 'not_approvable':
      return make(code, `This statement can't be approved because it's on hold, so nothing was added to your account.`, 'none');
    case 'customer_attested_balances':
      return make(code, `Balances entered by hand can't confirm a statement on their own, ${HELD}`, 'none');
    case 'same_source_test_only':
      return make(code, "Byte checked this statement's totals against the transactions it read, but not against a separate reading yet, so it can't be added right now. It stays here, and nothing is added.", 'none');
    case 'limited_evidence_insufficient':
      return make(code, `This statement doesn't print totals, and Byte doesn't yet have enough other evidence to check it, ${HELD}`, 'none');
    case 'rows_not_found_in_statement_text':
      return recovery(code, `Some transactions Byte read couldn't be matched against independent statement evidence, ${HELD}`, 'upload_again');
    case 'transaction_check_unavailable':
      // Limited (owner): totals matched an independent reading; the individual transactions couldn't be checked.
      return make(code, "The totals match your statement's printed totals, but Byte couldn't check the individual transactions against independent statement evidence. Please look over the transactions before adding them; this is limited verification.", 'none');
    case 'transaction_check_not_recorded':
      return make(code, `Byte couldn't finish checking the transactions against independent statement evidence, ${HELD}`, 'upload_again');
    case 'rows_corrected_from_text': {
      const k = Number((d as { corrected?: unknown }).corrected) || 0;
      return recovery(code, `You changed ${k === 1 ? '1 transaction' : `${k} transactions`} from the statement text. Byte needs to confirm ${k === 1 ? 'it' : 'them'} with another reading before ${k === 1 ? "it's" : "they're"} added.`, 'upload_again');
    }
    case 'transactions_resolved_by_customer':
      return make(code, `Some transactions were corrected by you from the statement text, so this statement's checks are limited. Please look over the transactions before adding them.`, 'none');
    // Spreadsheets (section 9 / joint review 9.9): never "verified"; the customer confirms.
    case 'customer_confirmation_required':
      return make(code, "Byte couldn't check this file against a statement, so please look over the transactions before adding them.", 'none');
    case 'sheet_unparsed':
      return make(code, `Byte couldn't tell which columns hold the dates, descriptions and amounts on every sheet of this file, ${HELD}`, 'upload_again');
    case 'rows_unparsed':
      return make(code, `Some rows of this file couldn't be read, ${HELD}`, 'upload_again');
    case 'invalid_rows':
      return make(code, `Some rows of this file have a date, amount or description Byte couldn't use, ${HELD}`, 'upload_again');
    case 'direction_unconfirmed':
      return make(code, `This file doesn't show which amounts are money in and which are money out, ${HELD}`, 'upload_again');
    case 'file_totals_mismatch':
      return make(code, `The total in this file doesn't match its rows, ${HELD}`, 'upload_again');
    case 'currency_mixed':
      return make(code, "This file has amounts in more than one currency, so it wasn't imported. Only Canadian-dollar amounts can be imported right now.", 'none');
    case 'no_staged_rows':
      return make(code, `No transactions were read from this statement, ${HELD}`, 'upload_again');
    default:
      return make(code, `Byte couldn't confirm this statement, ${HELD}`, 'none');
  }
}

/** Every code the card can receive (for tests and the card's exhaustiveness check). */
export const HOLD_CODES = [
  'pages_not_read', 'currency_not_supported', 'currency_unclear', 'reconciliation_failed', 'no_statement_totals',
  'rows_outside_period', 'page_coverage_unavailable', 'evidence_unverified', 'read_incomplete', 'coverage_unsigned',
  'coverage_check_unavailable', 'approval_check_unavailable', 'approval_stale', 'not_approvable',
  'customer_attested_balances', 'no_staged_rows', 'same_source_test_only', 'limited_evidence_insufficient', 'rows_not_found_in_statement_text', 'transaction_check_unavailable', 'transaction_check_not_recorded', 'rows_corrected_from_text', 'transactions_resolved_by_customer',
  'customer_confirmation_required', 'sheet_unparsed', 'rows_unparsed', 'invalid_rows', 'direction_unconfirmed', 'file_totals_mismatch', 'currency_mixed',
] as const;

// Confirmation checkbox labels are customer verification wording: they live in UI/UX Studio's
// src/shared/verificationWording.ts (one source; Prime HQ), not here.
