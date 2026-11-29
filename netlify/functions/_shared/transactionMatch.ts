/**
 * E4: transaction-level verification (owner Step 6; joint review 9.9, binding; Arch clarification 2026-11-28).
 *
 * Every row the extractor produced (Claude Vision, or the OpenAI vision fallback) is looked for again in the
 * statement's OWN text (OCR / embedded text: a channel other than the row extractor). A row counts as matched
 * only when ONE source line carries, together:
 *   - its date (month + day; the year is rarely printed per line),
 *   - its amount (to the cent),
 *   - its direction (an explicit marker on the line, the running balance moving the right way, or the layout's
 *     single marker convention), and
 *   - its description (significant words of the merchant / description on that line or its wrapped next line).
 * Matching is ONE-TO-ONE (a bipartite matching): no source line verifies two rows. A second read by the same
 * model is never evidence; rows read from the text itself (rowsSource 'ocr_text') cannot be checked against
 * that text, so E4 is 'unavailable' for them.
 *
 * Only identifiers leave this module: per-row match keys (hashes of date | cents | direction | description) and
 * counts. No statement text, description or amount is stored. The gate re-checks the CURRENT staged rows' keys
 * against the matched keys, so an edited row loses its match.
 */
import { createHash } from 'crypto';
import { readScan, type ScanReading } from './scanLayout.js';

export const TRANSACTION_MATCH_VERSION = 'transaction-match/v1';
export const INDEPENDENT_ROW_SOURCES = new Set(['claude_vision', 'openai_vision']);

export type MatchableRow = { date?: unknown; amount?: unknown; merchant?: unknown; description?: unknown; type?: unknown };
export type TransactionMatchEvidence = {
  version: string;
  channel: 'statement_text';
  rowsSource: string;
  rows: number;
  matched: number;
  directionUnconfirmed: number;
  unmatched: number;
  /** Hashes of the fully matched rows (multiset), for the gate's re-check against the current staged rows. */
  matchedKeys: string[];
  pass: boolean;
  /**
   * Owner / Arch HQ: 'unavailable' is decided from the TEXT only (no date + amount lines at all, or rows read from
   * the text itself), never from the match result. Any attempt with candidate lines that does not reach a full
   * match is 'fail'.
   */
  status: 'pass' | 'fail' | 'unavailable';
  unavailableReason: 'rows_from_text' | 'no_candidate_lines' | 'no_rows' | null;
  /** E5 Tier A (plan 10, 10.7, 10.8): suggestions from the independent text when E4 fails; never applied here. */
  suggestions?: RereadSuggestion[];
  /** Plan 11: how a scanned (one-cell-per-line) statement was read. Counts only. */
  scan?: ScanDiagnostics;
  /**
   * Owner "FINAL DATE CORRECTION": which printed date the rows were checked against. 'posted' = the statement prints
   * only a posting date (never presented as a transaction date); 'unknown' = unlabelled single column, or a two-date
   * layout whose transaction column could not be identified (then no row is matched).
   */
  dateBasis?: DateBasis;
};

export type ScanDiagnostics = {
  layout: ScanReading['layout']; dateColumns: 1 | 2; dateColumnUsed: number | null; blocks: number; mergedBlocks: number; headerBlocks: number;
  noCandidateBlocks: number; candidates: number; correctedAmounts: number; totalsPaired: boolean; markerConvention: boolean;
};

/**
 * E5 Tier A suggestion (free, deterministic, from the independent statement text only):
 *   - 'correction': a disputed row whose date + description are on exactly ONE unclaimed line with another amount
 *     or direction (the line's direction must itself be proven: marker / running balance / convention);
 *   - 'missing_row': an unclaimed transaction line that no row claims and no disputed row could be.
 * Never from labelled balance / total / interest / summary lines (Arch A2). Ambiguity → no suggestion.
 * Accepting one is a customer resolution (text_only): it never makes a row 'matched' (Prime / Arch, plan 10.7-10.8).
 */
