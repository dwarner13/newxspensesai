/**
 * Account-specific reconciliation (SERVER-ONLY, pure). Owner "BYTE LIVE BENCHMARK ACCEPTANCE"
 * (2026-11-28), Batch 2: "Account-specific financial reconciliation. Correct line-of-credit payments and
 * advances. Verify credit card purchases, payments, refunds and interest." No bank-specific parsers:
 * only generic statement wording and arithmetic.
 *
 * Row convention (unchanged): money OUT of the customer (withdrawals, purchases, advances, interest,
 * fees) is negative; money IN (deposits, payments to a card or credit line, refunds) is positive.
 *
 * 1. Account class from generic wording on the statement: 'owed' (credit card, line of credit: the
 *    balance is what the customer owes) or 'deposit'.
 * 2. Orientation of Claude's two totals. The live benchmark showed Claude using opposite meanings:
 *      - card: totalDeducted = purchases (money out);
 *      - line of credit: totalDeducted = payments (they reduce the balance owed).
 *    Field names are therefore not trusted for owed accounts. The statement's own printed arithmetic
 *    decides: previous balance + money out − money in = new balance. If the printed figures satisfy
 *    it with the fields as named, they are 'as_named'; if only with the two swapped, they are
 *    'swapped'; otherwise 'unknown' (treated as named, as before). A deposit account is never
 *    swapped: there, a mismatch is a mismatch and holds.
 * 3. Balance identity (statements that print opening and closing balances): it is used only with
 *    balances ANCHORED to a balance label on the same line or the line before (e.g. "Closing
 *    balance", "New balance", "Balance forward"). A running-balance figure in a transaction row has no
 *    such label, so a closing balance the model calculated after a dropped last row is never evidence
 *    (Prime HQ P5 precondition).
 *      deposit: closing = opening − out + in;   owed: closing = opening + out − in.
 * 4. Decision (gate). Owner 2026-11-28: "Opening and closing balances alone must not establish
 *    complete transaction extraction." Only printed TOTALS (oriented as above) can reconcile. The
 *    balance identity is a supporting check that can only HOLD or stay LIMITED:
 *      - totals match the rows → reconciled (method 'totals');
 *      - totals don't match and the printed figures balance on their own → the rows are wrong → failed;
 *      - totals don't match and the printed figures don't balance (e.g. a card's separate interest or
 *        fees line that Claude left out of its totals) → the anchored balance identity is checked:
 *        disagree → failed; agree → LIMITED with balancesAgree (step 4's reader of the interest and
 *        fee lines is what can verify it);
 *      - no printed totals: anchored balances disagree → failed; agree → LIMITED (balancesAgree);
 *        none → limited.
 */

export type AccountClass = 'deposit' | 'owed';
export type Orientation = 'as_named' | 'swapped' | 'unknown';
export type ReconciliationBasis = {
  accountClass: AccountClass;
  totalsOrientation: Orientation;
  /** Printed four-figure consistency: opening ± totals = closing (in the chosen orientation). */
  printedFiguresBalance: boolean | null;
  anchoredOpening: number | null;
  anchoredClosing: number | null;
};

const TOL = 0.05;
const near = (a: number, b: number) => Math.abs(a - b) <= TOL;
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// Prime HQ P5 follow-up (2026-11-28): only STRONG cues make an account 'owed'. "New balance" is printed by
// some deposit statements too. A deposit account wrongly treated as owed would be oriented 'swapped' by its
// own (deposit) arithmetic, and rows with EVERY direction inverted would then reconcile. A weak cue never
// decides on its own: it counts only alongside a strong cue (which already decides), so it is not listed.
const OWED_CUES = /\b(credit limit|minimum payment|balance owing|amount owing|payment due date|available credit|line of credit|previous balance owing|closing balance owing)\b/i;

export function detectAccountClass(statementText: string | null | undefined, accountName?: unknown): AccountClass {
  const text = String(statementText || '');
  const name = typeof accountName === 'string' ? accountName : '';
  return OWED_CUES.test(text) || /\b(line of credit|credit card|mastercard|visa|amex|american express)\b/i.test(name) ? 'owed' : 'deposit';
}

const OPENING_LABEL = /\b(opening|previous|beginning|starting)\b[^\n]*\bbalance\b|\bbalance (forward|brought forward|b\/f)\b|\bbrought forward\b/i;
const CLOSING_LABEL = /\b(closing|ending|new)\b[^\n]*\bbalance\b|\bbalance (at end|end of period)\b|\bclosing balance owing\b/i;

/** Absolute cents of every money figure on one line (same formats as totalsEvidence, incl. OCR ';'). */
function lineCents(line: string): number[] {
  const out: number[] = [];
  for (const m of line.matchAll(/(?<![\d.,;])\d{1,3}(?:[,;]\d{3})+\.\d{2}(?!\d)|(?<![\d.,;])\d+\.\d{2}(?!\d)/g)) {
    out.push(Math.round(Number(m[0].replace(/[,;]/g, '')) * 100));
  }
  return out;
}

