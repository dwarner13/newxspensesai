/**
 * Owner P0 privacy decision (2026-12-01; Arch item 3): NO statement text, merchants, descriptions, amounts or sample
 * transactions in server logs on the import path. Safe diagnostics stay (counts, lengths, hashes, page/row counts,
 * reason codes, parser names, and dates only where no merchant or amount accompanies them).
 * Every console method is captured while the real import-path modules run on SYNTHETIC fixture text with distinctive
 * merchant names and amounts; none of those may appear in any log line.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

vi.mock('../_shared/supabase', () => ({ admin: () => ({}) }));
vi.mock('openai', () => {
  class OpenAI { constructor() { /* never called */ } }
  return { default: OpenAI, OpenAI };
});
const claudeReply = vi.hoisted(() => ({ text: '' }));
vi.mock('@anthropic-ai/sdk', () => {
  class Anthropic { messages = { create: async () => ({ content: [{ type: 'text', text: claudeReply.text }] }) }; }
  return { default: Anthropic, Anthropic };
});

// Distinctive SYNTHETIC tokens: if any reaches a log line, the test fails.
const SECRET_MERCHANTS = ['ZEPHYR OUTPOST', 'QUILLFEATHER LOUNGE', 'MARBLEWOOD TRADERS'];
const SECRET_AMOUNTS = ['8642.17', '7531.29', '9753.86'];
const golden = (name: string) => fs.readFileSync(path.join(__dirname, 'fixtures/pdf-parse-golden', `${name}.pdfparse.txt`), 'utf8');

