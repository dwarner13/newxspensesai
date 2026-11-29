/**
 * Spreadsheet eligibility rules (plan section 9; joint review 9.8 / 9.9, binding; owner: spreadsheets approved in
 * principle). ONE pure function decides structure, row completeness, values, direction, duplicates, currency and
 * optional internal totals for a parsed workbook. A spreadsheet is NEVER "verified": the best outcome is
 * 'customer_attested' (the customer confirms), never ready / independent / same_source.
 *
 *   S1 mapping      exact header vocabulary (normalised; incl. common bank export headers) → 'vocabulary';
 *                   otherwise a model-proposed mapping → 'model', which the customer must confirm (mapping_confirmed)
 *   S2 completeness every data row parsed or excluded WITH a reason; an unparseable data row → held rows_unparsed;
 *                   an excluded row that still has a valid date + amount → excluded_rows_confirmed (Prime note 3)
 *   S3 values       a real calendar date and a finite, non-zero amount; otherwise held invalid_rows
 *   S4 direction    debit / credit columns, a type column, or signed amounts with both signs; a single-sign amount
 *                   column → held direction_unconfirmed (the customer-chosen convention is a follow-up)
 *   S5 duplicates   exact in-file duplicates are LISTED (kept; removal is a server edit → re-approval)
 *   S6 currency     a currency column / header; mixed → currency_mixed; non-CAD → currency_not_supported;
 *                   none stated → assumed CAD → currency_confirmed (Arch C3)
 *   S7 totals row   a 'total' row that matches the rows → passed ("adds up within this file", never verification);
 *                   present and failing → held file_totals_mismatch
 *   C4 sheets       every sheet with data is counted; a data sheet that cannot be mapped → held sheet_unparsed
 * Nothing here calls a model or reads storage; the caller supplies the workbook sheets and, when needed, a
 * model-proposed column map (from masked samples).
 */

import { maskPII } from './pii-patterns';

export const SPREADSHEET_RULES_VERSION = 'spreadsheet-rules/v1';

export type SheetInput = { name: string; matrix: unknown[][] };
export type ColumnRole = 'date' | 'description' | 'amount' | 'debit' | 'credit' | 'type' | 'balance' | 'currency' | 'category' | 'subcategory';
export type ColumnMap = Partial<Record<ColumnRole, number>>;
export type SpreadsheetRow = { date: string; merchant: string; description: string; amount: number; type: 'Purchase' | 'Credit'; currency: string; category: string | null; subcategory: string | null };
/** Q2 (joint review 9.9): a single-sign file's convention, proposed by the classification, applied by the server and confirmed by the customer. */
export type SignConvention = 'all_out' | 'all_in';
export type ExcludedRow = {
  sheet: string; row: number; reason: 'blank' | 'repeated_header' | 'summary_row'; hasDateAmount: boolean;
  /** For a summary row the customer must confirm (Prime HQ): what it was, masked. */
  date?: string | null; amount?: number | null; description?: string;
};
/** Text shown on the card from the customer's own file: PII-masked, digit runs of 4+ → '#', at most 60 characters. */
export const cardText = (v: unknown) => maskPII(String(v ?? '')).replace(/\d{4,}/g, '#').slice(0, 60);
export type SpreadsheetEvidence = {
  version: string;
  kind: 'spreadsheet';
  sheets: Array<{ name: string; rowsInSheet: number; rowsParsed: number; rowsExcluded: number; mapping: 'vocabulary' | 'model' | 'none' }>;
  /** The headings matched per role (the customer's own file, shown on their card so they can confirm them). */
  mapping: { method: 'vocabulary' | 'model'; columns: ColumnMap; headers: Partial<Record<ColumnRole, string>> } | null;
  direction: { method: 'columns' | 'type' | 'signed' | 'convention' | 'single_sign' | 'none'; convention?: SignConvention };
  counts: { rowsInFile: number; rowsParsed: number; rowsExcluded: number; rowsUnparsed: number; rowsInvalid: number };
  excluded: ExcludedRow[];
  duplicatesInFile: Array<{ sheet: string; rows: number[] }>;
  currency: { code: string | null; basis: 'column' | 'header' | 'assumed_default' | 'mixed' };
  internalTotals: 'passed' | 'failed' | 'absent';
  holds: string[];
  requiredConfirmations: string[];
};

