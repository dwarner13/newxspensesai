/**
 * Statement-period check: the first transaction-level evidence of Step 6 (E4; owner GO 2026-11-28,
 * placed first with Prime HQ). SERVER-ONLY, pure.
 *
 * Totals cannot see a row with the wrong date (adversarial A4; the live integrated run's scanned card,
 * where the sums matched but no row's date did). The statement's printed period is read from its OWN
 * text (embedded PDF text or Google OCR, a channel independent of Claude), never from Claude's
 * statement_meta alone.
 *
 * Reading the period (no guessing, same rule as src/shared/statement-period.ts):
 *  - a line with period wording ("statement period", "period", "from", "for the period") and exactly
 *    two dates;
 *  - dates in ISO or month-name forms (parseUnambiguousDate);
 *  - numeric d/m/y forms only when one of the two dates PROVES the order (a part over 12, e.g.
 *    31/03/2026), and then the same order is applied to both;
 *  - start ≤ end and a span of at most 62 days.
 * Several different readable periods → ambiguous → unavailable. No readable period → unavailable:
 * recorded, and it neither holds nor verifies.
 *
 * Check: every row date within [start − GRACE, end + GRACE]. Any row outside → 'rows_outside_period'
 * (held; the statement can never be 'independent').
 */
import { parseUnambiguousDate } from '../../../src/shared/statement-period';

export const PERIOD_GRACE_DAYS = 3;
const MAX_SPAN_DAYS = 62;

const PERIOD_WORDING = /\b(statement period|period|from|for the period|statement from)\b/i;
const DATE_TOKEN = new RegExp(
  [
    '\\d{4}-\\d{2}-\\d{2}',
    '\\d{1,2}\\s+[A-Za-z]{3,9}\\.?,?\\s+\\d{4}',
    '[A-Za-z]{3,9}\\.?\\s+\\d{1,2},?\\s*\\d{4}',
    '\\d{1,2}[/.-]\\d{1,2}[/.-]\\d{4}',
  ].join('|'),
  'g',
);

const dayMs = 86400000;
const toDay = (iso: string) => Date.parse(`${iso}T00:00:00Z`) / dayMs;

function isoOf(y: number, m: number, d: number): string | null {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d ? dt.toISOString().slice(0, 10) : null;
}

/** Two numeric dates: decided only when one of them proves day-first or month-first. */
function numericPair(a: string, b: string): [string, string] | null {
  const pa = a.split(/[/.-]/).map(Number);
  const pb = b.split(/[/.-]/).map(Number);
  const dayFirst = pa[0] > 12 || pb[0] > 12;
  const monthFirst = pa[1] > 12 || pb[1] > 12;
  if (dayFirst === monthFirst) return null; // undecidable (or contradictory)
  const f = (p: number[]) => (dayFirst ? isoOf(p[2], p[1], p[0]) : isoOf(p[2], p[0], p[1]));
  const s = f(pa);
  const e = f(pb);
  return s && e ? [s, e] : null;
}

/**
 * 'range': a printed start and end. 'ending': only a statement / period-ending date is printed (common on
 * card statements). Then the window is [end − ENDING_WINDOW_DAYS, end + grace]: it catches a wrong month
 * or year, but not a one- or two-day shift (e.g. posting date instead of transaction date).
 */
export type PrintedPeriod = { start: string; end: string; source: 'statement_text'; kind?: 'range' | 'ending' };
export const ENDING_WINDOW_DAYS = 45;

const ENDING_WORDING = /\b(statement date|statement closing date|closing date|period ending|for the period ending|statement ending)\b/i;

/** A single printed statement / period-ending date (unambiguous forms only), when no range is printed. */
function readEndingDate(lines: string[]): string | null {
  const found = new Set<string>();
  for (const line of lines) {
    if (!ENDING_WORDING.test(line)) continue;
    const tokens = Array.from(line.matchAll(DATE_TOKEN), (m) => m[0]);
    if (tokens.length !== 1) continue;
    const d = parseUnambiguousDate(tokens[0]);
    if (d) found.add(d);
  }
  return found.size === 1 ? [...found][0] : null;
}