/** The figure appears on a line carrying the label, or on the line right after a label-only line. */
export function anchoredTo(statementText: string, value: unknown, label: RegExp): boolean {
  const v = num(value);
  if (v === null) return false;
  const cents = Math.round(Math.abs(v) * 100);
  const lines = String(statementText || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = 0; i < lines.length; i++) {
    if (!lineCents(lines[i]).includes(cents)) continue;
    if (label.test(lines[i])) return true;
    const prev = i > 0 ? lines[i - 1] : '';
    if (prev && label.test(prev) && lineCents(prev).length === 0) return true;
  }
  return false;
}

/**
 * Builds the basis from Claude's four figures, which of them are printed (totalsEvidence), and the
 * statement's own text.
 */
export function buildReconciliationBasis(
  summary: Record<string, unknown> | null | undefined,
  printed: Partial<Record<'totalDeducted' | 'totalAdded' | 'openingBalance' | 'closingBalance', number>>,
  statementText: string | null | undefined,
  accountName?: unknown,
): ReconciliationBasis {
  const text = String(statementText || '');
  const accountClass = detectAccountClass(text, accountName);
  const o = num(printed.openingBalance);
  const c = num(printed.closingBalance);
  const d = num(printed.totalDeducted);
  const a = num(printed.totalAdded);
  let totalsOrientation: Orientation = 'unknown';
  let printedFiguresBalance: boolean | null = null;
  if (o !== null && c !== null && d !== null && a !== null) {
    // Signed balances as printed (an owed balance is printed positive).
    const asNamed = accountClass === 'owed' ? near(o + d - a, c) : near(o - d + a, c);
    const swapped = accountClass === 'owed' ? near(o + a - d, c) : false; // never swap a deposit account
    totalsOrientation = asNamed ? 'as_named' : swapped ? 'swapped' : 'unknown';
    printedFiguresBalance = asNamed || swapped;
  }
  void summary;
  return {
    accountClass,
    totalsOrientation,
    printedFiguresBalance,
    anchoredOpening: o !== null && anchoredTo(text, o, OPENING_LABEL) ? o : null,
    anchoredClosing: c !== null && anchoredTo(text, c, CLOSING_LABEL) ? c : null,
  };
}

export type ReconciliationDecision = {
  state: 'reconciled' | 'failed' | 'limited';
  method: 'totals' | 'balance_identity' | null;
  reason: 'reconciled' | 'reconciliation_failed' | 'no_statement_totals';
  expected?: { out: number; in: number } | { closing: number };
  /** Set when the anchored balance identity was checked; true never makes a statement reconciled. */
  balancesAgree?: boolean;
};

/**
 * @param totals the printed totals (null when not printed)
 * @param rowOut sum of |negative rows|; rowIn sum of positive rows
 */
export function decideReconciliation(
  totals: { totalDeducted: number | null; totalAdded: number | null },
  basis: ReconciliationBasis | null | undefined,
  rowOut: number,
  rowIn: number,
): ReconciliationDecision {
  const d = num(totals.totalDeducted);
  const a = num(totals.totalAdded);
  let totalsFailed = false;
  if (d !== null && a !== null) {
    const swapped = basis?.accountClass === 'owed' && basis.totalsOrientation === 'swapped';
    const expOut = Math.abs(swapped ? a : d);
    const expIn = Math.abs(swapped ? d : a);
    if (near(rowOut, expOut) && near(rowIn, expIn)) return { state: 'reconciled', method: 'totals', reason: 'reconciled', expected: { out: expOut, in: expIn } };
    totalsFailed = true;
    // The printed figures balance on their own, so the rows are what's wrong: hold.
    if (!basis || basis.printedFiguresBalance !== false) {
      return { state: 'failed', method: 'totals', reason: 'reconciliation_failed', expected: { out: expOut, in: expIn } };
    }
  }
  if (basis && basis.anchoredOpening !== null && basis.anchoredClosing !== null) {
    const o = basis.anchoredOpening;
    const expectedClosing = basis.accountClass === 'owed' ? o + rowOut - rowIn : o - rowOut + rowIn;
    const ok = near(expectedClosing, basis.anchoredClosing);
    // Agreeing balances never establish completeness (owner): limited, not reconciled.
    return ok
      ? { state: 'limited', method: 'balance_identity', reason: 'no_statement_totals', expected: { closing: basis.anchoredClosing }, balancesAgree: true }
      : { state: 'failed', method: 'balance_identity', reason: 'reconciliation_failed', expected: { closing: basis.anchoredClosing }, balancesAgree: false };
  }
  if (totalsFailed) return { state: 'failed', method: 'totals', reason: 'reconciliation_failed' };
  return { state: 'limited', method: null, reason: 'no_statement_totals' };
}
