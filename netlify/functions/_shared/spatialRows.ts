/**
 * Spatial row reconstruction for scanned statements (owner GO "BYTE SPATIAL OCR VERIFICATION", 2026-11-28; design
 * SCANNED_VERIFICATION_SPATIAL_INVESTIGATION.md section 11, Prime HQ + AI Architecture HQ conditions).
 *
 * Google Vision's DOCUMENT_TEXT_DETECTION returns every word with its box, but flattens text in BLOCK order (column
 * fragments on scanned tables). This module rebuilds the printed ROWS from Google's own geometry and words only:
 *   - it never sees Claude's rows, staged rows or any match result (no feedback loop); one deterministic pass with
 *     fixed, versioned parameters;
 *   - pages are never joined; a page whose skew is above SKEW_LIMIT_DEG is refused;
 *   - rows are formed only inside the transaction table: below a recognised column header and within the header
 *     row's x-extent; words outside it (a side panel) are never part of a row;
 *   - a word straddling two row bands refuses both rows; an amount between two header columns refuses its row;
 *     a page without a recognised header gives no rows; nothing is guessed;
 *   - digits are never changed (separator confusion only, as in plan 11 Q3; counted);
 *   - only counts leave this module besides the row text; boxes and confidences live in memory only.
 * When more than REFUSED_LIMIT of the candidate rows are refused (or none is emitted), the caller keeps Google's
 * own block text instead (never a mix of the two orders in one document).
 */
import { parseScanAmount, scanDateLine, summaryRole } from './scanLayout.js';

export const SPATIAL_ROWS_VERSION = 'spatial-rows/v1';
export const SPATIAL_ROWS_CHANNEL = 'google_vision_rows';
const SKEW_LIMIT_DEG = 1.5;
const REFUSED_LIMIT = 0.25;
const LOW_DIGIT_CONFIDENCE = 0.8;

export type OcrWord = { text: string; x0: number; y0: number; x1: number; y1: number; conf: number | null; digitConf: number | null };
export type OcrPage = { width: number; height: number; words: OcrWord[] };
export type SpatialCounts = {
  pages: number; headerPages: number; skewRefusedPages: number; rowsEmitted: number; rowsRefused: number;
  straddlingWords: number; betweenColumns: number; correctedAmounts: number; lowConfidenceDigits: number;
};
export type SpatialResult = { text: string | null; version: string; counts: SpatialCounts; fallbackReason: 'no_rows' | 'too_many_refused' | null };

type V = { x?: unknown; y?: unknown };
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0); // Google omits zero coordinates

/** Google Vision fullTextAnnotation → pages of words with boxes (pixel vertices or normalizedVertices). */
export function visionPages(fullTextAnnotation: unknown): OcrPage[] {
  const pages = (fullTextAnnotation as { pages?: unknown[] } | null)?.pages;
  if (!Array.isArray(pages)) return [];
  return pages.map((p) => {
    const page = (p || {}) as Record<string, unknown>;
    const width = num(page.width) || 1;
    const height = num(page.height) || 1;
    const words: OcrWord[] = [];
    for (const b of (Array.isArray(page.blocks) ? page.blocks : []) as Array<Record<string, unknown>>) {
      for (const para of (Array.isArray(b?.paragraphs) ? b.paragraphs : []) as Array<Record<string, unknown>>) {
        for (const w of (Array.isArray(para?.words) ? para.words : []) as Array<Record<string, unknown>>) {
          const symbols = (Array.isArray(w?.symbols) ? w.symbols : []) as Array<Record<string, unknown>>;
          const text = symbols.map((s) => String(s?.text ?? '')).join('');
          if (!text) continue;
          const bb = (w?.boundingBox || {}) as { vertices?: V[]; normalizedVertices?: V[] };
          const norm = !Array.isArray(bb.vertices) || bb.vertices.length === 0;
          const vs = (norm ? bb.normalizedVertices : bb.vertices) || [];
          if (!vs.length) continue;
          const xs = vs.map((v) => num(v?.x) * (norm ? width : 1));
          const ys = vs.map((v) => num(v?.y) * (norm ? height : 1));
          const digitConfs = symbols.filter((s) => /\d/.test(String(s?.text ?? ''))).map((s) => num(s?.confidence)).filter((c) => c > 0);
          words.push({
            text, x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys),
            conf: typeof w?.confidence === 'number' ? (w.confidence as number) : null,
            digitConf: digitConfs.length ? Math.min(...digitConfs) : null,
          });
        }
      }
    }
    return { width, height, words };
  });
}