export function readPrintedPeriodFromText(statementText: string | null | undefined): PrintedPeriod | null {
  const found = new Set<string>();
  for (const raw of String(statementText || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!PERIOD_WORDING.test(line)) continue;
    const tokens = Array.from(line.matchAll(DATE_TOKEN), (m) => m[0]);
    if (tokens.length !== 2) continue;
    let pair: [string, string] | null = null;
    const numeric = tokens.every((t) => /^\d{1,2}[/.-]\d{1,2}[/.-]\d{4}$/.test(t));
    if (numeric) pair = numericPair(tokens[0], tokens[1]);
    else {
      const s = parseUnambiguousDate(tokens[0]);
      const e = parseUnambiguousDate(tokens[1]);
      pair = s && e ? [s, e] : null;
    }
    if (!pair) continue;
    const [s, e] = pair;
    if (s > e || toDay(e) - toDay(s) > MAX_SPAN_DAYS) continue;
    found.add(`${s}|${e}`);
  }
  if (found.size > 1) return null; // several different periods → ambiguous → unavailable
  if (found.size === 1) {
    const [start, end] = [...found][0].split('|');
    return { start, end, source: 'statement_text', kind: 'range' };
  }
  const ending = readEndingDate(String(statementText || '').split(/\r?\n/).map((l) => l.trim()));
  if (!ending) return null;
  const startDay = new Date(Date.parse(`${ending}T00:00:00Z`) - ENDING_WINDOW_DAYS * dayMs).toISOString().slice(0, 10);
  return { start: startDay, end: ending, source: 'statement_text', kind: 'ending' };
}

export type PeriodCheck =
  | { status: 'unavailable' }
  | { status: 'ok'; period: PrintedPeriod; graceDays: number }
  | { status: 'rows_outside_period'; period: PrintedPeriod; graceDays: number; outside: number; undated: number };

/**
 * Owed accounts (credit card / line of credit) get a wider START grace: a card period runs by posting
 * date, while the row date is often the transaction date, and hotel / car-rental / pre-authorised charges
 * can be dated 5–10 days before the period starts (Prime HQ P5 note: avoids incorrect holds). The end grace
 * stays 3 days.
 */
export const OWED_START_GRACE_DAYS = 10;

/** How the evidence is described (owner: an actual printed period vs the estimated window). */
export function describePeriodCheck(c: PeriodCheck): string {
  if (c.status === 'unavailable') return 'unavailable (not checked; never counts as passed)';
  const basis = c.period.kind === 'ending' ? 'estimated window from the printed statement date' : 'printed statement period';
  return c.status === 'ok'
    ? `passed: ${basis}`
    : `rows_outside_period: ${basis} (${c.outside} outside, ${c.undated} undated)`;
}

export function checkRowsWithinPeriod(
  period: PrintedPeriod | null | undefined,
  rowDates: readonly unknown[],
  opts: { owedAccount?: boolean } = {},
): PeriodCheck {
  if (!period || !period.start || !period.end) return { status: 'unavailable' };
  const startGrace = opts.owedAccount ? OWED_START_GRACE_DAYS : PERIOD_GRACE_DAYS;
  const lo = toDay(period.start) - startGrace;
  const hi = toDay(period.end) + PERIOD_GRACE_DAYS;
  let outside = 0;
  let undated = 0;
  for (const d of rowDates) {
    const iso = typeof d === 'string' ? d.slice(0, 10) : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso) || Number.isNaN(toDay(iso))) { undated += 1; continue; }
    const day = toDay(iso);
    if (day < lo || day > hi) outside += 1;
  }
  return outside > 0 || undated > 0
    ? { status: 'rows_outside_period', period, graceDays: PERIOD_GRACE_DAYS, outside, undated }
    : { status: 'ok', period, graceDays: PERIOD_GRACE_DAYS };
}
