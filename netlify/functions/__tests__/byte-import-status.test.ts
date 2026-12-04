/* eslint-disable @typescript-eslint/no-explicit-any -- fake client */
/**
 * byte_import_status (owner BYTE CHAT DESIGN DECISIONS, 2026-11-28): read-only recorded status per
 * import; no money figures, no document text, customer-scoped, "not recorded" instead of guesses.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { makeCappedClient } from '../../../src/shared/__tests__/fixtures/capped-supabase';

const state: { client: any } = { client: null };
vi.mock('../../../src/server/db', () => ({ getSupabaseServerClient: () => state.client }));
const view = vi.hoisted(() => ({ calls: [] as Array<{ importId: string; userId: string }>, result: null as any }));
vi.mock('../_shared/readinessView', () => ({
  readinessView: async (_sb: unknown, importId: string, userId: string) => {
    view.calls.push({ importId, userId });
    return view.result ?? { importId, error: 'not_found' };
  },
}));
const { execute, IMPORT_STATUS_LABEL } = await import('../../../src/agent/tools/impl/byte_import_status');

const U = 'user-a'; const OTHER = 'user-b';
const imp = (id: string, user: string, status: string, extra: any = {}) => ({
  id, user_id: user, filename: `${id}.pdf`, created_at: `2026-11-2${id.length % 9}T10:00:00Z`, status, committed_count: status === 'committed' ? 119 : null,
  issuer: null, error: null, document_id: `doc-${id}`, deleted_at: null, statement_breakdown_json: null, ...extra,
});

beforeEach(() => { state.client = null; view.calls = []; view.result = null; });

describe('byte_import_status readiness (owner FINAL BYTE INTEGRATION: same result and wording as the card)', () => {
  const served = (over: any = {}) => ({
    importId: 'i9', status: 'parsed',
    readiness: {
      state: 'held', verification: 'independent', reason: 'rows_not_found_in_statement_text',
      evidence: {
        pages: { read: 3, total: 3 }, currency: { code: 'CAD', basis: 'printed' }, held: { code: 'rows_not_found_in_statement_text', details: null },
        transactionMatch: { rows: 16, matched: 15, current: 'fail' }, dateBasis: 'posted',
      },
    },
    hold: { code: 'rows_not_found_in_statement_text', sentence: 'SERVED HOLD SENTENCE', action: 'reread', actionLabel: 'Re-read statement' },
    rereadsRemaining: 2,
    ...over,
  });

  it('uses ONLY the authenticated ctx.userId and the server wording; a held statement never gets a positive headline', async () => {
    state.client = makeCappedClient({ imports: [imp('i9', U, 'parsed')], user_documents: [] });
    view.result = served();
    const row = (await execute({} as any, { userId: U }) as any).value.imports[0];
    expect(view.calls).toEqual([{ importId: 'i9', userId: U }]);
    expect(row.readiness.state).toBe('held');
    expect(row.readiness.headline).not.toMatch(/match your statement/i);
    // Batch 2: the hold lives in ONE place — holdReason (served sentence + the card's next step); not inside readiness.
    expect(row.holdReason).toEqual({ code: 'rows_not_found_in_statement_text', sentence: 'SERVED HOLD SENTENCE', nextStep: 'Re-read statement' });
    expect(row.readiness.hold).toBeUndefined();
    expect(row.held).toBeUndefined();
    expect(row.readiness.rereadsRemaining).toBe(2);
    expect(row.readiness.lines.join(' ')).toMatch(/15 of 16 transactions matched against independent statement evidence; 1 didn't match/);
    expect(row.readiness.lines).toContain('Dates shown are posting dates from the statement');
    expect(row.readiness.dateLabel).toBe('Posting date');
    expect(row.readiness.footer).toMatch(/not an audit/);
  });

  it('the tool input has no user id at all (a model cannot point it at another customer)', async () => {
    const { inputSchema } = await import('../../../src/agent/tools/impl/byte_import_status');
    expect(Object.keys((inputSchema as any).shape)).toEqual(['importId', 'limit']);
  });

  it('committed imports are not re-evaluated; an unavailable readiness is reported as incomplete, never guessed', async () => {
    state.client = makeCappedClient({ imports: [imp('c1', U, 'committed'), imp('p1', U, 'parsed')], user_documents: [] });
    const r: any = await execute({} as any, { userId: U });
    expect(view.calls.map(c => c.importId)).toEqual(['p1']);
    expect(r.value.imports.find((x: any) => x.importId === 'c1').readiness).toBeNull();
    expect(r.value.imports.find((x: any) => x.importId === 'p1').readiness).toBeNull();
    expect(r.value.complete).toBe(false);
  });
});

describe('byte_import_status', () => {
  it('reports recorded status, institution, period, pages, currency and printed-totals agreement', async () => {
    state.client = makeCappedClient({
      imports: [imp('i1', U, 'committed', {
        issuer: 'BMO',
        statement_breakdown_json: {
          statement_meta: { account_last4: '1234', period_start: '2026-09-17', period_end: '2026-10-16' },
          printedTotalsCheck: { sources: ['claude_vision', 'ocr_text'], rowsSource: 'claude_vision', independentSources: ['ocr_text'], comparison: 'agree', tolerance: 0.05 },
          statementCurrency: { code: 'CAD', basis: 'printed' },
          statementTotals: { totalDeposits: 15247.84 },
        },
      })],
      user_documents: [{ id: 'doc-i1', user_id: U, extracted_data: { pageCoverage: { pagesRead: 6, pagesTotal: 6, incomplete: false }, page_texts: ['SECRET TEXT'] } }],
    });
    const r: any = await execute({ limit: 10 } as any, { userId: U });
    expect(r.ok).toBe(true);
    const row = r.value.imports[0];
    expect(row).toMatchObject({
      status: 'committed', statusLabel: 'Imported', transactionsCommitted: 119, institution: 'BMO', accountLast4: '1234',
      period: { start: '2026-09-17', end: '2026-10-16' }, holdReason: null,
      pages: { read: 6, total: 6, complete: true }, statementCurrency: { code: 'CAD', basis: 'printed' },
      printedTotals: { comparison: 'agree', sources: ['claude_vision', 'ocr_text'], rowsSource: 'claude_vision' },
    });
    const json = JSON.stringify(r.value);
    expect(json).not.toContain('15247.84');      // no money figures
    expect(json).not.toContain('SECRET TEXT');   // no document text
  });

  it('held statements: the status label says held; the reason comes only from the served readiness (never guessed from imports.error); incomplete pages are reported as incomplete', async () => {
    state.client = makeCappedClient({
      imports: [imp('i2', U, 'parsed_unreconciled', { error: 'pages_not_read' })],
      user_documents: [{ id: 'doc-i2', user_id: U, extracted_data: { pageCoverage: { pagesRead: 10, pagesTotal: 14, incomplete: true } } }],
    });
    const r: any = await execute({} as any, { userId: U });
    const row = r.value.imports[0];
    expect(row.statusLabel).toBe(IMPORT_STATUS_LABEL.parsed_unreconciled);
    // Batch 2: readiness unavailable here → no reason is invented, and the result says it is incomplete
    expect(row.holdReason).toBeNull();
    expect(row.held).toBeUndefined();
    expect(r.value.complete).toBe(false);
    expect(row.pages).toEqual({ read: 10, total: 14, complete: false });
    expect(row.transactionsCommitted).toBeNull();
  });

  it('unrecorded fields are null ("not recorded"), never guessed', async () => {
    state.client = makeCappedClient({ imports: [imp('i3', U, 'ready')], user_documents: [] });
    const row = (await execute({} as any, { userId: U }) as any).value.imports[0];
    expect(row).toMatchObject({ statusLabel: 'Ready for your approval', institution: null, accountLast4: null, pages: null, statementCurrency: null, printedTotals: null, committed: null });
  });

  it("another customer's imports and removed imports are never returned", async () => {
    state.client = makeCappedClient({
      imports: [imp('mine', U, 'committed'), imp('theirs', OTHER, 'committed'), imp('gone', U, 'committed', { deleted_at: '2026-11-27T00:00:00Z' })],
      user_documents: [],
    });
    const ids = (await execute({} as any, { userId: U }) as any).value.imports.map((x: any) => x.importId);
    expect(ids).toEqual(['mine']);
  });

  it("Byte's live chat gets both read-only tools from the approved matrix (Batch 2: no database tool list dependency)", async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../chat.ts', import.meta.url), 'utf8');
    // Batch 2 (A-2 step 2): the matrix is the sole authority for Byte's tools; the old add-on block is retired.
    expect(src).toMatch(/employeeTools = effectiveEmployeeTools\('byte-docs', \{ chatDocuments: chatDocumentModeEnabled\(\) \}\);/);
    expect(src).not.toMatch(/for \(const t of \['byte_import_status', 'statement_coverage'\]\)/);
    const { effectiveEmployeeTools } = await import('../../../src/shared/employee-tool-authorization');
    expect(effectiveEmployeeTools('byte-docs', { chatDocuments: false })).toEqual(expect.arrayContaining(['byte_import_status', 'statement_coverage']));
  });

  it('a read error says unavailable instead of an empty history', async () => {
    state.client = makeCappedClient({ imports: [imp('i1', U, 'committed')] }, { failOnRequest: 1, failTable: 'imports' });
    const r: any = await execute({} as any, { userId: U });
    expect(r.value.complete).toBe(false);
    expect(r.value.note).toMatch(/unavailable/);
  });
});
