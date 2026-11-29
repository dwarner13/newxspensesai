/**
 * Owner GO "BYTE SPATIAL OCR VERIFICATION" (design section 11; Prime HQ + AI Architecture HQ conditions).
 * Spatial row reconstruction from Google Vision word boxes. Synthetic layouts only.
 */
import { createHash } from 'crypto';
import { describe, expect, it } from 'vitest';
import { reconstructRows, visionPages, SPATIAL_ROWS_CHANNEL, SPATIAL_ROWS_VERSION, type OcrPage, type OcrWord } from '../_shared/spatialRows';
import { matchTransactions } from '../_shared/transactionMatch';
import {
  INDEPENDENT_TEXT_CHANNELS, SPATIAL_ROWS_TEXT_CHANNEL, documentSealValid, independentTextChannel, signDocumentEvidence, withAuthoritativeRun,
} from '../_shared/importReadiness';

const H = 24; // word height (px)
const CW = 11; // character width (px)
/** Words of one printed line at y; each cell [text, x] is split into words. */
function line(y: number, cells: Array<[string, number]>, opts: { dy?: (x: number) => number } = {}): OcrWord[] {
  const out: OcrWord[] = [];
  for (const [text, x0] of cells) {
    let x = x0;
    for (const part of text.split(' ')) {
      if (part) { const dy = opts.dy?.(x) ?? 0; out.push({ text: part, x0: x, x1: x + part.length * CW, y0: y + dy, y1: y + dy + H, conf: 0.99, digitConf: 0.99 }); }
      x += (part.length + 1) * CW;
    }
  }
  return out;
}
const right = (text: string, xr: number): [string, number] => [text, xr - text.length * CW];
const page = (words: OcrWord[]): OcrPage => ({ width: 2550, height: 3300, words });

// A deposit statement: Date | Description | Withdrawals | Deposits | Balance (right-aligned figures).
const HEADER = (y: number) => line(y, [['Date', 150], ['Transaction details', 450], right('Withdrawals', 1700), right('Deposits', 2000), right('Balance', 2300)]);
type Tx = { date: string; desc: string; out?: string; in?: string; bal?: string };
const TX: Tx[] = [
  { date: '2031-04-02', desc: 'PAYROLL DEPOSIT ACME', in: '1,200.00', bal: '1,700.00' },
  { date: '2031-04-04', desc: 'POS ORCHARD MARKET', out: '45.12', bal: '1,654.88' },
  { date: '2031-04-06', desc: 'POS BLUEFIN FUEL', out: '60.33', bal: '1,594.55' },
  { date: '2031-04-09', desc: 'POS CEDAR CAFE', out: '12.75', bal: '1,581.80' },
  { date: '2031-04-12', desc: 'POS GLACIER TELECOM', out: '88.90', bal: '1,492.90' },
];
const rowWords = (t: Tx, y: number) => line(y, [[t.date, 150], [t.desc, 450], ...(t.out ? [right(t.out, 1700)] : []), ...(t.in ? [right(t.in, 2000)] : []), ...(t.bal ? [right(t.bal, 2300)] : [])]);
function depositPage(tx: Tx[] = TX, extra: (y0: number) => OcrWord[] = () => []): OcrPage {
  const words = [
    ...line(100, [['SYNTH BANK', 150]]), ...line(140, [['Everyday Chequing Account', 150]]),
    ...line(200, [['Opening balance', 150], right('500.00', 900)]),
    ...HEADER(300),
  ];
  tx.forEach((t, i) => words.push(...rowWords(t, 360 + i * 50)));
  words.push(...extra(360 + tx.length * 50));
  return page(words);
}
const depRows = (tx: Tx[] = TX) => tx.map((t) => ({ date: t.date, merchant: t.desc, amount: t.out ? -Number(t.out.replace(/,/g, '')) : Number(String(t.in).replace(/,/g, '')), type: t.out ? 'Purchase' : 'Credit' }));
const e4 = (rows: object[], text: string | null, accountClass: 'deposit' | 'owed', textChannel: string | null = SPATIAL_ROWS_CHANNEL) =>
  matchTransactions({ rows, statementText: String(text ?? ''), rowsSource: 'claude_vision', accountClass, textChannel });

