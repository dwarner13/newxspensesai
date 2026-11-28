/**
 * Owner sequence step 2 (2026-11-27): correct the backup (OCR/embedded-text) BMO reader's direction errors.
 *
 * Found with the synthetic two-page BMO statement (fixtures/pdf-parse-golden/bmo_55_multipage, the exact text
 * pdf-parse produced): once the running balance went NEGATIVE (overdraft, printed "-109.58"), the parser read
 * the balance without its minus sign, so the balance-delta gave the wrong direction for every following row
 * (25 deposits reported where the statement has 11). Glued amount+balance ("248.92-109.58", "190.44813.00")
 * also stayed inside the description.
 *
 * Ground truth comes from the generator that produced the fixture (same rules as
 * pdf-parse-statement-equivalence.test.ts): row i is a deposit when i % 5 === 0, amount 15 + 7.31 i.
 * Synthetic data only.
 */
import { describe, it, expect, vi, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

vi.mock('../_shared/supabase', () => ({ admin: () => ({}) }));
vi.mock('openai', () => {
  class OpenAI { constructor() { /* offline: never called with a null client */ } }
  return { default: OpenAI, OpenAI };
});

type Parsed = { description?: string; merchant?: string; amount?: number };

const merchants = ['SYNTHETIC GROCER', 'SYNTHETIC FUEL', 'SYNTHETIC CAFE', 'SYNTHETIC PHARMACY', 'SYNTHETIC HARDWARE', 'SYNTHETIC BOOKS'];
function truth(n: number) {
  return Array.from({ length: n }, (_, i) => {
    const isCredit = i % 5 === 0;
    const amt = Math.round((15 + i * 7.31) * 100) / 100;
    return {
      description: isCredit ? 'DIRECT DEPOSIT SYNTHETIC PAYROLL' : `POS PURCHASE ${merchants[i % merchants.length]}`,
      amount: isCredit ? amt : -amt,
    };
  });
}

const golden = (name: string) =>
  fs.readFileSync(path.join(__dirname, 'fixtures/pdf-parse-golden', `${name}.pdfparse.txt`), 'utf8');

let parse: (text: string, name: string) => Promise<Parsed[]>;
beforeAll(async () => {
  process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://127.0.0.1:9';
  process.env.SUPABASE_SERVICE_ROLE = process.env.SUPABASE_SERVICE_ROLE || 'offline';
  process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'offline-not-a-secret';
  const { normalizeOcrResult } = await import('../_shared/ocr_normalize');
  parse = async (text, name) => (await normalizeOcrResult(text, 'synthetic-user', null, { filename: `${name}.pdf` })) as Parsed[];
});

describe.each([
  ['bmo_30', 30],
  ['bmo_tight', 30],
  ['bmo_55_multipage', 55], // balance goes negative (overdraft) on page 1 and stays negative on page 2
])('%s: backup reader matches the statement row by row', (name, n) => {
  it('every row has the right direction and amount (deposits vs withdrawals)', async () => {
    const rows = await parse(golden(name), name);
    const want = truth(n);
    expect(rows.length).toBe(n);
    expect(rows.map((r) => r.amount)).toEqual(want.map((w) => w.amount));
    expect(rows.filter((r) => Number(r.amount) > 0).length).toBe(want.filter((w) => w.amount > 0).length);
  });

  it('descriptions carry no amount or balance digits', async () => {
    const rows = await parse(golden(name), name);
    // normalizeOcrResult exposes the row text as `merchant` (the transaction schema field)
    expect(rows.map((r) => r.description ?? r.merchant)).toEqual(truth(n).map((w) => w.description));
  });
});
