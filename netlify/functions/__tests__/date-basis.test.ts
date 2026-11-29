/**
 * Owner decision "FINAL DATE CORRECTION" (Option B; Prime HQ + AI Architecture HQ checklist), digital text path.
 * When both transaction and posting dates are printed, E4 requires the TRANSACTION date; the column is identified
 * from the statement's own header, never by which column matches Claude's rows. Synthetic data only.
 */
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { matchTransactions, statementDateBasis, statementDateLayout } from '../_shared/transactionMatch';
import { renderStatementBreakdownMarkdown } from '../_lib/renderStatementBreakdown';

const NL = String.fromCharCode(10);
const CARD = [
  { t: 'Mar 01', p: 'Mar 02', d: 'NORTHWIND GROCERS', a: '49.79', iso: '2031-03-01', piso: '2031-03-02', credit: false },
  { t: 'Mar 03', p: 'Mar 04', d: 'BLUEFIN FUEL', a: '53.92', iso: '2031-03-03', piso: '2031-03-04', credit: false },
  { t: 'Mar 05', p: 'Mar 06', d: 'REFUND PINECREST PHARMACY', a: '-25.10', iso: '2031-03-05', piso: '2031-03-06', credit: true },
  { t: 'Mar 07', p: 'Mar 08', d: 'SUMMIT HARDWARE', a: '58.33', iso: '2031-03-07', piso: '2031-03-08', credit: false },
];
const header = (h: string) => ['SYNTH REWARDS MASTERCARD', h];
const card = (h = 'Trans date  Posted date  Description  Amount', order: 'tp' | 'pt' = 'tp') =>
  [...header(h), ...CARD.map((c) => `${order === 'tp' ? `${c.t} ${c.p}` : `${c.p} ${c.t}`} ${c.d} ${c.a}`)].join(NL);
const rows = (dateOf: (c: (typeof CARD)[number]) => string = (c) => c.iso) =>
  CARD.map((c) => ({ date: dateOf(c), merchant: c.d, amount: -Number(c.a.replace('-', '')), type: c.credit ? 'Credit' : 'Purchase' }));
const e4 = (r: object[], text: string) => matchTransactions({ rows: r, statementText: text, rowsSource: 'claude_vision', accountClass: 'owed' });
const found = (m: ReturnType<typeof e4>) => m.matched + m.directionUnconfirmed;

describe('Option B on the digital text path', () => {
  it('two labelled date columns: transaction-dated rows are found; the basis is the transaction date', () => {
    const m = e4(rows(), card());
    expect(found(m)).toBe(CARD.length);
    expect(m.dateBasis).toBe('transaction');
  });
  it('OWNER REGRESSION: clean text, Claude uses POSTING dates for EVERY row → E4 FAIL (no column chosen by matches)', () => {
    const m = e4(rows((c) => c.piso), card());
    expect(m.status).toBe('fail');
    expect(found(m)).toBe(0);
  });
  it('one posting-dated row among transaction-dated rows → that row is not found → fail', () => {
    const m = e4(rows((c) => (c.d === 'BLUEFIN FUEL' ? c.piso : c.iso)), card());
    expect(m.status).toBe('fail');
    expect(found(m)).toBe(CARD.length - 1);
  });
  it('the header order decides: "Posted date … Trans date" → the transaction date is the SECOND printed date', () => {
    const text = card('Posted date  Trans date  Description  Amount', 'pt');
    expect(found(e4(rows(), text))).toBe(CARD.length);
    expect(e4(rows((c) => c.piso), text).status).toBe('fail');
  });
  it('an unlabelled two-date layout → the transaction column cannot be identified → held (fail, not unavailable)', () => {
    const m = e4(rows(), card('Description  Amount'));
    expect(m.status).toBe('fail');
    expect(found(m)).toBe(0);
    expect(m.dateBasis).toBe('unknown');
  });
  it('posting date ONLY: provenance kept as "posted"; rows are matched against the printed (posting) date', () => {
    const text = [...header('Posting date  Description  Amount'), ...CARD.map((c) => `${c.p} ${c.d} ${c.a}`)].join(NL);
    const m = e4(rows((c) => c.piso), text);
    expect(found(m)).toBe(CARD.length);
    expect(m.dateBasis).toBe('posted');
  });
  it('a single unlabelled date column keeps today\'s behaviour with basis "unknown"', () => {
    const text = ['Everyday Chequing', 'Date  Description  Amount', '2031-03-01 NORTHWIND GROCERS 49.79', '2031-03-03 BLUEFIN FUEL 53.92', '2031-03-07 SUMMIT HARDWARE 58.33'].join(NL);
    const m = matchTransactions({ rows: rows().filter((r) => r.type === 'Purchase'), statementText: text, rowsSource: 'claude_vision', accountClass: 'deposit' });
    expect(m.dateBasis).toBe('unknown');
    expect(m.status).not.toBe('unavailable');
  });
  // Arch HQ (172ba178 review): prose above the table must never decide the column.
  const PROSE = 'Interest is charged from the posting date of each purchase until paid in full.';
  const withProse = (h: string, order: 'tp' | 'pt' = 'tp') => card(h, order).replace('SYNTH REWARDS MASTERCARD', `SYNTH REWARDS MASTERCARD${NL}${PROSE}`);
  it('disclaimer prose saying "posting date" above a TRANS … POSTED header + Claude posting dates → FAIL', () => {
    const m = e4(rows((c) => c.piso), withProse('TRANS  POSTED  DESCRIPTION  AMOUNT'));
    expect(m.status).toBe('fail');
    expect(found(m)).toBe(0);
  });
  it('the same prose + correct transaction dates → found (the header, not the prose, fixes the column)', () => {
    const m = e4(rows(), withProse('TRANS  POSTED  DESCRIPTION  AMOUNT'));
    expect(found(m)).toBe(CARD.length);
    expect(m.dateBasis).toBe('transaction');
  });
  it('prose only, no column header, two dates per line → transaction column unknown → held', () => {
    const m = e4(rows(), withProse('Your purchases this month are listed below.'));
    expect(m.status).toBe('fail');
    expect(found(m)).toBe(0);
    expect(m.dateBasis).toBe('unknown');
  });
  it('a header split over two adjacent lines ("TRANS POSTED" / "DATE DATE DESCRIPTION AMOUNT") still fixes the order', () => {
    expect(statementDateLayout(['TRANS  POSTED', 'DATE  DATE  DESCRIPTION  AMOUNT'], [2, 2, 2]).transactionIndex).toBe(0);
    expect(statementDateLayout([PROSE, 'POSTED  TRANS', 'DATE  DATE  DESCRIPTION'], [2, 2, 2]).transactionIndex).toBe(1);
  });
  it('the layout is decided from header labels and date counts only (no rows are passed in)', () => {
    expect(statementDateLayout(['TRANS POSTED DESCRIPTION'], [2, 2, 2])).toEqual({ columns: 2, transactionIndex: 0, basis: 'transaction' });
    expect(statementDateLayout(['Transaction details  Amount'], [1, 1, 1])).toEqual({ columns: 1, transactionIndex: null, basis: 'unknown' });
    expect(statementDateLayout(['Description'], [2, 2, 2, 2])).toEqual({ columns: 2, transactionIndex: null, basis: 'unknown' });
  });
  it('statementDateBasis (the staged display copy) equals the basis E4 seals, for every layout above', () => {
    const texts = [card(), card('Posted date  Trans date  Description  Amount', 'pt'), card('Description  Amount'),
      [...header('Posting date  Description  Amount'), ...CARD.map((c) => `${c.p} ${c.d} ${c.a}`)].join(NL)];
    for (const t of texts) expect(statementDateBasis(t)).toBe(e4(rows(), t).dateBasis);
  });
});