describe('spatial rows: reconstruction from Google geometry only', () => {
  it('rebuilds one line per printed row; E4 passes one-to-one with direction from the running balance', () => {
    const r = reconstructRows([depositPage()]);
    expect(r.fallbackReason).toBeNull();
    expect(r.version).toBe(SPATIAL_ROWS_VERSION);
    expect(r.counts).toMatchObject({ rowsEmitted: 5, rowsRefused: 0, headerPages: 1 });
    expect(r.text).toContain('2031-04-04 POS ORCHARD MARKET 45.12 1,654.88');
    expect(r.text).toContain('Opening balance 500.00');
    expect(e4(depRows(), r.text, 'deposit')).toMatchObject({ status: 'pass', matched: 5 });
  });
  it('is independent of Google block order and takes ONLY the pages (never Claude rows or match results)', () => {
    const p = depositPage();
    const shuffled = { ...p, words: [...p.words].reverse() };
    expect(reconstructRows([shuffled]).text).toBe(reconstructRows([p]).text);
    expect(reconstructRows.length).toBe(1);
  });
  it('a skewed page (> 1.5°) is refused, never guessed → Google block text is kept', () => {
    const p = depositPage();
    const rad = 2.5 * Math.PI / 180;
    const skewed = { ...p, words: p.words.map((w) => ({ ...w, y0: w.y0 + w.x0 * Math.tan(rad), y1: w.y1 + w.x0 * Math.tan(rad) })) };
    const r = reconstructRows([skewed]);
    expect(r.counts.skewRefusedPages).toBe(1);
    expect(r.text).toBeNull();
    expect(r.fallbackReason).toBe('no_rows');
  });
  it('a small scan skew (0.35°) is corrected and rows still rebuild', () => {
    const p = depositPage();
    const rad = 0.35 * Math.PI / 180;
    const skewed = { ...p, words: p.words.map((w) => ({ ...w, y0: w.y0 + w.x0 * Math.tan(rad), y1: w.y1 + w.x0 * Math.tan(rad) })) };
    expect(e4(depRows(), reconstructRows([skewed]).text, 'deposit').status).toBe('pass');
  });
  it('a side-by-side panel beside the transactions never merges into a row', () => {
    const p = depositPage();
    p.words.push(...line(410, [['Rewards 2,500.00', 2400]]), ...line(460, [['Branch hours', 2400]]));
    const r = reconstructRows([p]);
    expect(r.text).toContain('2031-04-04 POS ORCHARD MARKET 45.12 1,654.88');
    expect(r.text).not.toMatch(/ORCHARD MARKET[^\n]*Rewards/);
    expect(e4(depRows(), r.text, 'deposit').status).toBe('pass');
  });
  it('a multi-line description binds only to the row directly above it', () => {
    const p = depositPage(TX.slice(0, 2), () => []);
    p.words.push(...line(385, [['REF 00412 TRANSFER', 450]]));
    const r = reconstructRows([p]);
    expect(r.text).toContain('PAYROLL DEPOSIT ACME REF 00412 TRANSFER 1,200.00 1,700.00');
    expect(e4(depRows(TX.slice(0, 2)), r.text, 'deposit').status).toBe('pass');
  });
  it('a row straddling a page break is refused on both pages (pages are never joined)', () => {
    const p1 = depositPage(TX.slice(0, 3), (y) => line(y, [['2031-04-09', 150], ['POS CEDAR CAFE', 450]]));
    const p2 = page([...HEADER(300), ...line(360, [right('12.75', 1700), right('1,581.80', 2300)]), ...rowWords(TX[4], 410)]);
    const r = reconstructRows([p1, p2]);
    expect(r.counts.rowsRefused).toBe(2);
    // 2 of 6 candidate rows refused (> 25 %) → Google's block text is kept; the halves were never joined either way.
    expect(r.fallbackReason).toBe('too_many_refused');
    expect(String(r.text ?? '')).not.toMatch(/CEDAR CAFE[^\n]*12\.75/);
  });
  it('a header absent on page 2 → no columns → that page gives no rows', () => {
    const p2 = page(TX.map((t, i) => rowWords(t, 300 + i * 50)).flat());
    const r = reconstructRows([page([...HEADER(300), ...rowWords(TX[0], 360)]), p2]);
    expect(r.counts.headerPages).toBe(1);
    expect(r.counts.rowsEmitted).toBe(1);
    expect(r.text).toBeNull(); // most rows unconstructed → Google block text is kept
  });
  it('an amount between two columns refuses its row; a straddling word refuses both rows; an unreadable amount refuses its row', () => {
    const between = depositPage(TX, () => []);
    between.words.push(...rowWords({ date: '2031-04-14', desc: 'POS LANTERN BOOKS' }, 610), ...line(610, [right('19.99', 1850)]));
    expect(reconstructRows([between]).counts.betweenColumns).toBe(1);
    const strad = depositPage();
    strad.words.push({ text: 'X', x0: 900, x1: 911, y0: 372, y1: 422, conf: 0.9, digitConf: null });
    expect(reconstructRows([strad]).counts.straddlingWords).toBe(1);
    const bad = depositPage(TX.slice(0, 4), (y) => line(y, [['2031-04-12', 150], ['POS GLACIER TELECOM', 450], right('-88.9.0', 1700), right('1,492.90', 2300)]));
    const rb = reconstructRows([bad]);
    expect(rb.counts.rowsRefused).toBe(1);
    expect(rb.text).not.toMatch(/GLACIER/);
  });
  it('more than 25 % of rows refused → no rows text (the caller keeps Google block text, never a mix)', () => {
    const p = depositPage(TX.slice(0, 2), (y) => [
      ...line(y, [['2031-04-06', 150], ['POS BLUEFIN FUEL', 450], right('-60.3.3', 1700)]),
      ...line(y + 50, [['2031-04-09', 150], ['POS CEDAR CAFE', 450], right('-12.7.5', 1700)]),
    ]);
    const r = reconstructRows([p]);
    expect(r.fallbackReason).toBe('too_many_refused');
    expect(r.text).toBeNull();
  });
});

