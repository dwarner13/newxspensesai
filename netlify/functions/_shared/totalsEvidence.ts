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
 * A coincidence (a total equal to some other printed figure) can only make a total look printed. The
 * reconciliation still compares it with the row sums, so a wrong match makes the check fail and the
 * statement is held; it cannot make wrong rows pass.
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
  const out = new Set<number>();
  const s = String(text || '');
  // English: thousands with comma or nothing, '.' decimals. OCR of a scan can read the thousands comma
  // as ';' (seen in the live benchmark: "1,070.12" read as "1;070.12"), so ';' is accepted there. That
  // can only make a figure count as printed; the rows must still add up to it.
  for (const m of s.matchAll(/(?<![\d.,;])\d{1,3}(?:[,;]\d{3})+\.\d{2}(?!\d)|(?<![\d.,;])\d+\.\d{2}(?!\d)/g)) {
    out.add(Math.round(Number(m[0].replace(/[,;]/g, '')) * 100));
  }
  // French Canadian: space / no-break space (\s covers both Unicode spaces) / '.' thousands, ',' decimals.
  for (const m of s.matchAll(/(?<![\d.,])\d{1,3}(?:[\s.]\d{3})+,\d{2}(?!\d)|(?<![\d.,])\d+,\d{2}(?!\d)/g)) {
    out.add(Math.round(Number(m[0].replace(/[\s.]/g, '').replace(',', '.')) * 100));
  }
  return out;
}

export type TotalsProvenance = {
  fields: Record<TotalsField, FieldProvenance>;
  printed: Partial<Record<TotalsField, number>>;
  calculatedOrUnconfirmed: Partial<Record<TotalsField, number>>;
  textAvailable: boolean;
};

export function classifyTotalsProvenance(summary: Record<string, unknown> | null | undefined, statementText: string | null | undefined): TotalsProvenance {
  const text = String(statementText || '');
  const textAvailable = text.trim().length > 0;
  const cents = textAvailable ? moneyCentsInText(text) : new Set<number>();
  const fields = {} as Record<TotalsField, FieldProvenance>;
  const printed: Partial<Record<TotalsField, number>> = {};
  const calculatedOrUnconfirmed: Partial<Record<TotalsField, number>> = {};
  for (const f of TOTALS_FIELDS) {
    const v = summary ? summary[f] : undefined;
    if (typeof v !== 'number' || !Number.isFinite(v)) { fields[f] = 'absent'; continue; }
    if (!textAvailable) { fields[f] = 'no_text'; calculatedOrUnconfirmed[f] = v; continue; }
    if (cents.has(Math.round(Math.abs(v) * 100))) { fields[f] = 'printed'; printed[f] = v; }
    else { fields[f] = 'not_in_text'; calculatedOrUnconfirmed[f] = v; }
  }
  return { fields, printed, calculatedOrUnconfirmed, textAvailable };
}
