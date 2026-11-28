/**
 * Printed versus calculated totals (SERVER-ONLY, pure).
 *
 * Owner "BYTE LIVE BENCHMARK ACCEPTANCE" (2026-11-28), Batch 1: "Explicit printed versus calculated totals
 * provenance … Prevent circular financial verification."
 *
 * The live benchmark showed Claude CALCULATING opening, closing and total figures for a statement that
 * prints none, and returning them in the same fields as printed totals. Comparing the rows with totals
 * computed from those same rows proves nothing (circular).
 *
 * Rule: a total counts as PRINTED only when its amount appears as a money figure in the statement's
 * OWN text (the embedded PDF text, or the Google OCR text for scans). That text is read by a different
 * channel from Claude's reply, so the check does not depend on the model. Each field is classified
 * separately:
 *   'printed'          the figure appears in the statement text;
 *   'not_in_text'      a number the model gave that the statement text does not contain (calculated
 *                      or misread). It is never used as evidence;
 *   'absent'           the model gave no number;
 *   'no_text'          no statement text was available, so nothing can be shown to be printed. Fails
 *                      closed: treated as not printed.
 * Row-explained occurrences (Prime HQ P5 finding, 2026-11-28). A CALCULATED total equals the row sum by
 * construction. When a direction has exactly one extracted row, that sum IS the row's amount, which
 * appears in the text, so it would look printed, and the comparison would be circular (for example: no
 * totals printed, 2 deposits, Vision reads 1 and "calculates" totalAdded = that deposit). So a figure
 * counts as printed only when it occurs in the text MORE times than the extracted rows with that same
 * amount explain (any direction; counting every row is the stricter choice). A genuinely printed total
 * line always adds an occurrence of its own, so it still counts.
 * Residual, fail-safe direction only: a figure that appears again elsewhere (for example the same amount
 * on two lines) can still look printed; the rows must then still add up to it.
 * Balances (opening / closing) are classified the same way but are NOT used as evidence by the commit
 * gate: a closing balance calculated after a dropped final row equals a running-balance figure that is
 * printed. They must not become evidence until that is handled (Batch 2).
 */

export type TotalsField = 'totalDeducted' | 'totalAdded' | 'openingBalance' | 'closingBalance';
export const TOTALS_FIELDS: readonly TotalsField[] = ['totalDeducted', 'totalAdded', 'openingBalance', 'closingBalance'];
export type FieldProvenance = 'printed' | 'not_in_text' | 'absent' | 'no_text';

/**
 * Every money figure in the text, as absolute cents. Accepts 1,234.56 / 1234.56 / $1,234.56 /
 * -1,234.56 / (1,234.56) / 1 234,56 / 1.234,56 (two decimals required, so dates and ids are not
 * money).
 */
export function moneyCentsInText(text: string): Set<number> {
  return new Set(moneyCentsCounts(text).keys());
}

/** Every money figure in the text → how many times it occurs (absolute cents). */
export function moneyCentsCounts(text: string): Map<number, number> {
  const out = new Map<number, number>();
  const add = (cents: number) => out.set(cents, (out.get(cents) ?? 0) + 1);
  const s = String(text || '');
  // English: thousands with comma or nothing, '.' decimals. OCR of a scan can read the thousands comma
  // as ';' (seen in the live benchmark: "1,070.12" read as "1;070.12"), so ';' is accepted there. That
  // can only make a figure count as printed; the rows must still add up to it.
  for (const m of s.matchAll(/(?<![\d.,;])\d{1,3}(?:[,;]\d{3})+\.\d{2}(?!\d)|(?<![\d.,;])\d+\.\d{2}(?!\d)/g)) {
    add(Math.round(Number(m[0].replace(/[,;]/g, '')) * 100));
  }
  // French Canadian: space / no-break space (\s covers both Unicode spaces) / '.' thousands, ',' decimals.
  for (const m of s.matchAll(/(?<![\d.,])\d{1,3}(?:[\s.]\d{3})+,\d{2}(?!\d)|(?<![\d.,])\d+,\d{2}(?!\d)/g)) {
    add(Math.round(Number(m[0].replace(/[\s.]/g, '').replace(',', '.')) * 100));
  }
  return out;
}

export type TotalsProvenance = {
  fields: Record<TotalsField, FieldProvenance>;
  printed: Partial<Record<TotalsField, number>>;
  calculatedOrUnconfirmed: Partial<Record<TotalsField, number>>;
  textAvailable: boolean;
};

/**
 * @param rowAmounts the extracted rows' amounts (signed or not). Required: without them a calculated
 *   single-row total cannot be told apart from a printed one.
 */
export function classifyTotalsProvenance(
  summary: Record<string, unknown> | null | undefined,
  statementText: string | null | undefined,
  rowAmounts: readonly unknown[],
): TotalsProvenance {
  const text = String(statementText || '');
  const textAvailable = text.trim().length > 0;
  const counts = textAvailable ? moneyCentsCounts(text) : new Map<number, number>();
  const rowCents = new Map<number, number>();
  for (const a of rowAmounts || []) {
    const n = typeof a === 'number' ? a : Number(a);
    if (!Number.isFinite(n)) continue;
    const c = Math.round(Math.abs(n) * 100);
    rowCents.set(c, (rowCents.get(c) ?? 0) + 1);
  }
  const fields = {} as Record<TotalsField, FieldProvenance>;
  const printed: Partial<Record<TotalsField, number>> = {};
  const calculatedOrUnconfirmed: Partial<Record<TotalsField, number>> = {};
  for (const f of TOTALS_FIELDS) {
    const v = summary ? summary[f] : undefined;
    if (typeof v !== 'number' || !Number.isFinite(v)) { fields[f] = 'absent'; continue; }
    if (!textAvailable) { fields[f] = 'no_text'; calculatedOrUnconfirmed[f] = v; continue; }
    const c = Math.round(Math.abs(v) * 100);
    if ((counts.get(c) ?? 0) > (rowCents.get(c) ?? 0)) { fields[f] = 'printed'; printed[f] = v; }
    else { fields[f] = 'not_in_text'; calculatedOrUnconfirmed[f] = v; }
  }
  return { fields, printed, calculatedOrUnconfirmed, textAvailable };
}
