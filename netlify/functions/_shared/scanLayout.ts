/**
 * Scanned statements (plan section 11; owner GO "BYTE FINAL VERIFICATION CORRECTIONS"; joint Prime HQ + AI
 * Architecture HQ answers Q1-Q4, 2026-11-28). Google Vision returns scanned statement tables ONE CELL PER LINE
 * (date / description / amount / balance on separate lines) with OCR separator noise. From the statement's OWN
 * independent text only, this module rebuilds:
 *   - transaction BLOCKS for E4: a block starts at a date line and never spans two rows; blocks Google merged
 *     (date runs, several descriptions with several amounts, a description after the amounts) and table-header
 *     blocks never give a candidate (their rows fail E4: held, never guessed);
 *   - the printed SUMMARY TOTALS: label runs paired by position with the value runs that follow them, accepted only
 *     when the printed identity holds to the cent under the INDEPENDENTLY detected account class, and no assignment
 *     other than the positional one and its algebraic mirror satisfies it (Q1). Where a running balance exists the
 *     totals must also agree with it (closing = last balance; opening consistent with the first balance).
 * OCR tolerance (Q3) is separator confusion ONLY: ':' ';' ',' '.' as the decimal separator when exactly two digits
 * follow, ';' for a thousands comma, and ONE stray leading or trailing separator. Digits are never changed, added
 * or removed; an invalid thousands grouping is unreadable.
 * Only counts leave this module's callers; no statement text is stored.
 */
import { detectAccountClass } from './accountReconciliation.js';

export type ScanMarker = 'neg' | 'cr' | 'dr' | null;
export type ScanAmount = { cents: number; marker: ScanMarker; corrected: boolean };

const CORE_AMOUNT = /^(\()?(-)?\$?(-)?(\d{1,3}(?:([,.;])\d{3})*|\d+)([.,:;])(\d{2})(\))?\s*(CR|DR)?$/i;
function parseCore(s: string): (ScanAmount & { sepChanged: boolean }) | null {
  const m = CORE_AMOUNT.exec(s);
  if (!m) return null;
  const [, open, minus1, minus2, intPart, , dec, frac, close, suffix] = m;
  if (Boolean(open) !== Boolean(close)) return null; // unbalanced parentheses: unreadable
  const groupSeps = intPart.match(/[,.;]/g) || [];
  if (new Set(groupSeps).size > 1) return null; // mixed grouping separators: unreadable
  const cents = Number(intPart.replace(/[,.;]/g, '')) * 100 + Number(frac);
  if (!Number.isFinite(cents)) return null;
  const sfx = String(suffix || '').toUpperCase();
  const marker: ScanMarker = open || minus1 || minus2 ? 'neg' : sfx === 'CR' ? 'cr' : sfx === 'DR' ? 'dr' : null;
  return { cents, marker, corrected: false, sepChanged: dec !== '.' || groupSeps.some((g) => g !== ',') };
}