const median = (a: number[]) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const h = (w: OcrWord) => Math.max(1e-6, w.y1 - w.y0);
const yc = (w: OcrWord) => (w.y0 + w.y1) / 2;

/** Skew from neighbouring words on one text line (bottom edges); degrees. */
function estimateSkewDeg(words: OcrWord[]): number {
  const mh = median(words.map(h));
  const sorted = [...words].sort((a, b) => a.x0 - b.x0);
  const angles: number[] = [];
  for (const a of sorted) {
    const b = sorted.find((o) => o !== a && o.x0 > a.x1 && o.x0 - a.x1 < 6 * mh && Math.abs(yc(o) - yc(a)) < 0.5 * mh);
    if (!b) continue;
    const dx = (b.x0 + b.x1) / 2 - (a.x0 + a.x1) / 2;
    if (dx < 2 * mh) continue;
    angles.push(Math.atan2(b.y1 - a.y1, dx) * 180 / Math.PI);
  }
  return angles.length >= 5 ? median(angles) : 0;
}

function rotate(words: OcrWord[], deg: number, cx: number, cy: number): OcrWord[] {
  if (!deg) return words;
  const r = -deg * Math.PI / 180; const c = Math.cos(r); const s = Math.sin(r);
  return words.map((w) => {
    const pts = [[w.x0, w.y0], [w.x1, w.y0], [w.x0, w.y1], [w.x1, w.y1]].map(([x, y]) => [cx + (x - cx) * c - (y - cy) * s, cy + (x - cx) * s + (y - cy) * c]);
    return { ...w, x0: Math.min(...pts.map((p) => p[0])), x1: Math.max(...pts.map((p) => p[0])), y0: Math.min(...pts.map((p) => p[1])), y1: Math.max(...pts.map((p) => p[1])) };
  });
}

type Band = { words: OcrWord[]; yc: number; h: number; refused: boolean };
/** Row bands by vertical centre; a word overlapping two bands (>= 25 % of its height each) refuses both. */
function bands(words: OcrWord[]): { bands: Band[]; straddling: number } {
  const out: Band[] = [];
  for (const w of [...words].sort((a, b) => yc(a) - yc(b))) {
    const last = out[out.length - 1];
    if (last && Math.abs(yc(w) - last.yc) <= 0.3 * last.h) { last.words.push(w); last.yc = median(last.words.map(yc)); last.h = median(last.words.map(h)); }
    else out.push({ words: [w], yc: yc(w), h: h(w), refused: false });
  }
  // A word straddles when it vertically overlaps (>= 25 % of the smaller height) words of TWO other bands:
  // its own band and both bands it touches are refused.
  let straddling = 0;
  const bandOf = new Map<OcrWord, Band>();
  for (const b of out) for (const w of b.words) bandOf.set(w, b);
  for (const w of words) {
    const own = bandOf.get(w);
    const hits = out.filter((b) => b !== own && b.words.some((o) => Math.min(w.y1, o.y1) - Math.max(w.y0, o.y0) >= 0.25 * Math.min(h(w), h(o))));
    if (hits.length >= 2) { straddling += 1; [...hits, own].forEach((b) => { if (b) b.refused = true; }); }
  }
  for (const b of out) b.words.sort((a, c) => a.x0 - c.x0);
  return { bands: out, straddling };
}

type Role = 'date' | 'desc' | 'amount' | 'balance';
type HeaderCell = { role: Role; x0: number; x1: number };
const ROLE_WORDS: Record<string, Role> = {
  date: 'date', trans: 'date', posted: 'date', posting: 'date',
  description: 'desc', details: 'desc', particulars: 'desc', transaction: 'desc',
  withdrawals: 'amount', withdrawal: 'amount', debit: 'amount', debits: 'amount', deposits: 'amount', deposit: 'amount',
  credit: 'amount', credits: 'amount', amount: 'amount', charges: 'amount', payments: 'amount',
  balance: 'balance', running: 'balance',
};
const clean = (t: string) => t.toLowerCase().replace(/[^a-z$()]/g, '');

