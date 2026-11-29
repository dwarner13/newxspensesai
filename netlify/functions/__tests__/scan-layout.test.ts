/**
 * Plan 11: scanned statements read one cell per line (joint Prime HQ + AI Architecture HQ answers Q1-Q4).
 * Synthetic layouts only (generic merchants, invented amounts).
 */
import { describe, expect, it } from 'vitest';
import { parseScanAmount, readScan, scanDateLine } from '../_shared/scanLayout';
import { readPrintedTotalsWithScan, readScanPairedTotals } from '../_shared/universalTotalsReader';
import { matchTransactions } from '../_shared/transactionMatch';

const NL = String.fromCharCode(10);
type Tx = { date: string; desc: string; amount: number }; // amount: negative = money out (deposit) / a charge (card: see rows())
const money = (c: number) => (Math.abs(c) / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

const DEP_TX: Tx[] = [
  { date: '2031-04-02', desc: 'PAYROLL DEPOSIT ACME', amount: 120000 },
  { date: '2031-04-04', desc: 'POS ORCHARD MARKET', amount: -4512 },
  { date: '2031-04-06', desc: 'POS BLUEFIN FUEL', amount: -6033 },
  { date: '2031-04-09', desc: 'POS CEDAR CAFE', amount: -1275 },
  { date: '2031-04-12', desc: 'POS GLACIER TELECOM', amount: -8890 },
  { date: '2031-04-15', desc: 'TRANSFER FROM SAVINGS', amount: 25000 },
];
const OPEN = 50000;

/** A deposit scan: summary labels then values (positional run), then one cell per line. */
function depositScan(opts: { tx?: Tx[]; balanceOn?: (i: number) => boolean; summary?: (v: number[]) => number[]; labels?: string[]; extraValue?: boolean; dropValue?: boolean; noClass?: boolean; closingOverride?: number } = {}) {
  const tx = opts.tx ?? DEP_TX;
  let bal = OPEN;
  const out = tx.filter((t) => t.amount < 0).reduce((s, t) => s - t.amount, 0);
  const inn = tx.filter((t) => t.amount > 0).reduce((s, t) => s + t.amount, 0);
  const close = OPEN - out + inn;
  let vals = [OPEN, out, inn, opts.closingOverride ?? close];
  if (opts.summary) vals = opts.summary(vals);
  if (opts.extraValue) vals = [...vals, 1234];
  if (opts.dropValue) vals = vals.slice(0, 3);
  const lines = [
    'SYNTH BANK', opts.noClass ? 'Statement' : 'Everyday Chequing Account', 'Statement period 2031-04-01 to 2031-04-30',
    ...(opts.labels ?? ['Opening balance', 'Total withdrawals', 'Total deposits', 'Closing balance']),
    'Date', 'Description',
    ...vals.map(money),
    'Withdrawals', 'Deposits', 'Balance',
  ];
  tx.forEach((t, i) => {
    bal += t.amount;
    lines.push(t.date, t.desc, money(t.amount));
    if (!opts.balanceOn || opts.balanceOn(i)) lines.push(money(bal));
  });
  return lines.join(NL);
}
const depRows = (tx: Tx[] = DEP_TX) => tx.map((t) => ({ date: t.date, merchant: t.desc, amount: t.amount / 100, type: t.amount < 0 ? 'Purchase' : 'Credit' }));

// A card scan: two date columns (trans + posted), credits printed with '-', purchases unmarked.
const CARD_TX = [
  { trans: 'APR 02', posted: 'APR 03', md: '04-02', pmd: '04-03', desc: 'NORTHWIND GROCERS', cents: 4979, credit: false },
  { trans: 'APR 04', posted: 'APR 05', md: '04-04', pmd: '04-05', desc: 'BLUEFIN FUEL', cents: 5392, credit: false },
  { trans: 'APR 06', posted: 'APR 07', md: '04-06', pmd: '04-07', desc: 'REFUND PINECREST PHARMACY', cents: 2510, credit: true },
  { trans: 'APR 08', posted: 'APR 09', md: '04-08', pmd: '04-09', desc: 'SUMMIT HARDWARE', cents: 5833, credit: false },
  { trans: 'APR 10', posted: 'APR 11', md: '04-10', pmd: '04-11', desc: 'PAYMENT RECEIVED THANK YOU', cents: 30000, credit: true },
  { trans: 'APR 12', posted: 'APR 13', md: '04-12', pmd: '04-13', desc: 'MERIDIAN CINEMA', cents: 10248, credit: false },
];
function cardScan(opts: { marks?: boolean; oneLineDates?: boolean } = {}) {
  const prev = 30000;
  const purch = CARD_TX.filter((t) => !t.credit).reduce((s, t) => s + t.cents, 0);
  const cred = CARD_TX.filter((t) => t.credit).reduce((s, t) => s + t.cents, 0);
  const lines = ['SYNTH REWARDS MASTERCARD', 'Previous balance', 'Payments & credits', `$${money(prev)}`, `-$${money(cred)}`, 'Purchases & debits', `$${money(purch)}`, 'NEW BALANCE', `$${money(prev + purch - cred)}`, 'TRANS', 'POSTED', 'DESCRIPTION', 'AMOUNT ($)'];
  for (const t of CARD_TX) {
    if (opts.oneLineDates) lines.push(`${t.trans} ${t.posted}`); else lines.push(t.trans, t.posted);
    lines.push(t.desc, `${t.credit && opts.marks !== false ? '-' : ''}${money(t.cents)}`);
  }
  return lines.join(NL);
}
const cardRows = (dateOf: (t: (typeof CARD_TX)[number]) => string = (t) => t.md) => CARD_TX.map((t) => ({
  date: `2031-${dateOf(t)}`, merchant: t.desc, amount: -t.cents / 100, type: t.credit ? (t.desc.startsWith('PAYMENT') ? 'Payment' : 'Credit') : 'Purchase',
}));
const e4 = (rows: object[], text: string, accountClass: 'deposit' | 'owed') => matchTransactions({ rows, statementText: text, rowsSource: 'claude_vision', accountClass });

describe('plan 11 Q3: separator confusion only, never a digit change', () => {
  it('reads separator-confused amounts and one stray separator; refuses invalid grouping and dash noise', () => {
    expect(parseScanAmount('1,800:00')).toMatchObject({ cents: 180000, corrected: true });
    expect(parseScanAmount('2,193,47')).toMatchObject({ cents: 219347, corrected: true });
    expect(parseScanAmount('1;070.12')).toMatchObject({ cents: 107012, corrected: true });
    expect(parseScanAmount('49.79.')).toMatchObject({ cents: 4979, corrected: true });
    expect(parseScanAmount('.58.17')).toMatchObject({ cents: 5817, corrected: true });
    expect(parseScanAmount('-$428.77')).toMatchObject({ cents: 42877, marker: 'neg', corrected: false });
    expect(parseScanAmount('978.52')).toMatchObject({ cents: 97852, corrected: false });
    for (const bad of ['- 2,172.31', '-716.8.1', '2,19,347.00', '1,234.5', '..58.17', '1.234,567.00', '(12.00']) expect(parseScanAmount(bad), bad).toBeNull();
  });
  it('date lines: one or two dates, stray dashes ignored; text with a date is not a date line', () => {
    expect(scanDateLine('MAR 01 MAR 02')).toHaveLength(2);
    expect(scanDateLine('- MAR 13')).toHaveLength(1);
    expect(scanDateLine('2026-03-07-')).toHaveLength(1);
    expect(scanDateLine('01 Mar 2026')).toHaveLength(1);
    expect(scanDateLine('From 01 Mar 2026 to 31 Mar 2026')).toBeNull();
    // an amount cell is never a date ("25.10" is not 25 October); a dotted date needs its year
    expect(scanDateLine('-25.10')).toBeNull();
    expect(scanDateLine('25.10')).toBeNull();
    expect(scanDateLine('25.10.2031')).toHaveLength(1);
  });
});

describe('plan 11 layouts: full / partial / daily running balance', () => {
  it('FULL running balance: layout decided, totals paired by position (anchored), every row matched with direction from continuity', () => {
    const text = depositScan();
    const s = readScan(text);
    expect(s.layout).toBe('running_balance');
    expect(s.totals).toMatchObject({ opening: OPEN, pairingMethod: 'positional_run', accountClass: 'deposit' });
    expect(readPrintedTotalsWithScan(text)).toMatchObject({ pairingMethod: 'positional_run', totalDeducted: 207.10, totalAdded: 1450 });
    const r = e4(depRows(), text, 'deposit');
    expect(r).toMatchObject({ status: 'pass', matched: DEP_TX.length });
    expect(r.scan).toMatchObject({ layout: 'running_balance', totalsPaired: true, mergedBlocks: 0 });
  });
  it('PARTIAL running balance (some blocks print a balance) → single_amount; two-amount blocks give no candidate → FAIL (held), never unavailable', () => {
    const text = depositScan({ balanceOn: (i) => i % 3 === 0 });
    expect(readScan(text).layout).toBe('single_amount');
    const r = e4(depRows(), text, 'deposit');
    expect(r.status).toBe('fail');
    expect(r.scan?.layout).toBe('single_amount');
  });
  it('DAILY balance (several rows under one date, balance at day end) → merged blocks → FAIL, never unavailable', () => {
    const lines = ['Everyday Chequing Account', '2031-04-02', 'POS ORCHARD MARKET', '45.12', 'POS BLUEFIN FUEL', '60.33', '394.55', '2031-04-03', 'POS CEDAR CAFE', '12.75', 'POS GLACIER TELECOM', '88.90', '292.90', '2031-04-04', 'PAYROLL DEPOSIT ACME', '100.00', 'POS LANTERN BOOKS', '10.00', '382.90'];
    const rows = [
      { date: '2031-04-02', merchant: 'POS ORCHARD MARKET', amount: -45.12, type: 'Purchase' }, { date: '2031-04-02', merchant: 'POS BLUEFIN FUEL', amount: -60.33, type: 'Purchase' },
      { date: '2031-04-03', merchant: 'POS CEDAR CAFE', amount: -12.75, type: 'Purchase' }, { date: '2031-04-03', merchant: 'POS GLACIER TELECOM', amount: -88.9, type: 'Purchase' },
    ];
    const r = e4(rows, lines.join(NL), 'deposit');
    expect(r.status).toBe('fail');
    expect(r.matched).toBe(0);
    expect(r.scan?.mergedBlocks).toBe(3);
  });
  it('a continuity break between two adjacent blocks → not running_balance', () => {
    const text = depositScan().replace(money(OPEN + 120000 - 4512), money(OPEN + 120000 - 4512 + 100));
    expect(readScan(text).layout).toBe('single_amount');
  });
});

describe('plan 11 Q1: summary totals by position (identity, account class, uniqueness, anchors)', () => {
  it('swapped out / in values on a deposit statement (the owed-identity trap) → no total', () => {
    expect(readScan(depositScan({ summary: (v) => [v[0], v[2], v[1], v[3]] })).totals).toBeNull();
  });
  it('swapped opening / closing → no total; N−1 values or an extra value → no total', () => {
    expect(readScan(depositScan({ summary: (v) => [v[3], v[1], v[2], v[0]] })).totals).toBeNull();
    expect(readScan(depositScan({ dropValue: true })).totals).toBeNull();
    expect(readScan(depositScan({ extraValue: true })).totals).toBeNull();
  });
  it('a digit change in a value → the identity fails → no total; an unknown account class → no total', () => {
    expect(readScan(depositScan({ summary: (v) => [v[0] + 900, v[1], v[2], v[3]] })).totals).toBeNull();
    expect(readScan(depositScan({ noClass: true })).totals).toBeNull();
    // A merchant name in the table never decides the class (TRANSFER FROM SAVINGS is a row, not the header).
    expect(depositScan({ noClass: true })).toMatch(/TRANSFER FROM SAVINGS/);
  });
  it('out == in → ambiguous → no total', () => {
    const tx: Tx[] = [{ date: '2031-04-02', desc: 'PAYROLL DEPOSIT ACME', amount: 5000 }, { date: '2031-04-03', desc: 'POS ORCHARD MARKET', amount: -5000 }, { date: '2031-04-05', desc: 'POS CEDAR CAFE', amount: -1000 }, { date: '2031-04-06', desc: 'REFUND CEDAR CAFE', amount: 1000 }];
    expect(readScan(depositScan({ tx })).totals).toBeNull();
  });
  it('running-balance anchor: a closing that is not the last block balance → no total (even when the identity holds)', () => {
    const shifted = depositScan({ summary: (v) => [v[0] + 500, v[1], v[2], v[3] + 500] });
    expect(readScan(shifted).layout).toBe('running_balance');
    expect(readScan(shifted).totals).toBeNull();
  });
  it('a summary inside the transaction area (date lines on both sides) → no total', () => {
    const t = depositScan();
    const lines = t.split(NL);
    const at = lines.indexOf('2031-04-09');
    const moved = [...lines.slice(0, 3), ...lines.slice(13, at), ...lines.slice(3, 13), ...lines.slice(at)].join(NL);
    expect(readScanPairedTotals(moved)).toBeNull();
  });
});

describe('plan 11 Q4: card scans (two date columns, single-marker convention)', () => {
  it('two date columns (TRANS + POSTED), one line or two; the convention with paired totals → pass on the transaction column', () => {
    for (const oneLineDates of [false, true]) {
      const text = cardScan({ oneLineDates });
      const s = readScan(text);
      expect(s.dateColumns).toBe(2);
      expect(s.totals).toMatchObject({ accountClass: 'owed' });
      expect(s.unmarkedMeans).toBe('out');
      const r = e4(cardRows(), text, 'owed');
      expect(r, String(oneLineDates)).toMatchObject({ status: 'pass', matched: CARD_TX.length });
      expect(r.scan).toMatchObject({ dateColumns: 2, dateColumnUsed: 0, markerConvention: true });
    }
  });
  it('one date column per statement: a row carrying its POSTED date → fail (the transaction column is required)', () => {
    const rows = cardRows((t) => (t.desc === 'SUMMIT HARDWARE' ? t.pmd : t.md));
    const r = e4(rows, cardScan(), 'owed');
    expect(r.status).toBe('fail');
    expect(r.matched).toBe(CARD_TX.length - 1);
  });
  it('OWNER REGRESSION (Option B): clean scan, Claude uses POSTING dates for EVERY row → E4 FAIL; never chosen by matches', () => {
    const r = e4(cardRows((t) => t.pmd), cardScan(), 'owed');
    expect(r.status).toBe('fail');
    expect(r.matched).toBe(0);
    expect(r.dateBasis).toBe('transaction');
    expect(r.scan?.dateColumnUsed).toBe(0);
  });
  it('the column follows the header order: POSTED printed before TRANS → the transaction date is the SECOND column', () => {
    const text = cardScan().replace('TRANS\nPOSTED', 'POSTED\nTRANS');
    expect(readScan(text).transactionDateColumn).toBe(1);
    // the rows' first printed date is now the posting column, so transaction-dated rows (first date) fail
    expect(e4(cardRows(), text, 'owed').status).toBe('fail');
    expect(e4(cardRows((t) => t.pmd), text, 'owed').status).toBe('pass');
  });
  it('an unlabelled two-date scan (no TRANS / POSTED header) → transaction column unknown → held (fail, not unavailable)', () => {
    const text = cardScan().replace('TRANS\nPOSTED\n', '');
    const s = readScan(text);
    expect(s.dateColumns).toBe(2);
    expect(s.transactionDateColumn).toBeNull();
    const r = e4(cardRows(), text, 'owed');
    expect(r.status).toBe('fail');
    expect(r.dateBasis).toBe('unknown');
  });
  it('the swap trap on a card scan: direction-swapped rows contradict the text → never pass', () => {
    const swapped = cardRows().map((r) => ({ ...r, type: r.type === 'Purchase' ? 'Payment' : 'Purchase' }));
    expect(e4(swapped, cardScan(), 'owed').status).toBe('fail');
  });
  it('a card scan with NO marked rows → convention unconfirmed → fail (held)', () => {
    const text = cardScan({ marks: false });
    expect(readScan(text).unmarkedMeans).toBeNull();
    const r = e4(cardRows(), text, 'owed');
    expect(r.status).toBe('fail');
    expect(r.directionUnconfirmed).toBe(CARD_TX.length);
  });
  it("a credit whose '-' is lost by OCR, with Claude also calling it a purchase → E4 cannot see it, but the paired totals mismatch the rows (held at reconciliation)", () => {
    const text = cardScan().replace('-25.10', '25.10');
    const rows = cardRows().map((r) => (r.merchant.startsWith('REFUND') ? { ...r, type: 'Purchase' } : r));
    const t = readScanPairedTotals(text)!;
    const purchases = rows.filter((r) => r.type === 'Purchase').reduce((s, r) => s + Math.abs(r.amount), 0);
    expect(Math.round(purchases * 100)).not.toBe(Math.round(t.totalDeducted! * 100));
  });
  it('mw-card-scan-blind pattern: a wrong extraction of a card scan explicitly FAILS E4 (not unavailable)', () => {
    // Every amount read one row off (the observed blind failure shape).
    const rows = cardRows();
    const shifted = rows.map((r, i) => ({ ...r, amount: rows[(i + 1) % rows.length].amount }));
    const r = e4(shifted, cardScan(), 'owed');
    expect(r.status).toBe('fail');
    expect(r.status).not.toBe('unavailable');
  });
});

describe('plan 11: digital text keeps the existing path', () => {
  it('a statement whose lines carry date + amount is not read as a scan', () => {
    const text = ['Everyday Chequing Account', ...depRows().map((r) => `${r.date} ${r.merchant} ${Math.abs(r.amount).toFixed(2)}`)].join(NL);
    const r = e4(depRows(), text, 'deposit');
    expect(r.scan).toBeUndefined();
  });
});