/** A line that is ONLY an amount. Separator confusion and ONE stray leading / trailing separator only (Q3). */
export function parseScanAmount(raw: string): ScanAmount | null {
  const s = String(raw ?? '').trim();
  const direct = parseCore(s);
  if (direct) return { cents: direct.cents, marker: direct.marker, corrected: direct.sepChanged };
  // ONE stray separator at either end (optionally separated by spaces); the digits are untouched.
  const lead = /^[.,:;'](?=\s*[\d$(-])\s*/.exec(s);
  if (lead) { const r = parseCore(s.slice(lead[0].length)); if (r) return { cents: r.cents, marker: r.marker, corrected: true }; }
  if (/\d\)?\s*(CR|DR)?\s*[.,:;']$/i.test(s)) { const r = parseCore(s.slice(0, -1).trim()); if (r) return { cents: r.cents, marker: r.marker, corrected: true }; }
  return null;
}

/** An amount-shaped line (digits + separators only): counted structurally even when unreadable (Q2). */
export function amountShaped(raw: string): boolean {
  const s = String(raw ?? '');
  return /^[\s\-–(.,:;'$]*\d[\d\s.,:;'$]*\)?\s*(CR|DR)?[\s.,:;']*$/i.test(s) && /\d[.,:;]\d/.test(s);
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MON = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?';
// A dotted day.month is a date only WITH a year: on a scan, "25.10" is an amount cell, never a date.
const DATE_TOKEN = `(?:\\d{4}-\\d{1,2}-\\d{1,2}|\\d{1,2}/\\d{1,2}(?:/\\d{2,4})?|\\d{1,2}\\.\\d{1,2}\\.\\d{2,4}|${MON}\\s*\\d{1,2}(?:,?\\s+\\d{4})?|\\d{1,2}\\s+${MON}(?:\\s+\\d{4})?)`;
const DATE_LINE = new RegExp(`^(${DATE_TOKEN})(?:\\s+(${DATE_TOKEN}))?$`, 'i');

function tokenKeys(tok: string): Set<string> {
  const out = new Set<string>();
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(tok);
  if (m) { out.add(`${Number(m[2])}-${Number(m[3])}`); return out; }
  m = /^(\d{1,2})[/.](\d{1,2})/.exec(tok);
  if (m) {
    const a = Number(m[1]); const b = Number(m[2]);
    if (a >= 1 && a <= 12 && b >= 1 && b <= 31) out.add(`${a}-${b}`);
    if (b >= 1 && b <= 12 && a >= 1 && a <= 31) out.add(`${b}-${a}`);
    return out;
  }
  m = /^([a-z]{3})[a-z]*\.?\s*(\d{1,2})/i.exec(tok);
  if (m) { out.add(`${MONTHS.indexOf(m[1].toLowerCase()) + 1}-${Number(m[2])}`); return out; }
  m = /^(\d{1,2})\s+([a-z]{3})/i.exec(tok);
  if (m) out.add(`${MONTHS.indexOf(m[2].toLowerCase()) + 1}-${Number(m[1])}`);
  return out;
}

/** The date tokens of a date-only line (one or two dates; stray dashes / dots at the ends ignored), or null. */
export function scanDateLine(raw: string): Array<Set<string>> | null {
  const s = String(raw ?? '').trim().replace(/^[\s\-–.,]+|[\s\-–.,]+$/g, '');
  const m = DATE_LINE.exec(s);
  if (!m) return null;
  const toks = [m[1], m[2]].filter(Boolean).map(tokenKeys);
  return toks.every((t) => t.size > 0) ? toks : null;
}

/** Account class only from explicit cues (orientation never from whichever identity passes); null = unknown. */
export function knownAccountClass(headerText: string): 'deposit' | 'owed' | null {
  // Only the statement HEADER (the lines before the first date line) is passed in, so a merchant name such as
  // "TRANSFER FROM SAVINGS" never decides it. Both kinds of cue → unknown.
  const owed = detectAccountClass(headerText) === 'owed' || /\b(mastercard|visa|credit card|american express|amex|line of credit)\b/i.test(headerText);
  const deposit = /\b(chequing|checking|savings|deposit account|current account|bank account|everyday banking)\b/i.test(headerText);
  if (owed && deposit) return null;
  if (owed) return 'owed';
  if (deposit) return 'deposit';
  return null;
}

type Role = 'opening' | 'out' | 'in' | 'closing';
export function summaryRole(line: string): Role | null {
  const l = line.toLowerCase().replace(/\s+/g, ' ').trim();
  if (/\d/.test(l)) return null; // a label line carries no figure in this layout
  if (/^(opening|previous|beginning|starting)\b.*\bbalance$|^balance (forward|brought forward|b\/f)$|^brought forward$/.test(l)) return 'opening';
  if (/^(closing|ending|new)\b.*\bbalance( owing)?$|^balance at end( of period)?$/.test(l)) return 'closing';
  if (/^total\b.*\b(withdrawals?|debits?|deducted|purchases|advances|charges|cheques|amounts? out)$|^purchases? (&|and) (other )?(debits?|charges)$/.test(l)) return 'out';
  if (/^total\b.*\b(deposits?|credits?|added|payments|amounts? in)$|^payments? (&|and) (other )?credits?$/.test(l)) return 'in';
  return null;
}

const HEADER_WORDS = new Set(['date', 'dates', 'description', 'debit', 'debits', 'credit', 'credits', 'balance', 'running', 'withdrawals', 'withdrawal', 'deposits', 'deposit', 'amount', 'trans', 'posted', 'transaction', 'details', 'particulars', 'reference', '($)', '$']);
function headerLine(line: string): boolean {
  const w = line.toLowerCase().split(/\s+/).filter(Boolean);
  return w.length > 0 && w.every((x) => HEADER_WORDS.has(x));
}

type RawBlock = { dates: Array<Set<string>>; descs: string[]; amountLines: string[]; header: boolean; descAfterAmounts: boolean };
type Kind = 'header' | 'merged' | 'counted';

export type ScanCandidate = { dates: Array<Set<string>>; amount: { cents: number; marker: ScanMarker }; text: string; balanceMove: { cents: number; up: boolean } | null };
export type ScanTotals = { opening: number; out: number; in: number; closing: number; accountClass: 'deposit' | 'owed'; pairingMethod: 'positional_run'; corrected: number };
export type ScanReading = {
  /** Whether the text is a one-cell-per-line table at all (decided from the text only). */
  blockLayout: boolean;
  layout: 'running_balance' | 'single_amount' | 'none';
  dateColumns: 1 | 2;
  blocks: number;
  mergedBlocks: number;
  headerBlocks: number;
  noCandidateBlocks: number;
  correctedAmounts: number;
  candidates: ScanCandidate[];
  totals: ScanTotals | null;
  /** Q4b: the single-marker convention, only with paired totals (else null = unconfirmed). */
  unmarkedMeans: 'in' | 'out' | null;
  /**
   * Owner "FINAL DATE CORRECTION" (Option B): on a two-date statement, the TRANSACTION-date column by the header's
   * printed order (TRANS … POSTED or the reverse); null when it cannot be identified (→ no candidate dates).
   */
  transactionDateColumn: 0 | 1 | null;
  /** One date column: 'posted' when its header labels it as the posting date only; else 'transaction' / 'unknown'. */
  singleDateBasis: 'transaction' | 'posted' | 'unknown';
};

function permutations(n: number): number[][] {
  const out: number[][] = [];
  const rec = (p: number[], rest: number[]) => { if (!rest.length) { out.push(p); return; } rest.forEach((x, i) => rec([...p, x], [...rest.slice(0, i), ...rest.slice(i + 1)])); };
  rec([], Array.from({ length: n }, (_, i) => i));
  return out;
}

const signedOf = (a: ScanAmount) => (a.marker === 'neg' ? -a.cents : a.cents);

export function readScan(text: string): ScanReading {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const isDate = lines.map((l) => scanDateLine(l));
  // ---- blocks -------------------------------------------------------------------------------------------
  const raw: RawBlock[] = [];
  let cur: RawBlock | null = null;
  const close = () => { if (cur) raw.push(cur); cur = null; };
  lines.forEach((l, i) => {
    if (summaryRole(l)) { close(); return; } // the summary ends the table part
    const d = isDate[i];
    if (d) {
      if (cur && cur.descs.length === 0 && cur.amountLines.length === 0 && !cur.header) { cur.dates.push(...d); return; } // a date run
      close();
      cur = { dates: [...d], descs: [], amountLines: [], header: false, descAfterAmounts: false };
      return;
    }
    if (!cur) return;
    const c: RawBlock = cur;
    if (parseScanAmount(l) || amountShaped(l)) { c.amountLines.push(l); return; }
    if (headerLine(l)) { c.header = true; return; }
    if (/\d[.,:;]\d{2}/.test(l)) { close(); return; } // text mixed with a figure: not part of a row
    if (/[a-z]/i.test(l)) { if (c.amountLines.length) c.descAfterAmounts = true; c.descs.push(l.toUpperCase()); }
  });
  close();
  const corrected = raw.reduce((n, b) => n + b.amountLines.filter((x) => parseScanAmount(x)?.corrected).length, 0);
  const blockLayout = raw.filter((b) => b.descs.length > 0).length >= 3;

  // ---- date columns (Q4a): header words TRANS + POSTED, or >= 90 % of (>= 3) row blocks with exactly two dates
  // Option B: the transaction-date column comes from the header labels' printed order only (lines, then position
  // within a line); never from matches against Claude's rows.
  const labelAt = (re: RegExp) => {
    for (let i = 0; i < lines.length; i++) { if (!headerLine(lines[i])) continue; const m = re.exec(lines[i]); if (m) return i * 100000 + (m.index ?? 0); }
    return -1;
  };
  const transAt = labelAt(/\btrans(action)?\b/i);
  const postedAt = labelAt(/\bpost(ed|ing)\b/i);
  const hasTrans = transAt >= 0 && postedAt >= 0;
  const rowish = raw.filter((b) => !b.header && b.descs.length > 0);
  const dateColumns: 1 | 2 = hasTrans || (rowish.length >= 3 && rowish.filter((b) => b.dates.length === 2).length / rowish.length >= 0.9) ? 2 : 1;
  const transactionDateColumn: 0 | 1 | null = dateColumns === 2 && hasTrans ? (transAt < postedAt ? 0 : 1) : null;
  const singleDateBasis: ScanReading['singleDateBasis'] = postedAt >= 0 && transAt < 0 ? 'posted' : transAt >= 0 ? 'transaction' : 'unknown';

  // ---- classification (Q2) --------------------------------------------------------------------------------
  const kind: Kind[] = raw.map((b) => {
    if (b.header) return 'header';
    if (b.dates.length !== dateColumns || b.descs.length === 0 || b.descAfterAmounts || (b.descs.length > 1 && b.amountLines.length > 2)) return 'merged';
    return 'counted';
  });
  const counted = raw.filter((_, i) => kind[i] === 'counted');
  const excluded = raw.length - counted.length;
  const readable = (b: RawBlock) => b.amountLines.map((x) => parseScanAmount(x));

  let running = counted.length >= 3 && excluded / raw.length <= 0.25
    && counted.filter((b) => b.amountLines.length === 2).length / counted.length >= 0.9;
  if (running) {
    // Continuity on ADJACENT blocks (no block between), both counted, the pair's amounts readable: every one to the cent.
    let checked = 0;
    for (let i = 1; i < raw.length && running; i++) {
      if (kind[i] !== 'counted' || kind[i - 1] !== 'counted') continue;
      const a = readable(raw[i - 1]); const b = readable(raw[i]);
      if (a.length !== 2 || b.length !== 2 || !a[1] || !b[0] || !b[1]) continue;
      const delta = signedOf(b[1]) - signedOf(a[1]);
      checked += 1;
      if (delta === 0 || Math.abs(delta) !== b[0].cents) running = false;
    }
    if (checked < 2) running = false;
  }

  // ---- totals (Q1 + summary area) -------------------------------------------------------------------------
  const totals = pairTotals(lines, isDate, running ? { raw, kind } : null);

  // ---- candidates -----------------------------------------------------------------------------------------
  const candidates: ScanCandidate[] = [];
  let noCandidate = 0;
  raw.forEach((b, i) => {
    if (kind[i] !== 'counted') { noCandidate += 1; return; }
    const amts = readable(b);
    if (running) {
      if (amts.length !== 2 || !amts[0] || !amts[1]) { noCandidate += 1; return; }
      // Direction only from continuity with the IMMEDIATELY previous block's readable balance (or, for the very
      // first block, the paired opening balance); unknown → unconfirmed.
      let prevBal: number | null = null;
      if (i === 0) prevBal = totals ? totals.opening : null;
      else if (kind[i - 1] === 'counted') { const p = readable(raw[i - 1]); prevBal = p.length === 2 && p[1] ? signedOf(p[1]) : null; }
      let move: ScanCandidate['balanceMove'] = null;
      if (prevBal !== null) { const delta = signedOf(amts[1]) - prevBal; if (delta !== 0 && Math.abs(delta) === amts[0].cents) move = { cents: amts[0].cents, up: delta > 0 }; }
      candidates.push({ dates: b.dates, amount: { cents: amts[0].cents, marker: amts[0].marker }, text: b.descs.join(' '), balanceMove: move });
    } else {
      if (amts.length !== 1 || !amts[0]) { noCandidate += 1; return; }
      candidates.push({ dates: b.dates, amount: { cents: amts[0].cents, marker: amts[0].marker }, text: b.descs.join(' '), balanceMove: null });
    }
  });

  // ---- Q4b: the single-marker convention (>= 2 marked, >= 1 unmarked, no opposite marker, paired totals) ---
  let unmarkedMeans: 'in' | 'out' | null = null;
  if (totals) {
    const dirOf = (m: ScanMarker): 'in' | 'out' | null => (m === 'cr' ? 'in' : m === 'dr' ? 'out' : m === 'neg' ? (totals.accountClass === 'owed' ? 'in' : 'out') : null);
    const dirs = candidates.map((c) => dirOf(c.amount.marker));
    const marked = dirs.filter((d): d is 'in' | 'out' => d !== null);
    if (marked.length >= 2 && new Set(marked).size === 1 && dirs.some((d) => d === null)) unmarkedMeans = marked[0] === 'in' ? 'out' : 'in';
  }
  return {
    blockLayout, layout: !raw.length ? 'none' : running ? 'running_balance' : 'single_amount', dateColumns,
    blocks: raw.length, mergedBlocks: kind.filter((k) => k === 'merged').length, headerBlocks: kind.filter((k) => k === 'header').length,
    noCandidateBlocks: noCandidate, correctedAmounts: corrected, candidates, totals, unmarkedMeans, transactionDateColumn, singleDateBasis,
  };
}

/**
 * Positional run pairing (Arch + Prime): label runs, each followed by a value run of EXACTLY the same length (header
 * lines between are allowed; a date line, an unreadable amount or a figure inside other text is not), collected until
 * all four roles are read; the whole summary lies before the first date line or after the last one.
 */
function pairTotals(lines: string[], isDate: Array<Array<Set<string>> | null>, rb: { raw: RawBlock[]; kind: Kind[] } | null): ScanTotals | null {
  const dateIdx = isDate.map((d, i) => (d ? i : -1)).filter((i) => i >= 0);
  const firstDate = dateIdx.length ? dateIdx[0] : Infinity;
  const cls = knownAccountClass(lines.slice(0, Number.isFinite(firstDate) ? firstDate : lines.length).join('\n'));
  if (!cls) return null;
  const lastDate = dateIdx.length ? dateIdx[dateIdx.length - 1] : -Infinity;
  const start = lines.findIndex((l) => summaryRole(l));
  if (start < 0) return null;
  const got = new Map<Role, ScanAmount>();
  let i = start;
  while (got.size < 4 && i < lines.length) {
    const roles: Role[] = [];
    while (i < lines.length && summaryRole(lines[i])) { roles.push(summaryRole(lines[i])!); i++; }
    if (!roles.length) break;
    while (i < lines.length && !parseScanAmount(lines[i]) && !summaryRole(lines[i])) {
      if (isDate[i] || /\d[.,:;]\d{2}/.test(lines[i]) || amountShaped(lines[i])) return null;
      i++;
    }
    const vals: ScanAmount[] = [];
    while (i < lines.length && parseScanAmount(lines[i])) { vals.push(parseScanAmount(lines[i])!); i++; }
    if (vals.length !== roles.length) return null;
    for (let k = 0; k < roles.length; k++) { if (got.has(roles[k])) return null; got.set(roles[k], vals[k]); }
  }
  if (got.size !== 4) return null;
  const end = i - 1;
  if (!(end < firstDate || start > lastDate)) return null; // summary area only
  const v = (['opening', 'out', 'in', 'closing'] as Role[]).map((r) => got.get(r)!.cents);
  const holds = (o: number, out: number, inn: number, c: number) => (cls === 'owed' ? o + out - inn === c : o - out + inn === c);
  if (!holds(v[0], v[1], v[2], v[3])) return null;
  // Unique modulo the identity's own symmetry. The identity is "sum of one side = sum of the other" (deposit:
  // open + in = close + out; owed: open + out = close + in), so swapping within a side or the two sides always
  // satisfies it (8 assignments incl. the mirror). Those are resolved by position, the running-balance anchors
  // below, and the gate's per-direction reconciliation against text-directed rows. ANY other satisfying
  // assignment (a coincidence between different sums, e.g. out == in) → ambiguous → no total.
  const sides = (p: number[]) => (cls === 'owed' ? [[p[0], p[1]], [p[3], p[2]]] : [[p[0], p[2]], [p[3], p[1]]])
    .map((s) => s.map((x) => v[x]).sort((a, b) => a - b).join(',')).sort().join('|');
  const base = sides([0, 1, 2, 3]);
  const others = permutations(4).filter((p) => holds(v[p[0]], v[p[1]], v[p[2]], v[p[3]]) && sides(p) !== base);
  if (others.length) return null;
  if (v[1] === v[2]) return null; // out == in: the per-direction reconciliation cannot tell them apart
  // Anchors where a running balance exists: closing = the last block's balance; the first block consistent with opening.
  if (rb) {
    const { raw, kind } = rb;
    const last = raw.length - 1;
    const lastAmts = raw[last].amountLines.map((x) => parseScanAmount(x));
    if (kind[last] !== 'counted' || lastAmts.length !== 2 || !lastAmts[1] || Math.abs(signedOf(lastAmts[1])) !== v[3]) return null;
    const firstAmts = raw[0].amountLines.map((x) => parseScanAmount(x));
    if (kind[0] === 'counted' && firstAmts.length === 2 && firstAmts[0] && firstAmts[1]) {
      if (Math.abs(Math.abs(signedOf(firstAmts[1])) - v[0]) !== firstAmts[0].cents) return null;
    }
  }
  return { opening: v[0], out: v[1], in: v[2], closing: v[3], accountClass: cls, pairingMethod: 'positional_run', corrected: [...got.values()].filter((x) => x.corrected).length };
}