/** A column-header band: header words only, with a date, a description and an amount or balance column. */
function headerCells(b: Band): HeaderCell[] | null {
  const ws = b.words.filter((w) => clean(w.text) !== '' && !/^[$()]+$/.test(clean(w.text)));
  if (ws.length < 3 || !ws.every((w) => ROLE_WORDS[clean(w.text).replace(/[$()]/g, '')] || /^\(\$\)$/.test(w.text))) return null;
  // A header cell is a run of close words of ONE column kind ("Transaction details", "Running balance",
  // "AMOUNT ($)"); a different kind ("Credit" next to "Running balance") starts a new column.
  const roleOf = (w: OcrWord): Role | undefined => ROLE_WORDS[clean(w.text).replace(/[$()]/g, '')];
  const cells: Array<{ words: OcrWord[]; role?: Role }> = [];
  for (const w of b.words) {
    const last = cells[cells.length - 1];
    const r = roleOf(w);
    const sameKind = !r || !last?.role || r === last.role || (last.role === 'desc' && r === 'desc');
    if (last && w.x0 - last.words[last.words.length - 1].x1 < 1.0 * b.h && sameKind) { last.words.push(w); last.role = last.role ?? r; }
    else cells.push({ words: [w], role: r });
  }
  const out: HeaderCell[] = cells.map((c) => {
    const roles = c.words.map((w) => ROLE_WORDS[clean(w.text).replace(/[$()]/g, '')]).filter(Boolean) as Role[];
    const role: Role = roles.includes('balance') ? 'balance' : roles.includes('amount') ? 'amount' : roles.includes('desc') && !roles.every((r) => r === 'date') ? (roles.includes('date') && roles.indexOf('date') === 0 && roles.length === 1 ? 'date' : 'desc') : 'date';
    return { role, x0: Math.min(...c.words.map((w) => w.x0)), x1: Math.max(...c.words.map((w) => w.x1)) };
  });
  if (!out.some((c) => c.role === 'date') || !out.some((c) => c.role === 'desc') || !out.some((c) => c.role === 'amount' || c.role === 'balance')) return null;
  return out;
}

function formatAmount(a: { cents: number; marker: 'neg' | 'cr' | 'dr' | null }): string {
  const s = `${Math.floor(a.cents / 100).toLocaleString('en-US')}.${String(a.cents % 100).padStart(2, '0')}`;
  return a.marker === 'neg' ? `-${s}` : a.marker === 'cr' ? `${s} CR` : a.marker === 'dr' ? `${s} DR` : s;
}