describe('posting-date provenance guards (Prime HQ + Arch HQ)', () => {
  const ROOT = path.resolve(__dirname, '..', '..', '..');
  const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return /node_modules|__tests__|_legacy/.test(p) ? [] : walk(p);
    return /\.(ts|tsx)$/.test(e.name) ? [p] : [];
  });
  it('no reader prefers transaction_date over date (so writing it can never change a figure); one reviewed exception', () => {
    // renderStatementBreakdown reads activity_date || transaction_date || date; it is safe ONLY because commit writes
    // transaction_date equal to date (tested in c1c-sync-commit "ONLY equal to date" and the render test below).
    // visionStatementParser normalises the MODEL's reply fields (tx = the model's JSON), not committed rows.
    const ALLOWED = new Set([
      path.join('netlify', 'functions', '_lib', 'renderStatementBreakdown.ts'),
      path.join('netlify', 'functions', '_shared', 'visionStatementParser.ts'),
    ]);
    const offenders: string[] = [];
    for (const f of [...walk(path.join(ROOT, 'netlify', 'functions')), ...walk(path.join(ROOT, 'src'))]) {
      const rel = path.relative(ROOT, f);
      const src = fs.readFileSync(f, 'utf8');
      for (const line of src.split(/\r?\n/)) {
        if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue; // comments
        const i = line.search(/\btransaction_date\b\s*(\|\||\?\?)/);
        // a property read of `date` AFTER transaction_date in the same fallback chain
        if (i >= 0 && /(\?\.|\.)date\b(?!_)/.test(line.slice(i + 'transaction_date'.length)) && !ALLOWED.has(rel)) offenders.push(`${rel}: ${line.trim().slice(0, 120)}`);
      }
    }
    expect(offenders).toEqual([]);
  });
  it('the statement breakdown renders identically with transaction_date written equal to date', () => {
    const tx = [{ date: '2031-03-01', posted_at: '2031-03-01T00:00:00.000Z', merchant: 'NORTHWIND GROCERS', amount: -49.79 }, { date: '2031-03-05', posted_at: '2031-03-05T00:00:00.000Z', merchant: 'REFUND PINECREST', amount: 25.1 }];
    const base = renderStatementBreakdownMarkdown({ transactions: tx });
    expect(renderStatementBreakdownMarkdown({ transactions: tx.map((t) => ({ ...t, transaction_date: t.date })) })).toBe(base);
  });
  it('AR-SCHEMA: public.transactions has transaction_date (commit writes it for the transaction basis)', () => {
    const schema = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'shared', '__tests__', 'fixtures', 'live-schema.json'), 'utf8')) as Record<string, unknown>;
    expect(JSON.stringify(schema.transactions)).toContain('"transaction_date"');
    expect(fs.readFileSync(path.join(ROOT, 'netlify', 'functions', 'commit-import.ts'), 'utf8')).toMatch(/sealedDateBasis === 'transaction' \? \{ transaction_date: dateOnly \}/);
  });
});