export type RereadSuggestion = {
  id: string;
  kind: 'correction' | 'missing_row';
  /** The current row this corrects (rowMatchKey), or null for a missing row. */
  rowKey: string | null;
  date: string;
  description: string;
  amount: number;
  type: 'Purchase' | 'Credit' | 'Payment';
};
const MAX_SUGGESTIONS = 20;
const NON_TRANSACTION_LINE = /\b(BALANCE|TOTAL|SUBTOTAL|INTEREST\s+(CHARGED|RATE|PAID\s+TO\s+DATE)|MINIMUM\s+PAYMENT|CREDIT\s+LIMIT|AVAILABLE\s+CREDIT|PAYMENT\s+DUE|STATEMENT\s+PERIOD|SUMMARY)\b/i;

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH_WORDS = new Set(['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'SEPT', 'OCT', 'NOV', 'DEC', 'JANUARY', 'FEBRUARY', 'MARCH', 'APRIL', 'JUNE', 'JULY', 'AUGUST', 'SEPTEMBER', 'OCTOBER', 'NOVEMBER', 'DECEMBER', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY']);
const STOP = new Set(['THE', 'AND', 'FOR', 'INC', 'LTD', 'LLC', 'CORP', 'CO', 'CAN', 'CDN', 'CANADA', 'POS', 'PURCHASE', 'PAYMENT', 'DEBIT', 'CREDIT', 'TRANSACTION', 'WWW', 'COM', 'ONLINE']);

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const cents = (n: number) => Math.round(Math.abs(n) * 100);
const words = (s: string) => (s.toUpperCase().match(/[A-Z][A-Z']{2,}/g) || []).filter((w) => !STOP.has(w));

function rowDirection(type: unknown, amount: number): 'in' | 'out' | null {
  const t = String(type ?? '').toLowerCase();
  if (t === 'payment' || t === 'credit') return 'in';
  if (t === 'purchase') return 'out';
  if (!Number.isFinite(amount) || amount === 0) return null;
  return amount < 0 ? 'out' : 'in';
}

function rowParts(r: MatchableRow) {
  const amount = Number(r.amount);
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(r.date ?? ''));
  const desc = `${String(r.merchant ?? '')} ${String(r.description ?? '')}`;
  const sig = [...new Set(words(desc))].slice(0, 3);
  return {
    md: m ? `${Number(m[2])}-${Number(m[3])}` : null,
    cents: Number.isFinite(amount) ? cents(amount) : null,
    // Direction from the staged row's type first (card statements stage purchases AND payments negative; the
    // type tells them apart: Payment / Credit = money INTO the account), then the sign.
    dir: rowDirection(r.type, amount),
    sig,
    descKey: sig.join(' '),
  };
}

/** The key the gate re-checks: date | cents | direction | description words. */
export function rowMatchKey(r: MatchableRow): string {
  const p = rowParts(r);
  return sha(`${TRANSACTION_MATCH_VERSION}|${p.md}|${p.cents}|${p.dir}|${p.descKey}`);
}

type Marker = 'neg' | 'cr' | 'dr' | null;
type SourceLine = {
  index: number; dates: Set<string>; amounts: Array<{ cents: number; marker: Marker }>; text: string;
  /** Adjacent PURE description lines (no amount, no date): '' otherwise. Never another row's line. */
  next: string; prev: string; dateInherited: boolean; ownWords: number;
  /** Direction proven by the running balance: the transaction amount (cents) the balance moved by, and which way. */
  balanceMove: { cents: number; up: boolean } | null;
};

const AMOUNT_RE = /(\()?(-)?\$?\s?(\d{1,3}(?:,\d{3})*|\d+)\.(\d{2})(\))?(?:\s?(CR|DR)\b)?(-)?/gi;
function lineDates(line: string): Set<string> {
  const out = new Set<string>();
  // Digit boundaries, not word boundaries: PDF text is often glued ('2031-05-03PAYROLL').
  for (const m of line.matchAll(/(?<!\d)(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)/g)) out.add(`${Number(m[2])}-${Number(m[3])}`);
  for (const m of line.matchAll(/(?<![\d,.])(\d{1,2})[/.](\d{1,2})(?:[/.](\d{2,4}))?(?![\d,]|\.\d)/g)) {
    const a = Number(m[1]); const b = Number(m[2]);
    if (a >= 1 && a <= 12 && b >= 1 && b <= 31) out.add(`${a}-${b}`);
    if (b >= 1 && b <= 12 && a >= 1 && a <= 31) out.add(`${b}-${a}`);
  }
  const mon = MONTHS.join('|');
  for (const m of line.matchAll(new RegExp(`\\b(${mon})[a-z]*\\.?\\s*(\\d{1,2})\\b`, 'gi'))) out.add(`${MONTHS.indexOf(m[1].toLowerCase().slice(0, 3)) + 1}-${Number(m[2])}`);
  for (const m of line.matchAll(new RegExp(`\\b(\\d{1,2})\\s*(${mon})[a-z]*\\b`, 'gi'))) out.add(`${MONTHS.indexOf(m[2].toLowerCase().slice(0, 3)) + 1}-${Number(m[1])}`);
  return out;
}
/**
 * The dates printed on one line IN PRINTED ORDER (one key set per date token; overlapping matches resolved left to
 * right, the longer match first). Used to keep only the transaction-date position on two-date statements.
 */
function orderedLineDates(line: string): Array<Set<string>> {
  const found: Array<{ start: number; end: number; keys: Set<string> }> = [];
  const add = (m: RegExpMatchArray, keys: string[]) => { if (keys.length) found.push({ start: m.index ?? 0, end: (m.index ?? 0) + m[0].length, keys: new Set(keys) }); };
  for (const m of line.matchAll(/(?<!\d)(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)/g)) add(m, [`${Number(m[2])}-${Number(m[3])}`]);
  for (const m of line.matchAll(/(?<![\d,.])(\d{1,2})[/.](\d{1,2})(?:[/.](\d{2,4}))?(?![\d,]|\.\d)/g)) {
    const a = Number(m[1]); const b = Number(m[2]); const k: string[] = [];
    if (a >= 1 && a <= 12 && b >= 1 && b <= 31) k.push(`${a}-${b}`);
    if (b >= 1 && b <= 12 && a >= 1 && a <= 31) k.push(`${b}-${a}`);
    add(m, k);
  }
  const mon = MONTHS.join('|');
  for (const m of line.matchAll(new RegExp(`\\b(${mon})[a-z]*\\.?\\s*(\\d{1,2})\\b`, 'gi'))) add(m, [`${MONTHS.indexOf(m[1].toLowerCase().slice(0, 3)) + 1}-${Number(m[2])}`]);
  for (const m of line.matchAll(new RegExp(`\\b(\\d{1,2})\\s*(${mon})[a-z]*\\b`, 'gi'))) add(m, [`${MONTHS.indexOf(m[2].toLowerCase().slice(0, 3)) + 1}-${Number(m[1])}`]);
  found.sort((x, y) => x.start - y.start || (y.end - y.start) - (x.end - x.start));
  const kept: typeof found = [];
  for (const f of found) if (!kept.some((k) => f.start < k.end && k.start < f.end)) kept.push(f);
  return kept.map((k) => k.keys);
}

export type DateBasis = 'transaction' | 'posted' | 'unknown';
/**
 * Owner decision "FINAL DATE CORRECTION" (Option B; Prime HQ + Arch HQ checklist): the statement's date layout from its
 * OWN header labels only, never from which column matches Claude's rows.
 *   - two date columns (both labels printed, or >= 90 % of >= 3 candidate lines carrying two dates): only the
 *     TRANSACTION-date position counts; its position comes from the header order; unknown order → null (every line
 *     loses its candidate date → E4 fail → held, never a guess);
 *   - one date column: matched as today; its basis is 'posted' when the header labels it as the posting date only,
 *     'transaction' when labelled as the transaction date, otherwise 'unknown'.
 */
const COLUMN_HEADER_WORDS = new Set([
  'date', 'dates', 'trans', 'transaction', 'posted', 'posting', 'post', 'description', 'details', 'particulars', 'reference', 'ref',
  'debit', 'debits', 'credit', 'credits', 'withdrawals', 'withdrawal', 'deposits', 'deposit', 'amount', 'balance', 'running',
  'charges', 'payments', 'activity', 'merchant', 'value', 'cad', 'usd',
]);
/**
 * Arch HQ (172ba178 review): only a TABLE HEADER line counts — its words are column-header words (at least two, and
 * at least 75 % of its words). Prose above the table ("Interest is charged from the posting date …") never does.
 */
function headerWordHits(line: string): number {
  const ws = line.toLowerCase().replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(Boolean);
  const hits = ws.filter((w) => COLUMN_HEADER_WORDS.has(w)).length;
  return ws.length > 0 && hits / ws.length >= 0.75 ? hits : 0;
}

export function statementDateLayout(headerLines: readonly string[], dateCountsPerLine: readonly number[]): { columns: 1 | 2; transactionIndex: 0 | 1 | null; basis: DateBasis } {
  const TX = /\btrans(?:action)?\.?\s*date\b|\btrans\b/i;
  const POST = /\bpost(?:ed|ing)?\.?\s*date\b|\bposted\b|\bposting\b/i;
  // Candidate headers: a RUN of consecutive lines made of column-header words (one line, a header split over two
  // lines, or one word per line as spatial rows print it), with at least two header words in total. Prose breaks a
  // run. The first run carrying BOTH labels fixes the order; otherwise the labels found in runs decide the basis.
  const candidates: string[] = [];
  for (let i = 0; i < headerLines.length; i++) {
    if (!headerWordHits(headerLines[i])) continue;
    let j = i; let hits = 0;
    while (j < headerLines.length && j - i < 8 && headerWordHits(headerLines[j])) { hits += headerWordHits(headerLines[j]); j++; }
    if (hits >= 2) candidates.push(headerLines.slice(i, j).join(' '));
    i = j - 1;
  }
  let tx = -1; let post = -1;
  const both = candidates.find((c) => TX.test(c) && POST.test(c));
  if (both) { tx = TX.exec(both)!.index; post = POST.exec(both)!.index; }
  else { tx = candidates.some((c) => TX.test(c)) ? 0 : -1; post = candidates.some((c) => POST.test(c)) ? 0 : -1; if (tx >= 0 && post >= 0) { tx = -1; post = -1; } }
  const two = dateCountsPerLine.length >= 3 && dateCountsPerLine.filter((n) => n >= 2).length / dateCountsPerLine.length >= 0.9;
  if ((tx >= 0 && post >= 0) || two) {
    return { columns: 2, transactionIndex: tx >= 0 && post >= 0 ? (tx < post ? 0 : 1) : null, basis: tx >= 0 && post >= 0 ? 'transaction' : 'unknown' };
  }
  return { columns: 1, transactionIndex: null, basis: post >= 0 && tx < 0 ? 'posted' : tx >= 0 ? 'transaction' : 'unknown' };
}

function lineAmounts(line: string): Array<{ cents: number; marker: Marker }> {
  const out: Array<{ cents: number; marker: Marker }> = [];
  for (const m of line.matchAll(AMOUNT_RE)) {
    const c = Number(m[3].replace(/,/g, '')) * 100 + Number(m[4]);
    const suffix = (m[6] || '').toUpperCase();
    const marker: Marker = (m[1] && m[5]) || m[2] || m[7] ? 'neg' : suffix === 'CR' ? 'cr' : suffix === 'DR' ? 'dr' : null;
    out.push({ cents: c, marker });
  }
  return out;
}

/**
 * Candidate source lines: a line with an amount AND a date. Real layouts handled (owner: avoid unnecessary holds):
 *   - a description wrapped onto the NEXT line, or printed on the line BEFORE the amount line (some OCR orders);
 *   - date-grouped layouts: a date-only header line followed by amount lines without their own date (the amount
 *     lines inherit that header's date until the next header or a line with its own date).
 * Each source line is still ONE row of the statement; nothing is merged across rows.
 */
export function sourceLines(text: string): SourceLine[] {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const meta = lines.map((l) => ({ dates: lineDates(l), amounts: lineAmounts(l) }));
  const pureDesc = (j: number) => j >= 0 && j < lines.length && meta[j].amounts.length === 0 && meta[j].dates.size === 0 && words(lines[j]).length > 0;
  const out: SourceLine[] = [];
  let header: Set<string> | null = null;
  lines.forEach((l, i) => {
    const { dates, amounts } = meta[i];
    if (dates.size > 0 && amounts.length === 0) { header = dates; return; } // a date header (or a dated text line)
    const own = words(l).filter((w) => !MONTH_WORDS.has(w)).length;
    let dateInherited = false;
    let useDates = dates;
    // Only a line that carries its own description inherits a header date (a bare amount line never does:
    // column-wise OCR output is not a row layout).
    if (dates.size === 0 && amounts.length > 0 && header && own > 0) { useDates = header; dateInherited = true; }
    if (dates.size > 0) header = null;
    if (useDates.size > 0 && amounts.length > 0) {
      out.push({
        index: i, dates: useDates, amounts, text: l.toUpperCase(), ownWords: own, dateInherited,
        next: pureDesc(i + 1) ? lines[i + 1].toUpperCase() : '', prev: pureDesc(i - 1) ? lines[i - 1].toUpperCase() : '',
        balanceMove: null,
      });
    }
  });
  // Running-balance continuity as direction evidence: on a line with two or more amounts the last is the balance;
  // when it moved from the previous balance (the previous row's, or a labelled opening / forward balance) by
  // exactly one of the line's transaction amounts, that amount's direction is proven by the statement itself.
  const OPENING = /BALANCE\s*FORWARD|OPENING\s*BALANCE|PREVIOUS\s*BALANCE|BALANCE\s*BROUGHT|STARTING\s*BALANCE/i;
  const signed = (a: { cents: number; marker: Marker }) => (a.marker === 'neg' ? -a.cents : a.cents);
  let lastBalance: number | null = null;
  const byIndex = new Map(out.map((o) => [o.index, o]));
  lines.forEach((l, i) => {
    const { amounts } = meta[i];
    if (amounts.length === 1 && OPENING.test(l)) { lastBalance = signed(amounts[0]); return; }
    const cand = byIndex.get(i);
    if (!cand || amounts.length < 2) return;
    const bal = signed(amounts[amounts.length - 1]);
    if (lastBalance !== null) {
      const delta = bal - lastBalance;
      const tx = amounts.slice(0, -1).find((a) => a.cents === Math.abs(delta) && delta !== 0);
      if (tx) cand.balanceMove = { cents: tx.cents, up: delta > 0 };
    }
    lastBalance = bal;
  });
  return out;
}

/** Direction evidence for one amount on one line: 'in' | 'out' | null (not printed). */
function markerDirection(marker: Marker, accountClass: 'deposit' | 'owed'): 'in' | 'out' | null {
  if (marker === 'cr') return 'in';
  if (marker === 'dr') return 'out';
  if (marker === 'neg') return accountClass === 'owed' ? 'in' : 'out'; // a minus on a card statement is a payment / credit
  return null;
}

export function matchTransactions(input: {
  rows: readonly MatchableRow[];
  statementText: string;
  rowsSource: string;
  accountClass: 'deposit' | 'owed';
  /** The signed channel of the statement text, when known (spatial rows: one date column per statement). */
  textChannel?: string | null;
}): TransactionMatchEvidence {
  const unavailable = (why: TransactionMatchEvidence['unavailableReason']): TransactionMatchEvidence => ({
    version: TRANSACTION_MATCH_VERSION, channel: 'statement_text', rowsSource: input.rowsSource, rows: input.rows.length,
    matched: 0, directionUnconfirmed: 0, unmatched: 0, matchedKeys: [], pass: false, status: 'unavailable', unavailableReason: why,
  });
  if (!INDEPENDENT_ROW_SOURCES.has(input.rowsSource)) return unavailable('rows_from_text'); // same channel
  if (!input.rows.length) return unavailable('no_rows');
  const textLines = sourceLines(input.statementText);
  // Plan 11: a scanned statement whose table came back one cell per line (most date lines carry no amount).
  // Decided from the TEXT only. Once blocks exist, E4 is pass or fail, never unavailable (Arch condition 1).
  const scan = readScan(input.statementText);
  if (scan.blockLayout && textLines.length < scan.blocks / 2) {
    // Option B: the transaction-date column is fixed by the statement's header (scan.transactionDateColumn); an
    // unidentifiable two-date layout gives no candidate dates (fail → held).
    const r = matchOnLines(input, scanLines(scan), scan.unmarkedMeans);
    return {
      ...r,
      dateBasis: scan.dateColumns === 2 ? (scan.transactionDateColumn === null ? 'unknown' : 'transaction') : scan.singleDateBasis,
      scan: {
        layout: scan.layout, dateColumns: scan.dateColumns, dateColumnUsed: scan.transactionDateColumn, blocks: scan.blocks, mergedBlocks: scan.mergedBlocks,
        headerBlocks: scan.headerBlocks, noCandidateBlocks: scan.noCandidateBlocks, candidates: scan.candidates.length,
        correctedAmounts: scan.correctedAmounts, totalsPaired: Boolean(scan.totals), markerConvention: scan.unmarkedMeans !== null,
      },
    };
  }
  if (!textLines.length) return unavailable('no_candidate_lines');
  // Option B on the text paths (digital text AND spatial rows): on a two-date statement only the transaction-date
  // position of each line counts; never "either date", never chosen by matches against Claude's rows.
  const { layout, ordered } = textDateLayout(input.statementText, textLines);
  const lines = layout.columns === 2
    ? textLines.map((l, i) => ({ ...l, dates: layout.transactionIndex !== null && ordered[i].length >= 2 ? ordered[i][layout.transactionIndex] : new Set<string>() }))
    : textLines;
  return { ...matchOnLines(input, lines, undefined), dateBasis: basisOf(layout) };
}

function textDateLayout(statementText: string, textLines: SourceLine[]) {
  const allLines = String(statementText || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const firstCandidate = Math.min(...textLines.map((l) => l.index));
  const ordered = textLines.map((l) => (l.dateInherited ? [] : orderedLineDates(l.text)));
  return { layout: statementDateLayout(allLines.slice(0, firstCandidate), ordered.map((d) => d.length)), ordered };
}
const basisOf = (layout: ReturnType<typeof statementDateLayout>): DateBasis => (layout.columns === 2 && layout.transactionIndex === null ? 'unknown' : layout.basis);

/**
 * The statement's date basis from its OWN text only (the same decision E4 records). normalize stores it on the
 * staged rows as a DISPLAY copy; the sealed transactionMatch.dateBasis on the import stays the only authority.
 */
export function statementDateBasis(statementText: string): DateBasis {
  const textLines = sourceLines(statementText);
  const scan = readScan(statementText);
  if (scan.blockLayout && textLines.length < scan.blocks / 2) {
    return scan.dateColumns === 2 ? (scan.transactionDateColumn === null ? 'unknown' : 'transaction') : scan.singleDateBasis;
  }
  if (!textLines.length) return 'unknown';
  return basisOf(textDateLayout(statementText, textLines).layout);
}

/** Scan candidates as source lines with the TRANSACTION-date column only (Option B; never chosen by matches). */
function scanLines(scan: ScanReading): SourceLine[] {
  return scan.candidates.map((c, i) => ({
    index: i,
    dates: scan.dateColumns === 2 ? (scan.transactionDateColumn === null ? new Set<string>() : c.dates[scan.transactionDateColumn] ?? new Set<string>()) : c.dates[0],
    amounts: [c.amount], text: c.text,
    next: '', prev: '', dateInherited: false, ownWords: words(c.text).filter((w) => !MONTH_WORDS.has(w)).length, balanceMove: c.balanceMove,
  }));
}

/**
 * The matcher over a given set of source lines. unmarkedOverride: undefined = derive the single-marker convention
 * from the lines (digital text); a value (incl. null) = the scan reader's decision (plan 11, joint Q4b).
 */
function matchOnLines(
  input: { rows: readonly MatchableRow[]; rowsSource: string; accountClass: 'deposit' | 'owed' },
  lines: SourceLine[],
  unmarkedOverride: 'in' | 'out' | null | undefined,
): TransactionMatchEvidence {
  const rows = input.rows.map(rowParts);

  // The layout's marker convention: when every MARKED amount on candidate lines points one way, an unmarked
  // amount on such a statement is the other direction (e.g. only credits carry "CR"). Arch HQ: inferred only from
  // transaction-amount positions; on a line with two or more amounts the last one is the running balance
  // (e.g. a "1,234.56 CR" balance on a deposit layout must not decide the convention).
  const markedDirs = new Set<string>();
  for (const l of lines) {
    const txAmounts = l.amounts.length >= 2 ? l.amounts.slice(0, -1) : l.amounts;
    for (const a of txAmounts) { const d = markerDirection(a.marker, input.accountClass); if (d) markedDirs.add(d); }
  }
  const unmarkedMeans: 'in' | 'out' | null = unmarkedOverride !== undefined ? unmarkedOverride
    : markedDirs.size === 1 ? ([...markedDirs][0] === 'in' ? 'out' : 'in') : null;

  // Where a description lives when the amount line carries none of its own (decided ONCE per statement, so a
  // neighbouring row's description can never be borrowed): above, below, or — when ambiguous — nowhere else.
  const bare = lines.filter((l) => l.ownWords === 0);
  const descSide: 'above' | 'below' | 'none' = bare.length === 0 ? 'none'
    : bare.every((l) => l.prev) && !bare.every((l) => l.next) ? 'above'
      : bare.every((l) => l.next) && !bare.every((l) => l.prev) ? 'below'
        : 'none';
  const hayFor = (l: SourceLine) => (l.ownWords === 0
    ? (descSide === 'above' ? l.prev : descSide === 'below' ? l.next : '')
    : `${l.text} ${l.next}`); // own description, plus a continuation wrapped onto the next pure description line
  // Candidate edges: row i ↔ line j when date, amount and description agree; direction graded.
  type Edge = { line: number; direction: 'confirmed' | 'unconfirmed' };
  const edges: Edge[][] = rows.map((r) => {
    if (!r.md || r.cents === null || !r.dir) return [];
    const need = Math.max(1, Math.ceil(r.sig.length / 2));
    const out: Edge[] = [];
    for (let j = 0; j < lines.length; j++) {
      const l = lines[j];
      if (!l.dates.has(r.md)) continue;
      const amt = l.amounts.find((a) => a.cents === r.cents);
      if (!amt) continue;
      const hay = hayFor(l);
      if (r.sig.length === 0 || r.sig.filter((w) => hay.includes(w)).length < need) continue;
      // Direction evidence, strongest first: an explicit marker on the amount; the running balance moving by exactly
      // this amount (deposit: up = in; owed: up = a charge, out); the layout's single-marker convention.
      const byBalance = l.balanceMove && l.balanceMove.cents === amt.cents
        ? (input.accountClass === 'owed' ? (l.balanceMove.up ? 'out' : 'in') : (l.balanceMove.up ? 'in' : 'out'))
        : null;
      const printed = markerDirection(amt.marker, input.accountClass) ?? byBalance ?? (amt.marker === null ? unmarkedMeans : null);
      if (printed && printed !== r.dir) continue; // the line says the other direction: not this row
      out.push({ line: j, direction: printed ? 'confirmed' : 'unconfirmed' });
    }
    return out;
  });

  // One-to-one: maximum bipartite matching (Kuhn), confirmed-direction edges first.
  const lineOwner = new Array<number>(lines.length).fill(-1);
  const rowLine = new Array<number>(rows.length).fill(-1);
  const tryRow = (i: number, seen: boolean[], confirmedOnly: boolean): boolean => {
    for (const e of edges[i]) {
      if (confirmedOnly && e.direction !== 'confirmed') continue;
      if (seen[e.line]) continue;
      seen[e.line] = true;
      if (lineOwner[e.line] === -1 || tryRow(lineOwner[e.line], seen, confirmedOnly)) { lineOwner[e.line] = i; rowLine[i] = e.line; return true; }
    }
    return false;
  };
  for (let i = 0; i < rows.length; i++) tryRow(i, new Array(lines.length).fill(false), true);
  for (let i = 0; i < rows.length; i++) if (rowLine[i] === -1) tryRow(i, new Array(lines.length).fill(false), false);

  let matched = 0;
  let directionUnconfirmed = 0;
  const matchedKeys: string[] = [];
  rows.forEach((_, i) => {
    if (rowLine[i] === -1) return;
    const e = edges[i].find((x) => x.line === rowLine[i])!;
    if (e.direction === 'confirmed') { matched += 1; matchedKeys.push(rowMatchKey(input.rows[i])); } else directionUnconfirmed += 1;
  });
  const unmatched = rows.length - matched - directionUnconfirmed;
  const pass = matched === rows.length;

  // E5 Tier A: only when E4 failed; from unclaimed independent lines; one unambiguous candidate per suggestion.
  const suggestions: RereadSuggestion[] = [];
  if (!pass) {
    const claimed = new Set<number>();
    rows.forEach((_, i) => { if (rowLine[i] !== -1 && edges[i].find((x) => x.line === rowLine[i])?.direction === 'confirmed') claimed.add(rowLine[i]); });
    const lineDirection = (l: SourceLine, a: { cents: number; marker: Marker }): 'in' | 'out' | null => {
      const byBalance = l.balanceMove && l.balanceMove.cents === a.cents ? (input.accountClass === 'owed' ? (l.balanceMove.up ? 'out' : 'in') : (l.balanceMove.up ? 'in' : 'out')) : null;
      return markerDirection(a.marker, input.accountClass) ?? byBalance ?? (a.marker === null ? unmarkedMeans : null);
    };
    const usable = lines.map((l, j) => ({ l, j })).filter(({ l, j }) => !claimed.has(j) && !NON_TRANSACTION_LINE.test(l.text));
    const typeFor = (dir: 'in' | 'out'): RereadSuggestion['type'] => (dir === 'out' ? 'Purchase' : input.accountClass === 'owed' ? 'Payment' : 'Credit');
    const yearOf = (iso: unknown) => /^(\d{4})-/.exec(String(iso ?? ''))?.[1] ?? null;
    const usedLines = new Set<number>();
    rows.forEach((r, i) => {
      const confirmed = rowLine[i] !== -1 && edges[i].find((x) => x.line === rowLine[i])?.direction === 'confirmed';
      if (confirmed || !r.md || r.sig.length === 0) return;
      const need = Math.max(1, Math.ceil(r.sig.length / 2));
      const cands = usable.filter(({ l }) => l.dates.has(r.md!) && r.sig.filter((w) => hayFor(l).includes(w)).length >= need);
      if (cands.length !== 1) return; // ambiguous or none → no suggestion
      const { l, j } = cands[0];
      const txAmounts = l.amounts.length >= 2 ? l.amounts.slice(0, -1) : l.amounts;
      if (txAmounts.length !== 1) return;
      const dir = lineDirection(l, txAmounts[0]);
      if (!dir) return;
      const amount = (dir === 'out' ? -1 : 1) * txAmounts[0].cents / 100;
      const date = String(input.rows[i].date ?? '');
      const description = String(input.rows[i].merchant ?? input.rows[i].description ?? '');
      usedLines.add(j);
      suggestions.push({ id: '', kind: 'correction', rowKey: rowMatchKey(input.rows[i]), date, description, amount, type: typeFor(dir) });
    });
    const year = yearOf(input.rows.find((r) => yearOf(r.date))?.date);
    for (const { l, j } of usable) {
      if (usedLines.has(j) || !year || l.ownWords === 0) continue;
      const txAmounts = l.amounts.length >= 2 ? l.amounts.slice(0, -1) : l.amounts;
      if (txAmounts.length !== 1 || l.dates.size !== 1) continue;
      const dir = lineDirection(l, txAmounts[0]);
      if (!dir) continue;
      const [m, d] = [...l.dates][0].split('-').map(Number);
      const description = l.text.replace(AMOUNT_RE, ' ').replace(/(?<!\d)\d{4}-\d{1,2}-\d{1,2}(?!\d)|(?<![\d,.])\d{1,2}[/.]\d{1,2}(?:[/.]\d{2,4})?/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
      if (!description) continue;
      suggestions.push({ id: '', kind: 'missing_row', rowKey: null, date: `${year}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`, description, amount: (dir === 'out' ? -1 : 1) * txAmounts[0].cents / 100, type: typeFor(dir) });
    }
  }
  const sealedSuggestions = suggestions.slice(0, MAX_SUGGESTIONS).map((x) => ({ ...x, id: sha(`${TRANSACTION_MATCH_VERSION}|${x.kind}|${x.rowKey}|${x.date}|${x.description}|${x.amount}|${x.type}`).slice(0, 32) }));
  return {
    version: TRANSACTION_MATCH_VERSION, channel: 'statement_text', rowsSource: input.rowsSource,
    rows: rows.length, matched, directionUnconfirmed, unmatched, matchedKeys: matchedKeys.sort(), pass,
    status: pass ? 'pass' : 'fail', unavailableReason: null,
    ...(sealedSuggestions.length ? { suggestions: sealedSuggestions } : {}),
  };
}

/** Which CURRENT rows are not covered by the matched multiset (for the gate's text_only decision). */
export function unmatchedCurrentRows(evidence: unknown, currentRows: readonly MatchableRow[]): number[] {
  const e = evidence as Partial<TransactionMatchEvidence> | null | undefined;
  const pool = new Map<string, number>();
  for (const k of (Array.isArray(e?.matchedKeys) ? e!.matchedKeys : [])) pool.set(k, (pool.get(k) || 0) + 1);
  const out: number[] = [];
  currentRows.forEach((r, i) => {
    const k = rowMatchKey(r);
    const n = pool.get(k) || 0;
    if (n === 0) out.push(i); else pool.set(k, n - 1);
  });
  return out;
}

/**
 * The gate's E4 re-check against the CURRENT staged rows (an edited, added or removed row loses the match).
 * 'missing' = no (valid) record at all: a processing failure, never "unavailable" and never a pass.
 */
export function transactionMatchHolds(evidence: unknown, currentRows: readonly MatchableRow[]): 'pass' | 'fail' | 'unavailable' | 'missing' {
  const e = evidence as Partial<TransactionMatchEvidence> | null | undefined;
  if (!e || e.version !== TRANSACTION_MATCH_VERSION || !Array.isArray(e.matchedKeys)) return 'missing';
  if (e.status === 'unavailable') {
    // Only the reasons decided from the text; and the rows must still be the ones that were checked.
    return (e.unavailableReason === 'no_candidate_lines' || e.unavailableReason === 'rows_from_text') && e.rows === currentRows.length ? 'unavailable' : 'missing';
  }
  if (!INDEPENDENT_ROW_SOURCES.has(String(e.rowsSource))) return 'missing';
  if (e.status !== 'pass' || !e.pass || currentRows.length === 0 || currentRows.length !== e.rows || e.matchedKeys.length !== currentRows.length) return 'fail';
  const pool = new Map<string, number>();
  for (const k of e.matchedKeys) pool.set(k, (pool.get(k) || 0) + 1);
  for (const r of currentRows) {
    const k = rowMatchKey(r);
    const n = pool.get(k) || 0;
    if (n === 0) return 'fail';
    pool.set(k, n - 1);
  }
  return 'pass';
}
