/**
 * Universal printed-totals reader: Step 4 of the approved statement-intelligence plan (SERVER-ONLY,
 * pure).
 *
 * Reads the statement summary figures from the statement's OWN text: the embedded PDF text, or the
 * Google OCR text for scans. That is a different channel from Claude Vision's reply (AR-1c §C5/C5a).
 * It uses only generic label wording (no bank-specific parser) and never uses the model's numbers.
 *
 * Roles (from the customer's point of view, matching the row sign convention):
 *   opening, closing                  printed balances, identified by their label
 *   out  = money out                  "Total withdrawals / debits / amounts deducted / purchases &
 *                                     debits / advances", or for an owed account the sum of its
 *                                     printed out-components (purchases, interest, fees, cash advances)
 *   in   = money in                   "Total deposits / credits / amounts added / payments & credits /
 *                                     payments", or the sum of in-components (payments, credits, refunds)
 *
 * A figure is taken only when:
 *  - it is on the label's own line, and that line has exactly one money figure; or
 *  - it is on the line right after a label-only line, and that next line holds only the figure. Two
 *    or more figure-only lines in a row after a label mean a column dump (OCR of a two-column summary
 *    box: labels in one column, figures in another), so it is AMBIGUOUS and not taken.
 * Never from transaction rows: lines that start with a date, and lines with rate, limit or due-date
 * wording, are skipped. A role read twice with different values is a conflict: it is dropped.
 * When opening, closing, out and in are all read, they must satisfy the account's identity (deposit
 * close = open − out + in; owed close = open + out − in). Otherwise nothing is returned, because a
 * misread summary is worse than none.
 */
import { readScan } from './scanLayout.js';
import { detectAccountClass, type AccountClass } from './accountReconciliation.js';

export const UNIVERSAL_TOTALS_SOURCE = 'universal_text_reader';
const TOL = 0.05;

type Role = 'opening' | 'closing' | 'out' | 'in' | 'outPart' | 'inPart';

const MONEY = /(?<![\d.,;])\d{1,3}(?:[,;]\d{3})+\.\d{2}(?!\d)|(?<![\d.,;])\d+\.\d{2}(?!\d)/g;
const centsOf = (s: string) => Math.round(Number(s.replace(/[,;]/g, '')) * 100);
function figures(line: string): number[] {
  return Array.from(line.matchAll(MONEY), (m) => centsOf(m[0]));
}
/** A line with a figure and nothing else of substance (allows $, -, CR, :, parentheses). */
function figureOnly(line: string): boolean {
  return figures(line).length === 1 && line.replace(MONEY, '').replace(/[\s$:()\-–+]|\bCR\b/gi, '') === '';
}

const DATE_START = /^\s*(\d{4}-\d{2}-\d{2}|\d{1,2}[/-]\d{1,2}([/-]\d{2,4})?|(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}\b|\d{1,2}\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\b)/i;
const NOT_A_TOTAL = /\b(rate|apr|%|limit|available credit|minimum payment|payment due|due date|annual|points|rewards)\b/i;

/** The label's role, or null. Order matters: specific phrasings before general ones. */
function roleOf(line: string): Role | null {
  const l = line.toLowerCase();
  if (NOT_A_TOTAL.test(l)) return null;
  // Embedded PDF text often glues the label to its figure ("Ending balance2,591.98"), so a label's
  // end is "not followed by a letter" rather than a word boundary.
  if (/\b(opening|previous|beginning|starting)\b[^0-9]*\bbalance(?![a-z])|\bbalance (forward|brought forward|b\/f)(?![a-z])|\bbrought forward(?![a-z])/.test(l)) return 'opening';
  if (/\b(closing|ending|new)\b[^0-9]*\bbalance(?![a-z])|\bbalance at end(?![a-z])/.test(l)) return 'closing';
  if (/\btotal\b[^0-9]*\b(withdrawals?|debits?|deducted|purchases|advances|charges|cheques|amounts? out)(?![a-z])|\bamounts? deducted(?![a-z])|\bpurchases\s*(and|&)\s*(other\s+)?(debits|charges)(?![a-z])/.test(l)) return 'out';
  if (/\btotal\b[^0-9]*\b(deposits?|credits?|added|payments|amounts? in)(?![a-z])|\bamounts? added(?![a-z])|\bpayments\s*(and|&)\s*(other\s+)?credits(?![a-z])/.test(l)) return 'in';
  if (/^\W*(purchases|interest( charges?)?|fees?( charged)?|cash advances?|other charges)[^a-z]*$/.test(l)) return 'outPart';
  if (/^\W*(payments?|credits?|refunds?|returns?)[^a-z]*$/.test(l)) return 'inPart';
  return null;
}