/** One deterministic reconstruction; the caller persists `text` (or Google's block text when it is null). */
export function reconstructRows(pages: OcrPage[]): SpatialResult {
  const counts: SpatialCounts = { pages: pages.length, headerPages: 0, skewRefusedPages: 0, rowsEmitted: 0, rowsRefused: 0, straddlingWords: 0, betweenColumns: 0, correctedAmounts: 0, lowConfidenceDigits: 0 };
  type Entry = string | { dates: string; desc: string[]; amounts: string[] };
  const lines: Entry[] = [];
  for (const page of pages) {
    if (!page.words.length) continue;
    const skew = estimateSkewDeg(page.words);
    if (Math.abs(skew) > SKEW_LIMIT_DEG) {
      counts.skewRefusedPages += 1;
      counts.rowsRefused += page.words.filter((w) => scanDateLine(w.text)).length || 1;
      continue;
    }
    const words = rotate(page.words, skew, page.width / 2, page.height / 2);
    const { bands: bs, straddling } = bands(words);
    counts.straddlingWords += straddling;
    const hi = bs.findIndex((b) => headerCells(b));
    const header = hi >= 0 ? headerCells(bs[hi])! : null;
    if (header) counts.headerPages += 1;
    const mh = median(words.map(h));
    const xMin = header ? Math.min(...header.map((c) => c.x0)) - mh : 0;
    const xMax = header ? Math.max(...header.map((c) => c.x1)) + mh : 0;
    const dateCols = header ? header.filter((c) => c.role === 'date') : [];
    const amountCols = header ? header.filter((c) => c.role === 'amount' || c.role === 'balance') : [];
    const descCol = header ? header.find((c) => c.role === 'desc')! : null;
    let lastRow: { index: number; bandIndex: number } | null = null;

    const plain = (ws: OcrWord[]) => {
      // Outside the table: a band split at wide gaps, one line per segment (labels stay with their own words).
      const segs: OcrWord[][] = [];
      for (const w of ws) { const s = segs[segs.length - 1]; if (s && w.x0 - s[s.length - 1].x1 < 4 * mh) s.push(w); else segs.push([w]); }
      // A label keeps the ONE amount printed right after it on the same band ("Balance forward ... 1,800.00").
      const isFig = (s: OcrWord[]) => s.length >= 1 && parseScanAmount(s.map((w) => w.text).join('')) !== null;
      for (let i = 0; i < segs.length; i++) {
        const label = segs[i].map((w) => w.text).join(' ');
        if (!isFig(segs[i]) && /[a-z]/i.test(label) && !/\d[.,:;]\d{2}/.test(label) && i + 1 < segs.length && isFig(segs[i + 1]) && (i + 2 >= segs.length || !isFig(segs[i + 2]))) {
          // separator-only correction of the value (plan 11 Q3; digits unchanged; counted)
          const a = parseScanAmount(segs[i + 1].map((w) => w.text).join(''))!;
          if (a.corrected) counts.correctedAmounts += 1;
          lines.push(`${label} ${formatAmount(a)}`); i += 1;
        } else lines.push(label);
      }
    };

    bs.forEach((b, bi) => {
      // No recognised header on this page: a date-led band is a row that cannot be reconstructed (refused).
      if (!header && b.words.length && scanDateLine(b.words[0].text)) counts.rowsRefused += 1;
      if (!header || bi <= hi) { plain(b.words); return; }
      // Pure-symbol OCR specks ('*', "'", '-', '.') carry no letter or digit: dropped from rows (never a digit change).
      const inside = b.words.filter((w) => w.x0 >= xMin && w.x1 <= xMax && /[a-z0-9]/i.test(w.text));
      const outside = b.words.filter((w) => !(w.x0 >= xMin && w.x1 <= xMax));
      const textOf = (ws: OcrWord[]) => ws.map((w) => w.text).join(' ');
      const isAmountWord = (w: OcrWord) => /\d[.,:;]\d{2}/.test(w.text);
      const hasDate = inside.some((w, i) => scanDateLine(w.text) || (i + 1 < inside.length && scanDateLine(`${w.text} ${inside[i + 1].text}`)));
      const hasAmount = inside.some(isAmountWord);
      const letters = textOf(inside.filter((w) => !isAmountWord(w)));
      if (!hasDate && !hasAmount) {
        // a wrapped description line directly under the previous row
        if (lastRow && lastRow.bandIndex === bi - 1 && inside.length && descCol && inside.every((w) => w.x0 >= descCol.x0 - mh && w.x1 <= (amountCols[0]?.x0 ?? xMax))) {
          const prev = lines[lastRow.index];
          if (typeof prev !== 'string') prev.desc.push(letters);
          lastRow.bandIndex = bi;
        } else if (inside.length) plain(inside);
        if (outside.length) plain(outside);
        return;
      }
      if (!hasDate) {
        // a summary / total line inside the table area: kept as text, never a row
        if (summaryRole(letters) || /\b(total|balance|subtotal)\b/i.test(letters)) { plain(inside); if (outside.length) plain(outside); return; }
        counts.rowsRefused += 1; if (outside.length) plain(outside); return;
      }
      if (b.refused) { counts.rowsRefused += 1; if (outside.length) plain(outside); return; }
      // Cells by column. Dates: tokens left of the description column; amounts: exactly one amount column each.
      const dateWords = inside.filter((w) => !isAmountWord(w) && descCol && w.x1 <= descCol.x0 + 0.5 * mh);
      const descWords = inside.filter((w) => !isAmountWord(w) && descCol && w.x1 > descCol.x0 + 0.5 * mh && w.x1 <= (amountCols[0]?.x0 ?? xMax) + 0.5 * mh && !/^(CR|DR)$/i.test(w.text));
      const amountByCol = new Map<number, OcrWord[]>();
      let between = false;
      for (const w of inside.filter(isAmountWord)) {
        const hit = amountCols.map((c, i) => ({ i, ov: Math.min(w.x1, c.x1 + 0.5 * mh) - Math.max(w.x0, c.x0 - 0.5 * mh) })).filter((x) => x.ov > 0);
        if (hit.length !== 1) { between = true; continue; }
        amountByCol.set(hit[0].i, [...(amountByCol.get(hit[0].i) || []), w]);
      }
      // A digit-bearing word inside the amount columns that is not a readable amount ("-716.8.1"): the row's
      // amount is unreadable → the row is refused (never emitted without it).
      const amountZone = (w: OcrWord) => amountCols.some((c) => Math.min(w.x1, c.x1 + 0.5 * mh) - Math.max(w.x0, c.x0 - 0.5 * mh) > 0);
      if (inside.some((w) => !isAmountWord(w) && /\d/.test(w.text) && amountZone(w))) { counts.rowsRefused += 1; if (outside.length) plain(outside); return; }
      const datesText = textOf(dateWords);
      const dl = scanDateLine(datesText);
      if (between) { counts.betweenColumns += 1; counts.rowsRefused += 1; if (outside.length) plain(outside); return; }
      if (!dl || dl.length !== dateCols.length || !/[a-z]/i.test(textOf(descWords)) || amountByCol.size === 0) { counts.rowsRefused += 1; if (outside.length) plain(outside); return; }
      const cells: string[] = [];
      let bad = false;
      amountCols.forEach((_, i) => {
        const ws = amountByCol.get(i);
        if (!ws) return;
        // "CR" / "DR" printed right after the amount belongs to it
        const suffix = inside.find((w) => /^(CR|DR)$/i.test(w.text) && w.x0 >= ws[ws.length - 1].x1 && w.x0 - ws[ws.length - 1].x1 < 1.5 * mh);
        const a = parseScanAmount(`${ws.map((w) => w.text).join('')}${suffix ? ` ${suffix.text}` : ''}`);
        if (!a) { bad = true; return; }
        if (a.corrected) counts.correctedAmounts += 1;
        if (ws.some((w) => w.digitConf !== null && w.digitConf < LOW_DIGIT_CONFIDENCE)) counts.lowConfidenceDigits += 1;
        cells.push(formatAmount(a));
      });
      if (bad) { counts.rowsRefused += 1; if (outside.length) plain(outside); return; }
      counts.rowsEmitted += 1;
      // Stray punctuation at the ends of the description cell ("INTEREST PAID-", "*POS") is trimmed so it can never
      // read as a sign on the amount that follows; letters and digits are untouched.
      const trimPunct = (t: string) => t.replace(/^[^a-z0-9]+|[^a-z0-9]+$/gi, '');
      lines.push({ dates: datesText, desc: [trimPunct(textOf(descWords.map((w) => ({ ...w, text: trimPunct(w.text) })).filter((w) => w.text)))], amounts: cells });
      lastRow = { index: lines.length - 1, bandIndex: bi };
      if (outside.length) plain(outside);
    });
  }
  const text = lines.map((l) => (typeof l === 'string' ? l : `${l.dates} ${l.desc.join(' ')} ${l.amounts.join(' ')}`).replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
  const candidates = counts.rowsEmitted + counts.rowsRefused;
  const fallbackReason = counts.rowsEmitted === 0 ? 'no_rows' : counts.rowsRefused / candidates > REFUSED_LIMIT ? 'too_many_refused' : null;
  return { text: fallbackReason ? null : text, version: SPATIAL_ROWS_VERSION, counts, fallbackReason };
}