const norm = (h: unknown) => String(h ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
/** Exact vocabulary after normalisation (Arch: no fuzzy matching). Includes common Canadian bank export headers. */
const VOCAB: Record<string, ColumnRole> = {
  date: 'date', transactiondate: 'date', posteddate: 'date', postingdate: 'date', dateposted: 'date', transdate: 'date', valuedate: 'date',
  description: 'description', description1: 'description', details: 'description', transactiondetails: 'description', memo: 'description',
  payee: 'description', merchant: 'description', narrative: 'description', merchantname: 'description',
  amount: 'amount', transactionamount: 'amount', amt: 'amount', cad: 'amount',
  debit: 'debit', debits: 'debit', withdrawal: 'debit', withdrawals: 'debit', moneyout: 'debit', paidout: 'debit', debitamount: 'debit',
  credit: 'credit', credits: 'credit', deposit: 'credit', deposits: 'credit', moneyin: 'credit', paidin: 'credit', creditamount: 'credit',
  type: 'type', transactiontype: 'type', drcr: 'type',
  balance: 'balance', runningbalance: 'balance',
  currency: 'currency',
  category: 'category', parentcategory: 'category', subcategory: 'subcategory',
};
const SUMMARY_ROW = /\b(sub)?total\b|\bbalance\s+(forward|brought)\b|\b(opening|closing|ending|starting)\s+balance\b/i;

export function vocabularyMap(header: unknown[]): ColumnMap | null {
  const map: ColumnMap = {};
  header.forEach((h, i) => {
    const role = VOCAB[norm(h)];
    if (role && map[role] === undefined) map[role] = i;
  });
  const hasAmount = map.amount !== undefined || (map.debit !== undefined && map.credit !== undefined);
  return map.date !== undefined && map.description !== undefined && hasAmount ? map : null;
}

/** The header row: the first row with ≥2 non-empty text cells within the first 10 rows. */
export function findHeader(matrix: unknown[][]): number {
  for (let i = 0; i < Math.min(10, matrix.length); i++) {
    const cells = (matrix[i] || []).filter((c) => String(c ?? '').trim() && Number.isNaN(Number(String(c).replace(/[$,]/g, ''))));
    if (cells.length >= 2) return i;
  }
  return -1;
}

function parseAmount(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const s = String(v ?? '').trim();
  if (!s) return null;
  const neg = /^\(.*\)$/.test(s) || /^-/.test(s) || /-$/.test(s);
  const n = Number(s.replace(/[()$,\s-]/g, '').replace(/(CR|DR)$/i, ''));
  if (!Number.isFinite(n)) return null;
  return neg ? -Math.abs(n) : n;
}

/** ISO, or day/month order decided for the WHOLE file (ambiguous order → null for every non-ISO date). */
function dateParser(samples: string[]): (v: unknown) => string | null {
  let dmy = false;
  let mdy = false;
  for (const s of samples) {
    const m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/.exec(s.trim());
    if (!m) continue;
    if (Number(m[1]) > 12) dmy = true;
    if (Number(m[2]) > 12) mdy = true;
  }
  const order: 'dmy' | 'mdy' | null = dmy && !mdy ? 'dmy' : mdy && !dmy ? 'mdy' : null;
  return (v: unknown) => {
    if (typeof v === 'number' && v > 20000 && v < 80000) { // Excel serial date
      const d = new Date(Math.round((v - 25569) * 86400 * 1000));
      return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
    }
    const s = String(v ?? '').trim();
    let y: number; let mo: number; let d: number;
    const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
    const sl = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/.exec(s);
    if (iso) { y = Number(iso[1]); mo = Number(iso[2]); d = Number(iso[3]); }
    else if (sl && order) { y = Number(sl[3]); if (y < 100) y += 2000; [d, mo] = order === 'dmy' ? [Number(sl[1]), Number(sl[2])] : [Number(sl[2]), Number(sl[1])]; }
    else return null;
    const dt = new Date(Date.UTC(y, mo - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null; // not a real calendar date
    return dt.toISOString().slice(0, 10);
  };
}

export function evaluateSpreadsheetRules(input: {
  sheets: SheetInput[];
  /** A model-proposed map for sheets whose headers are not in the vocabulary (by sheet name), or none. */
  modelMaps?: Record<string, ColumnMap | null>;
  /** Per sheet, from the classification's document type (income report → all_in, expense report → all_out). */
  conventions?: Record<string, SignConvention | null>;
  headerCurrency?: string | null;
}): { rows: SpreadsheetRow[]; evidence: SpreadsheetEvidence } {
  const holds = new Set<string>();
  const sheetsOut: SpreadsheetEvidence['sheets'] = [];
  const excluded: ExcludedRow[] = [];
  const rows: SpreadsheetRow[] = [];
  const dups: SpreadsheetEvidence['duplicatesInFile'] = [];
  const currencies = new Set<string>();
  let mapping: SpreadsheetEvidence['mapping'] = null;
  let usedModel = false;
  let rowsInFile = 0; let unparsed = 0; let invalid = 0;
  const dirMethods = new Set<SpreadsheetEvidence['direction']['method']>();
  let appliedConvention: SignConvention | undefined;
  let totalsState: SpreadsheetEvidence['internalTotals'] = 'absent';

  for (const sheet of input.sheets) {
    const matrix = (sheet.matrix || []).map((r) => (Array.isArray(r) ? r : []));
    const nonEmpty = matrix.filter((r) => r.some((c) => String(c ?? '').trim()));
    if (nonEmpty.length === 0) continue; // an empty sheet is not counted
    const hIdx = findHeader(matrix);
    const header = hIdx >= 0 ? matrix[hIdx] : [];
    let map = hIdx >= 0 ? vocabularyMap(header) : null;
    let method: 'vocabulary' | 'model' | 'none' = map ? 'vocabulary' : 'none';
    if (!map && input.modelMaps?.[sheet.name]) { map = input.modelMaps[sheet.name]!; method = 'model'; usedModel = true; }
    const dataRows = hIdx >= 0 ? matrix.slice(hIdx + 1) : matrix;
    rowsInFile += dataRows.filter((r) => r.some((c) => String(c ?? '').trim())).length;
    if (!map) { holds.add('sheet_unparsed'); sheetsOut.push({ name: sheet.name, rowsInSheet: dataRows.length, rowsParsed: 0, rowsExcluded: 0, mapping: 'none' }); continue; }
    if (!mapping) {
      const named: Partial<Record<ColumnRole, string>> = {};
      for (const [role, i] of Object.entries(map) as Array<[ColumnRole, number]>) named[role] = cardText(header[i]);
      mapping = { method: method === 'model' ? 'model' : 'vocabulary', columns: map, headers: named };
    }
    const parseDate = dateParser(dataRows.map((r) => String(r[map!.date!] ?? '')));
    const headerNorm = header.map(norm).join('|');
    let parsed = 0; let excl = 0; let signsNeg = 0; let signsPos = 0;
    const seen = new Map<string, number[]>();
    let totalsRow: number | null = null;
    const sheetRows: SpreadsheetRow[] = [];
    dataRows.forEach((r, k) => {
      const rowNo = hIdx + 2 + k;
      if (!r.some((c) => String(c ?? '').trim())) { excl += 1; excluded.push({ sheet: sheet.name, row: rowNo, reason: 'blank', hasDateAmount: false }); return; }
      if (r.map(norm).join('|') === headerNorm) { excl += 1; excluded.push({ sheet: sheet.name, row: rowNo, reason: 'repeated_header', hasDateAmount: false }); return; }
      const desc = String(r[map!.description!] ?? '').trim();
      const date = parseDate(r[map!.date!]);
      let amount: number | null = null;
      let dirFrom: SpreadsheetEvidence['direction']['method'] = 'none';
      if (map!.debit !== undefined && map!.credit !== undefined && map!.amount === undefined) {
        const dv = parseAmount(r[map!.debit]); const cv = parseAmount(r[map!.credit]);
        if (dv && !cv) amount = -Math.abs(dv); else if (cv && !dv) amount = Math.abs(cv); else amount = null;
        dirFrom = 'columns';
      } else if (map!.amount !== undefined) {
        amount = parseAmount(r[map!.amount]);
        if (map!.type !== undefined && amount !== null) {
          const t = String(r[map!.type] ?? '').trim().toLowerCase();
          if (/^(dr|debit|withdrawal|purchase)$/.test(t)) { amount = -Math.abs(amount); dirFrom = 'type'; }
          else if (/^(cr|credit|deposit)$/.test(t)) { amount = Math.abs(amount); dirFrom = 'type'; }
        }
        if (dirFrom === 'none') dirFrom = 'signed';
      }
      // A DATED row with an amount is a summary row only when its description BEGINS with (sub)total or is a balance
      // phrase (Prime HQ / Arch HQ: "TOTAL WINE & MORE" on a date is a purchase, not a totals row).
      const summary = date && amount !== null
        ? /^\s*(sub)?totals?\s*:?\s*((of\s+)?(fees|charges|deposits|withdrawals|debits|credits|payments|purchases|transactions|amount|amounts|interest|spent|received|this\s+period|for\s+the\s+period|for\s+period)\b.*)?$/i.test(desc)
          || /^\s*((opening|closing|ending|starting)\s+balance|balance\s+(forward|brought))\b/i.test(desc)
        : SUMMARY_ROW.test(desc) || /\btotal\b/i.test(r.map(String).join(' '));
      if (summary) {
        excl += 1;
        excluded.push({ sheet: sheet.name, row: rowNo, reason: 'summary_row', hasDateAmount: Boolean(date && amount), date, amount, description: cardText(desc) });
        if (/\btotal\b/i.test(desc) || /\btotal\b/i.test(r.map(String).join(' '))) totalsRow = amount;
        return;
      }
      if (!date && amount === null) { unparsed += 1; return; }
      if (!date || amount === null || amount === 0 || !desc) { invalid += 1; return; }
      if (map!.currency !== undefined) { const c = String(r[map!.currency] ?? '').trim().toUpperCase(); if (c) currencies.add(c); }
      if (amount < 0) signsNeg += 1; else signsPos += 1;
      dirMethods.add(dirFrom);
      const key = `${date}|${amount}|${desc.toUpperCase()}`;
      seen.set(key, [...(seen.get(key) || []), rowNo]);
      parsed += 1;
      const cat = map!.category !== undefined ? String(r[map!.category] ?? '').trim() || null : null;
      const sub = map!.subcategory !== undefined ? String(r[map!.subcategory] ?? '').trim() || null : null;
      sheetRows.push({ date, merchant: desc, description: desc, amount, type: amount < 0 ? 'Purchase' : 'Credit', currency: 'CAD', category: cat, subcategory: sub });
    });
    // S4: signed amounts need both signs; one sign only cannot tell money in from money out, UNLESS the
    // classification proposed a convention for this sheet (Q2): the server applies it and the customer confirms.
    if (dirMethods.has('signed') && (signsNeg === 0 || signsPos === 0)) {
      dirMethods.delete('signed');
      const conv = input.conventions?.[sheet.name] ?? null;
      if (conv) {
        for (const x of sheetRows) { x.amount = conv === 'all_out' ? -Math.abs(x.amount) : Math.abs(x.amount); x.type = x.amount < 0 ? 'Purchase' : 'Credit'; }
        dirMethods.add('convention');
        appliedConvention = conv;
      } else dirMethods.add('single_sign');
    }
    for (const [, rs] of seen) if (rs.length > 1) dups.push({ sheet: sheet.name, rows: rs });
    if (totalsRow !== null) {
      const sumAbs = Math.round(sheetRows.reduce((s, x) => s + Math.abs(x.amount), 0) * 100);
      const sumSigned = Math.round(sheetRows.reduce((s, x) => s + x.amount, 0) * 100);
      const t = Math.round(Math.abs(totalsRow) * 100);
      const ok = t === Math.abs(sumSigned) || t === sumAbs;
      totalsState = ok && totalsState !== 'failed' ? 'passed' : 'failed';
    }
    rows.push(...sheetRows);
    sheetsOut.push({ name: sheet.name, rowsInSheet: dataRows.length, rowsParsed: parsed, rowsExcluded: excl, mapping: method });
  }

  if (unparsed > 0) holds.add('rows_unparsed');
  if (invalid > 0) holds.add('invalid_rows');
  if (rows.length === 0 && !holds.size) holds.add('no_staged_rows');
  const direction: SpreadsheetEvidence['direction']['method'] =
    dirMethods.has('single_sign') ? 'single_sign' : dirMethods.has('convention') ? 'convention' : dirMethods.has('columns') ? 'columns' : dirMethods.has('type') ? 'type' : dirMethods.has('signed') ? 'signed' : 'none';
  if (direction === 'single_sign' || direction === 'none') holds.add('direction_unconfirmed');
  if (totalsState === 'failed') holds.add('file_totals_mismatch');

  let currency: SpreadsheetEvidence['currency'];
  const hc = (input.headerCurrency || '').toUpperCase() || null;
  if (currencies.size > 1) currency = { code: null, basis: 'mixed' };
  else if (currencies.size === 1) currency = { code: [...currencies][0], basis: 'column' };
  else if (hc) currency = { code: hc, basis: 'header' };
  else currency = { code: 'CAD', basis: 'assumed_default' };
  if (currency.basis === 'mixed') holds.add('currency_mixed');
  else if (currency.code !== 'CAD') holds.add('currency_not_supported');

  const required = new Set<string>(['transactions_reviewed']);
  if (usedModel) required.add('mapping_confirmed');
  if (currency.basis === 'assumed_default') required.add('currency_confirmed');
  if (excluded.some((e) => e.reason === 'summary_row' && e.hasDateAmount)) required.add('excluded_rows_confirmed');
  if (direction === 'convention') required.add('direction_confirmed');

  return {
    rows: rows.map((r) => ({ ...r, currency: currency.code || 'CAD' })),
    evidence: {
      version: SPREADSHEET_RULES_VERSION, kind: 'spreadsheet', sheets: sheetsOut, mapping,
      direction: { method: direction, ...(direction === 'convention' && appliedConvention ? { convention: appliedConvention } : {}) },
      counts: { rowsInFile, rowsParsed: rows.length, rowsExcluded: excluded.length, rowsUnparsed: unparsed, rowsInvalid: invalid },
      excluded: excluded.slice(0, 200), duplicatesInFile: dups.slice(0, 100), currency, internalTotals: totalsState,
      holds: [...holds].sort(), requiredConfirmations: [...required].sort(),
    },
  };
}

/** Masked samples for the model (Arch): only dates and amounts kept; every other cell and every header masked. */
export function maskedSamples(matrix: unknown[][], headerIdx: number, n = 5): { headers: string[]; rows: string[][] } {
  const width = Math.max(0, ...matrix.map((r) => (Array.isArray(r) ? r.length : 0)));
  const headers = Array.from({ length: width }, (_, i) => `col${i + 1}`);
  const rows = matrix.slice(headerIdx + 1).filter((r) => Array.isArray(r) && r.some((c) => String(c ?? '').trim())).slice(0, n).map((r) =>
    headers.map((_, i) => {
      const v = String(r[i] ?? '').trim();
      if (!v) return '';
      // Dates are kept.
      if (/^\d{1,4}[/.-]\d{1,2}[/.-]\d{1,4}$/.test(v)) return maskPII(v);
      // Prime HQ + Arch HQ (required): a pure digit run of 8+ (card, account, transit, SIN, client number) is never
      // sent. Amounts are kept only WITH a decimal part, or as a short whole number (at most 7 digits).
      const hasDecimals = /\.\d{1,2}\)?(CR|DR)?$/i.test(v);
      const digits = v.replace(/\D/g, '');
      if (!hasDecimals && digits.length >= 8 && !/[a-z]/i.test(v.replace(/(CR|DR)$/i, ''))) return `<number ${digits.length}>`;
      // Arch HQ: an "amount" with more than 10 integer digits (e.g. a 16-digit card number with ".00") is masked too.
      const integerDigits = v.replace(/\.\d{1,2}\)?(CR|DR)?$/i, '').replace(/\D/g, '');
      if (hasDecimals && integerDigits.length > 10) return `<number ${digits.length}>`;
      if (/^\(?-?\$?[\d,]+\.\d{1,2}\)?(CR|DR)?$/i.test(v) || /^\(?-?\$?\d{1,7}\)?(CR|DR)?$/i.test(v)) return maskPII(v);
      return /[a-z]/i.test(v) ? `<text ${v.length}>` : `<other ${v.length}>`;
    }));
  return { headers, rows };
}

/**
 * Column headings sent to the classification model (AI Architecture HQ rule, owner: resolve with Arch): a heading is
 * sent ONLY when every word is in this fixed generic list, it has no digit and is at most 40 characters; anything
 * else (a person's or company's name, an account number, a year) becomes colN. The shared PII masker runs over the
 * result as a backstop. Cell values of client / payee columns stay masked (maskedSamples). Never log headings.
 */
const GENERIC_HEADER_WORDS = new Set([
  'date', 'posted', 'posting', 'post', 'transaction', 'transactions', 'trans', 'value', 'description', 'details', 'detail',
  'memo', 'note', 'notes', 'narrative', 'amount', 'amounts', 'debit', 'debits', 'credit', 'credits', 'withdrawal',
  'withdrawals', 'deposit', 'deposits', 'balance', 'running', 'total', 'subtotal', 'category', 'categories', 'parent',
  'sub', 'subcategory', 'type', 'client', 'customer', 'invoice', 'vendor', 'payee', 'payer', 'merchant', 'tax', 'taxes',
  'gst', 'hst', 'pst', 'paid', 'due', 'status', 'reference', 'ref', 'currency', 'method', 'payment', 'payments', 'number',
  'no', 'id', 'name', 'item', 'items', 'quantity', 'qty', 'price', 'rate', 'expense', 'expenses', 'income', 'revenue',
  'collected', 'received', 'in', 'out', 'money', 'cad', 'usd', 'from', 'to', 'of', 'the', 'and', 'or', 'account', 'cheque',
  'check', 'source', 'channel', 'project', 'receipt', 'fee', 'fees', 'net', 'gross', 'discount',
]);
export function safeHeadersForModel(headers: string[]): { headers: string[]; sent: number; masked: number } {
  let sent = 0;
  const out = headers.map((h, i) => {
    const raw = String(h ?? '').trim();
    const tokens = raw.toLowerCase().split(/[^a-z]+/).filter(Boolean);
    const ok = raw.length > 0 && raw.length <= 40 && !/\d/.test(raw) && tokens.length > 0 && tokens.every((t) => GENERIC_HEADER_WORDS.has(t));
    if (!ok) return `col${i + 1}`;
    sent += 1;
    return maskPII(raw);
  });
  return { headers: out, sent, masked: headers.length - sent };
}