describe('spatial rows: Google Vision response formats', () => {
  it('pixel vertices, normalizedVertices (PDF) and omitted zero coordinates are all read', () => {
    const word = (t: string, vs: object) => ({ boundingBox: vs, confidence: 0.98, symbols: t.split('').map((c) => ({ text: c, confidence: 0.97 })) });
    const ann = {
      pages: [
        { width: 1000, height: 2000, blocks: [{ paragraphs: [{ words: [word('A1', { vertices: [{}, { x: 20 }, { x: 20, y: 10 }, { y: 10 }] })] }] }] },
        { width: 1000, height: 2000, blocks: [{ paragraphs: [{ words: [word('B2', { normalizedVertices: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.1 }, { x: 0.2, y: 0.2 }, { x: 0.1, y: 0.2 }] })] }] }] },
      ],
    };
    const p = visionPages(ann);
    expect(p[0].words[0]).toMatchObject({ text: 'A1', x0: 0, y0: 0, x1: 20, y1: 10, digitConf: 0.97 });
    expect(p[1].words[0]).toMatchObject({ text: 'B2', x0: 100, x1: 200, y0: 200, y1: 400 });
    expect(visionPages(null)).toEqual([]);
  });
});

describe('spatial rows: card with two date columns (joint Q4a: one column per statement)', () => {
  const CARD = [
    { t: 'MAR 01', p: 'MAR 02', d: 'NORTHWIND GROCERS', a: '49.79', iso: '2031-03-01', piso: '2031-03-02', credit: false },
    { t: 'MAR 03', p: 'MAR 04', d: 'BLUEFIN FUEL', a: '53.92', iso: '2031-03-03', piso: '2031-03-04', credit: false },
    { t: 'MAR 05', p: 'MAR 06', d: 'REFUND PINECREST PHARMACY', a: '-25.10', iso: '2031-03-05', piso: '2031-03-06', credit: true },
    { t: 'MAR 07', p: 'MAR 08', d: 'SUMMIT HARDWARE', a: '58.33', iso: '2031-03-07', piso: '2031-03-08', credit: false },
    { t: 'MAR 10', p: 'MAR 11', d: 'PAYMENT RECEIVED THANK YOU', a: '-300.00', iso: '2031-03-10', piso: '2031-03-11', credit: true },
  ];
  // The header printed over two lines: "TRANS POSTED DESCRIPTION AMOUNT ($)" then "DATE DATE".
  const cardPage = () => page([
    ...line(100, [['SYNTH REWARDS MASTERCARD', 150]]),
    ...line(300, [['TRANS', 150], ['POSTED', 400], ['DESCRIPTION', 650], right('AMOUNT ($)', 2300)]),
    ...line(330, [['DATE', 150], ['DATE', 400]]),
    ...CARD.flatMap((c, i) => line(400 + i * 50, [[c.t, 150], [c.p, 400], [c.d, 650], right(c.a, 2300)])),
  ]);
  const rows = (dateOf: (c: (typeof CARD)[number]) => string = (c) => c.iso) => CARD.map((c) => ({ date: dateOf(c), merchant: c.d, amount: -Number(c.a.replace('-', '')), type: c.credit ? 'Credit' : 'Purchase' }));
  it('a header split over two lines is still the header; rows rebuild with both dates; E4 uses ONE column', () => {
    const r = reconstructRows([cardPage()]);
    expect(r.text).toContain('MAR 01 MAR 02 NORTHWIND GROCERS 49.79');
    const m = e4(rows(), r.text, 'owed');
    expect(m.status).not.toBe('unavailable');
    expect(m.matched + m.directionUnconfirmed).toBe(CARD.length);
  });
  it('a row carrying its POSTED date while the statement column is the transaction date → not matched (spatial rows only)', () => {
    const text = reconstructRows([cardPage()]).text;
    const mixed = rows((c) => (c.d === 'SUMMIT HARDWARE' ? c.piso : c.iso));
    const m = e4(mixed, text, 'owed');
    expect(m.matched + m.directionUnconfirmed).toBe(CARD.length - 1);
    // Option B applies on EVERY text path: the plain path no longer accepts either printed date.
    const plain = e4(mixed, text, 'owed', 'google_vision_ocr');
    expect(plain.matched + plain.directionUnconfirmed).toBe(CARD.length - 1);
  });
  it('OWNER REGRESSION (Option B): clean spatial OCR, Claude uses POSTING dates for EVERY row → E4 FAIL; transaction dates → not failed by dates', () => {
    const text = reconstructRows([cardPage()]).text;
    const posted = e4(rows((c) => c.piso), text, 'owed');
    expect(posted.status).toBe('fail');
    expect(posted.matched + posted.directionUnconfirmed).toBe(0);
    expect(posted.dateBasis).toBe('transaction');
    const tx = e4(rows(), text, 'owed');
    expect(tx.matched + tx.directionUnconfirmed).toBe(CARD.length);
  });
  it('the mw-card-scan-blind pattern on spatial rows: amounts read one row off → E4 FAIL (held)', () => {
    const good = rows();
    const shifted = good.map((r, i) => ({ ...r, amount: good[(i + 1) % good.length].amount }));
    expect(e4(shifted, reconstructRows([cardPage()]).text, 'owed').status).toBe('fail');
  });
});

