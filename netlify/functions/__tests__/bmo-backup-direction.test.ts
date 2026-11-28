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

describe('a reference number glued to a figure (AI Architecture HQ edge case)', () => {
  // "REF 12345-100.00": the hyphen after a reference's digits is read as a minus on the AMOUNT column.
  // That is harmless because the amount is taken as a magnitude and direction comes from the signed
  // balance, which is always the LAST figure. This fixture settles that the row stays a 100.00 withdrawal.
  it('amount magnitude and direction are unaffected', async () => {
    const text = [
      'Bank of Montreal', 'Everyday Banking', 'Summary of your account',
      'Opening balance1,000.00', 'Amounts deducted100.00', 'Amounts added0.00', 'Closing balance900.00',
      "Here's what happened in your account",
      'DateDescriptionAmounts deducted ($)Amounts added ($)Balance ($)',
      'Mar 01Opening balance1,000.00',
      'Mar 05BILL PAYMENT REF 12345-100.00900.00',
      'Mar 06DIRECT DEPOSIT SYNTHETIC PAYROLL50.00950.00',
    ].join('\n');
    const rows = await parse(text, 'ref_glued');
    expect(rows.map((r) => r.amount)).toEqual([-100, 50]);
    expect(String(rows[0].description ?? rows[0].merchant)).toMatch(/^BILL PAYMENT REF 12345/);
    expect(String(rows[0].description ?? rows[0].merchant)).not.toMatch(/100\.00|900\.00/);
  });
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