let lines: string[] = [];
let spies: Array<ReturnType<typeof vi.spyOn>> = [];
beforeEach(() => {
  lines = [];
  const capture = (...a: unknown[]) => { lines.push(a.map((x) => (typeof x === 'string' ? x : (() => { try { return JSON.stringify(x); } catch { return String(x); } })())).join(' ')); };
  spies = (['log', 'warn', 'error', 'info', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(capture));
  process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://127.0.0.1:9';
  process.env.SUPABASE_SERVICE_ROLE = process.env.SUPABASE_SERVICE_ROLE || 'offline';
  vi.stubEnv('ANTHROPIC_API_KEY', 'synthetic-anthropic-key');
});
afterEach(() => { spies.forEach((s) => s.mockRestore()); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const all = () => lines.join('\n');
function expectNoStatementContent(extra: string[] = []) {
  const log = all();
  expect(lines.length, 'the run logged something (diagnostics still present)').toBeGreaterThan(0);
  for (const t of [...SECRET_MERCHANTS, ...SECRET_AMOUNTS, ...extra]) expect(log, `log contains "${t}"`).not.toContain(t);
}

describe('import-path logs carry no statement content (owner P0)', () => {
  it('backup BMO reader on a synthetic statement: no descriptions, merchants or amounts in logs', async () => {
    const { normalizeOcrResult } = await import('../_shared/ocr_normalize');
    const text = golden('bmo_55_multipage');
    await normalizeOcrResult(text, 'synthetic-user', null, { filename: 'bmo_55_multipage.pdf' });
    // The fixture's own row text and amounts (generator: 15 + 7.31 i).
    const amounts = Array.from({ length: 12 }, (_, i) => (15 + (i + 1) * 7.31).toFixed(2));
    expectNoStatementContent(['SYNTHETIC GROCER', 'SYNTHETIC FUEL', 'SYNTHETIC CAFE', 'SYNTHETIC PAYROLL', ...amounts]);
  });

  it('BMO edge rows (header collision, glued reference, trailing row): no body text or amounts', async () => {
    const { normalizeOcrResult } = await import('../_shared/ocr_normalize');
    const text = [
      'Bank of Montreal', 'Everyday Banking', 'Summary of your account',
      'Opening balance9,999.00', 'Amounts deducted8,642.17', 'Amounts added0.00', 'Closing balance1,356.83',
      "Here's what happened in your account",
      'DateDescriptionAmounts deducted ($)Amounts added ($)Balance ($)',
      'Mar 01Opening balance9,999.00',
      'Mar 05ZEPHYR OUTPOST REF 4242-8,642.171,356.83',
      'Mar 06Mar 07 QUILLFEATHER LOUNGE',
      'Mar 09MARBLEWOOD TRADERS7,531.29',
    ].join('\n');
    await normalizeOcrResult(text, 'synthetic-user', null, { filename: 'edge.pdf' });
    expectNoStatementContent();
  });

  it('AI fallback (Claude) path: no text preview, no transaction samples, no rejected rows, no reply text', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      content: [{ type: 'text', text: JSON.stringify({ transactions: [
        { date: '2031-04-02', description: 'ZEPHYR OUTPOST', merchant: 'ZEPHYR OUTPOST', amount: -8642.17 },
        { date: 'not-a-date', description: 'QUILLFEATHER LOUNGE', amount: -7531.29 },
        { date: '2031-04-03', description: 'MARBLEWOOD TRADERS', amount: 'abc' },
        { description: 'MARBLEWOOD TRADERS', amount: 9753.86 },
      ] }) }],
    }), { status: 200 })));
    const { normalizeOcrResult } = await import('../_shared/ocr_normalize');
    const text = 'SYNTHETIC CARD STATEMENT\nAccount summary for the period\nZEPHYR OUTPOST purchase recorded 8642.17\nQUILLFEATHER LOUNGE note 7531.29\nEnd of statement\n'.repeat(3);
    await normalizeOcrResult(text, 'synthetic-user', { claudeOnly: true }, { filename: 'card.pdf' });
    expectNoStatementContent();
  });

  it('AI fallback reply that is not JSON: the parse error is logged by name only', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ content: [{ type: 'text', text: 'ZEPHYR OUTPOST 8642.17 is not json' }] }), { status: 200 })));
    const { aiFallbackParseTransactions } = await import('../_shared/ai_fallback_parser');
    await aiFallbackParseTransactions({ ocrText: 'MARBLEWOOD TRADERS 9753.86', statementType: 'bank' });
    expectNoStatementContent();
  });

  it('Claude PDF parser (base64) with an invalid reply: no reply text and no file name in logs or the thrown error', async () => {
    claudeReply.text = '[{"merchant": "ZEPHYR OUTPOST", "amount": 8642.17 ';
    const { visionStatementParserBase64 } = await import('../_shared/visionStatementParser');
    const err = await visionStatementParserBase64('synthetic-user-0001', 'JVBERi0=', { filename: 'QUILLFEATHER LOUNGE private.pdf' }).catch((e: Error) => e);
    expect(String((err as Error)?.message)).not.toMatch(/ZEPHYR|8642|QUILLFEATHER/);
    expectNoStatementContent();
  });

  it('corrupted-text warnings carry lengths, never a preview', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 500 })));
    const { normalizeOcrResult } = await import('../_shared/ocr_normalize');
    const garbled = `ZEPHYROUTPOST8642.17${'\u0000\u0001\u0002###'.repeat(40)}QUILLFEATHERLOUNGE7531.29${'@@@%%%'.repeat(40)}`;
    await normalizeOcrResult(garbled, 'synthetic-user', { claudeOnly: true }, { filename: 'garbled.pdf' });
    expectNoStatementContent(['ZEPHYROUTPOST', 'QUILLFEATHERLOUNGE']);
  });

  it('source guard: the known leaking statements are gone from the import-path modules', () => {
    const read = (p: string) => fs.readFileSync(path.resolve(__dirname, '..', p), 'utf8');
    const norm = read('_shared/ocr_normalize.ts');
    expect(norm).not.toMatch(/pre_cleanup_preview|post_cleanup_preview|sending OCR text preview|first 20 lines|preview: normalizedText/);
    expect(norm).not.toMatch(/body="\$\{body/);
    expect(norm).not.toMatch(/desc="\$\{cleanedDesc/);
    const ai = read('_shared/ai_fallback_parser.ts');
    expect(ai).not.toMatch(/'\[Byte OCR DEBUG\] parsed AI transaction sample:'|'\[Byte OCR DEBUG\] raw AI tx:'|'\[Byte OCR DEBUG\] accepted AI tx:'|Skipping transaction \(missing critical fields\):', tx/);
    const nt = read('normalize-transactions.ts');
    expect(nt).not.toMatch(/preview: guardedOcrInputText/);
    const vp = read('_shared/visionStatementParser.ts');
    expect(vp).not.toMatch(/'Raw:', raw/);
  });
});