export type UniversalTotals = {
  totalDeducted: number | null;
  totalAdded: number | null;
  openingBalance: number | null;
  closingBalance: number | null;
  source: typeof UNIVERSAL_TOTALS_SOURCE;
  accountClass: AccountClass;
  /** How out/in were obtained: an explicit total line, or the sum of printed components. */
  method: { out: 'total' | 'components' | null; in: 'total' | 'components' | null };
  /** Plan 11 (Prime HQ): totals paired by position on a scanned summary (label run + value run). */
  pairingMethod?: 'positional_run';
};

/**
 * Plan 11: the summary of a scanned statement (one cell per line), paired by position under the identity, the
 * independently detected account class, uniqueness modulo the identity's symmetry and the running-balance anchors
 * (scanLayout.readScan). Null unless all four are read and pass.
 */
export function readScanPairedTotals(statementText: string | null | undefined): UniversalTotals | null {
  const t = readScan(String(statementText || '')).totals;
  if (!t) return null;
  return {
    totalDeducted: t.out / 100, totalAdded: t.in / 100, openingBalance: t.opening / 100, closingBalance: t.closing / 100,
    source: UNIVERSAL_TOTALS_SOURCE, accountClass: t.accountClass, method: { out: 'total', in: 'total' }, pairingMethod: 'positional_run',
  };
}

/** The label reader; when it does not read both out and in, the scan pairing (plan 11) may. */
export function readPrintedTotalsWithScan(statementText: string | null | undefined, accountName?: unknown): UniversalTotals | null {
  const u = readPrintedTotalsUniversal(statementText, accountName);
  if (u && u.totalDeducted !== null && u.totalAdded !== null) return u;
  return readScanPairedTotals(statementText) ?? u;
}

export function readPrintedTotalsUniversal(statementText: string | null | undefined, accountName?: unknown): UniversalTotals | null {
  const text = String(statementText || '');
  if (!text.trim()) return null;
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const found: Record<Role, Set<number>> = { opening: new Set(), closing: new Set(), out: new Set(), in: new Set(), outPart: new Set(), inPart: new Set() };
  const parts: Record<'outPart' | 'inPart', Map<string, number>> = { outPart: new Map(), inPart: new Map() };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (DATE_START.test(line)) continue;
    const role = roleOf(line);
    if (!role) continue;
    const own = figures(line);
    let value: number | null = null;
    if (own.length === 1) value = own[0];
    else if (own.length === 0) {
      const next = lines[i + 1];
      const after = lines[i + 2];
      if (next && figureOnly(next) && !(after && figureOnly(after))) value = figures(next)[0];
    }
    if (value === null) continue;
    if (role === 'outPart' || role === 'inPart') {
      const key = line.toLowerCase().replace(/[^a-z]+/g, ' ').trim();
      const prev = parts[role].get(key);
      if (prev !== undefined && prev !== value) parts[role].set(key, Number.NaN); // conflict
      else parts[role].set(key, value);
      found[role].add(value);
    } else {
      found[role].add(value);
    }
  }

  const single = (r: Role): number | null => (found[r].size === 1 ? [...found[r]][0] : null); // 0 or conflict → null
  const sumParts = (r: 'outPart' | 'inPart'): number | null => {
    const vals = [...parts[r].values()];
    if (!vals.length || vals.some((v) => !Number.isFinite(v))) return null;
    return vals.reduce((a, b) => a + b, 0);
  };
  const accountClass = detectAccountClass(text, accountName);
  let outC = single('out');
  let inC = single('in');
  const method: UniversalTotals['method'] = { out: outC !== null ? 'total' : null, in: inC !== null ? 'total' : null };
  // Components only for owed accounts (card / line of credit summaries list them separately).
  if (outC === null && accountClass === 'owed') { outC = sumParts('outPart'); if (outC !== null) method.out = 'components'; }
  if (inC === null && accountClass === 'owed') { inC = sumParts('inPart'); if (inC !== null) method.in = 'components'; }
  const openC = single('opening');
  const closeC = single('closing');
  if (outC === null && inC === null && openC === null && closeC === null) return null;

  const toAmt = (c: number | null) => (c === null ? null : Math.round(c) / 100);
  const r: UniversalTotals = {
    totalDeducted: toAmt(outC), totalAdded: toAmt(inC), openingBalance: toAmt(openC), closingBalance: toAmt(closeC),
    source: UNIVERSAL_TOTALS_SOURCE, accountClass, method,
  };
  // All four read → they must agree with each other, or nothing is returned (a misread summary).
  if (r.totalDeducted !== null && r.totalAdded !== null && r.openingBalance !== null && r.closingBalance !== null) {
    const expected = accountClass === 'owed'
      ? r.openingBalance + r.totalDeducted - r.totalAdded
      : r.openingBalance - r.totalDeducted + r.totalAdded;
    if (Math.abs(expected - r.closingBalance) > TOL) return null;
  }
  return r;
}