describe('spatial rows: running-balance layouts (full / partial / daily)', () => {
  it('FULL balance on every row → pass; PARTIAL (balance on some rows) → fail; DAILY (balance once per day) → fail', () => {
    expect(e4(depRows(), reconstructRows([depositPage()]).text, 'deposit').status).toBe('pass');
    const partial = TX.map((t, i) => (i % 2 ? { ...t, bal: undefined } : t));
    expect(e4(depRows(partial), reconstructRows([depositPage(partial)]).text, 'deposit').status).toBe('fail');
    const daily: Tx[] = [
      { date: '2031-04-04', desc: 'POS ORCHARD MARKET', out: '45.12' }, { date: '2031-04-04', desc: 'POS BLUEFIN FUEL', out: '60.33', bal: '394.55' },
      { date: '2031-04-06', desc: 'POS CEDAR CAFE', out: '12.75' }, { date: '2031-04-06', desc: 'POS GLACIER TELECOM', out: '88.90', bal: '292.90' },
    ];
    expect(e4(depRows(daily), reconstructRows([depositPage(daily)]).text, 'deposit').status).toBe('fail');
  });
});

describe('spatial rows: provenance and trust (owner: outside the allowlist until measured acceptance)', () => {
  const secret = 'x'.repeat(40);
  it('the reconstruction version is signed; older seals without it still verify; changing it breaks the seal', () => {
    const prev = process.env.INTERNAL_JOB_SIGNING_SECRET;
    process.env.INTERNAL_JOB_SIGNING_SECRET = secret;
    try {
      const DOC = '11111111-1111-4111-8111-111111111111'; const USER = '22222222-2222-4222-8222-222222222222';
      const cov = { pagesTotal: 1, pagesRead: 1, truncated: false, earlyStopped: false, earlyStopReason: null, incomplete: false, reason: null };
      const asStored = (seal: ReturnType<typeof signDocumentEvidence>) => withAuthoritativeRun({ pageCoverage: cov, docSeal: seal }, {
        document_id: DOC, user_id: USER, run_id: String(seal!.runId), doc_seal_sig_hash: createHash('sha256').update(seal!.sig).digest('hex'),
      });
      const rowsSeal = signDocumentEvidence(DOC, USER, 'text', cov, 'run-1', SPATIAL_ROWS_TEXT_CHANNEL, SPATIAL_ROWS_VERSION)!;
      expect(rowsSeal.readingVersion).toBe(SPATIAL_ROWS_VERSION);
      expect(documentSealValid(DOC, USER, asStored(rowsSeal))).toBe(true);
      expect(documentSealValid(DOC, USER, asStored({ ...rowsSeal, readingVersion: 'spatial-rows/v0' }))).toBe(false);
      const oldSeal = signDocumentEvidence(DOC, USER, 'text', cov, 'run-2', 'google_vision_ocr')!;
      expect('readingVersion' in oldSeal).toBe(false);
      expect(documentSealValid(DOC, USER, asStored(oldSeal))).toBe(true);
      // ACTIVATION (owner approval pending): spatial rows are an independent channel under a valid seal; google_vision_ocr still is.
      expect(independentTextChannel(DOC, USER, asStored(rowsSeal))).toBe(SPATIAL_ROWS_TEXT_CHANNEL);
      expect(independentTextChannel(DOC, USER, asStored(oldSeal))).toBe('google_vision_ocr');
      // a tampered reconstruction version breaks the seal → not independent
      expect(independentTextChannel(DOC, USER, asStored({ ...rowsSeal, readingVersion: 'spatial-rows/v0' }))).toBeNull();
      // Arch HQ pin: only the MEASURED version is trusted. A validly signed v2, or no version at all → not independent.
      const v2Seal = signDocumentEvidence(DOC, USER, 'text', cov, 'run-3', SPATIAL_ROWS_TEXT_CHANNEL, 'spatial-rows/v2')!;
      expect(documentSealValid(DOC, USER, asStored(v2Seal))).toBe(true);
      expect(independentTextChannel(DOC, USER, asStored(v2Seal))).toBeNull();
      const noVersion = signDocumentEvidence(DOC, USER, 'text', cov, 'run-4', SPATIAL_ROWS_TEXT_CHANNEL)!;
      expect(documentSealValid(DOC, USER, asStored(noVersion))).toBe(true);
      expect(independentTextChannel(DOC, USER, asStored(noVersion))).toBeNull();
      expect(SPATIAL_ROWS_VERSION).toBe('spatial-rows/v1'); // a bump here needs its own measured run and decision
    } finally {
      if (prev === undefined) delete process.env.INTERNAL_JOB_SIGNING_SECRET; else process.env.INTERNAL_JOB_SIGNING_SECRET = prev;
    }
  });
  it('the allowlist: no tesseract (browser output); google_vision_rows ONLY via this activation commit', () => {
    expect([...INDEPENDENT_TEXT_CHANNELS].sort()).toEqual(['embedded_pdf_text', 'google_vision_ocr', 'google_vision_rows']);
    expect(SPATIAL_ROWS_TEXT_CHANNEL).toBe(SPATIAL_ROWS_CHANNEL);
  });
});
