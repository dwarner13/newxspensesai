/* eslint-disable @typescript-eslint/no-explicit-any -- fake client */
/**
 * Byte Batch 1b (owner GO 2026-12-04): byte_import_status returns AUTHORITATIVE totals and customer-local dates, so
 * Byte states counts the tool returned (the Batch 1 guard keeps them) instead of counting or adding them itself.
 * Data mirrors tester A on staging at 2026-12-04: 4 statements (2 committed, 2 held), 30 committed transactions,
 * latest import 12 transactions, uploaded 2026-12-03T02:28Z = Dec 2, 7:28 p.m. in Edmonton.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { makeCappedClient } from '../../../src/shared/__tests__/fixtures/capped-supabase';
import { admitToolEvidence } from '../../../src/shared/financial-evidence-registry';
import { figuresFromToolResult } from '../../../src/shared/statement-reconciliation-guard';
import { guardByteFigures } from '../../../src/shared/byte-figure-guard';

const state: { client: any } = { client: null };
vi.mock('../../../src/server/db', () => ({ getSupabaseServerClient: () => state.client }));
const view = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock('../_shared/readinessView', () => ({
  readinessView: async (_sb: unknown, importId: string) => {
    view.calls.push(importId);
    return {
      importId, status: 'parsed',
      readiness: { state: 'held', verification: 'independent', reason: 'evidence_unverified', evidence: { pages: null, currency: null, transactionMatch: null, dateBasis: null } },
      hold: { code: 'evidence_unverified', sentence: 'SERVED HOLD SENTENCE', action: 'reread' },
      rereadsRemaining: 3,
    };
  },
}));
const { execute } = await import('../../../src/agent/tools/impl/byte_import_status');

const A = '30ceb1f7-e073-4180-8269-afec4122d43f';
const B = 'b30c6a72-523e-4237-8a0e-b5dfbc37c90b';
const row = (id: string, user: string, status: string, created: string, committed: number | null, extra: any = {}) => ({
  id, user_id: user, filename: `${id}.pdf`, created_at: created, status, committed_count: committed,
  issuer: null, error: null, document_id: `doc-${id}`, deleted_at: null, statement_breakdown_json: null, ...extra,
});
const testerA = () => makeCappedClient({
  imports: [
    row('c184c47b-0000-4000-8000-000000000001', A, 'parsed', '2026-11-29T20:00:00Z', null),     // held (test 01 first read)
    row('5b0c0f2a-0000-4000-8000-000000000002', A, 'committed', '2026-11-29T21:00:00Z', 18),    // test 01 retest
    row('36225ba0-d9da-42ea-8073-e3c473171319', A, 'parsed', '2026-12-02T02:17:54Z', null),     // held (canvas failure)
    row('a363176f-d2f6-403d-ae54-047c500775ea', A, 'committed', '2026-12-03T02:28:00Z', 12, { filename: '10_hl-sav-scan (2).pdf' }),
    row('deadbeef-0000-4000-8000-000000000009', A, 'committed', '2026-11-01T00:00:00Z', 99, { deleted_at: '2026-11-02T00:00:00Z' }), // removed
    row('b0000000-0000-4000-8000-000000000003', B, 'committed', '2026-12-01T00:00:00Z', 22),    // another customer
  ],
  user_documents: [],
  profiles: [{ id: A, time_zone: 'America/Edmonton', metadata: {} }, { id: B, time_zone: 'America/Toronto', metadata: {} }],
});

beforeEach(() => { state.client = null; view.calls = []; });

describe('Batch 1b — byte_import_status authoritative totals (tester A)', () => {
  it('4 uploaded, 2 committed, 2 not imported (both held), 30 committed transactions; removed and other-customer rows excluded', async () => {
    state.client = testerA();
    const out = (await execute({} as any, { userId: A }) as any).value;
    expect(out.totals).toEqual({
      uploaded: 4, committed: 2, notImported: 2, held: 2, awaitingApproval: 0, transactionsCommitted: 30, timeZone: 'America/Edmonton',
    });
    expect(out.complete).toBe(true);
    // readiness evaluated ONCE per not-yet-imported statement (shared by rows and totals)
    expect([...view.calls].sort()).toEqual(['36225ba0-d9da-42ea-8073-e3c473171319', 'c184c47b-0000-4000-8000-000000000001']);
  });

  it('latest import: 12 transactions, and the upload date in the customer\'s time zone (Dec 2, 7:28 p.m. Edmonton — not Dec 3 UTC)', async () => {
    state.client = testerA();
    const out = (await execute({} as any, { userId: A }) as any).value;
    const latest = out.imports[0];
    expect(latest.importId).toBe('a363176f-d2f6-403d-ae54-047c500775ea');
    expect(latest.transactionsCommitted).toBe(12);
    expect(latest.uploadedLocal).toMatch(/Dec\.? 2, 2026/);
    expect(latest.uploadedLocal).toMatch(/7:28/);
    expect(latest.uploadedLocal).not.toMatch(/UTC/);
  });

  it('no recorded time zone → the date is labelled UTC (never a raw timestamp)', async () => {
    state.client = testerA();
    state.client = makeCappedClient({ imports: [row('a363176f-d2f6-403d-ae54-047c500775ea', A, 'committed', '2026-12-03T02:28:00Z', 12)], user_documents: [], profiles: [] });
    const out = (await execute({} as any, { userId: A }) as any).value;
    expect(out.imports[0].uploadedLocal).toMatch(/Dec\.? 3, 2026.*UTC$/);
    expect(out.totals.timeZone).toBeNull();
  });

  it('end to end with the Batch 1 guard: a correct answer built from the tool\'s totals is KEPT; an invented one is replaced', async () => {
    state.client = testerA();
    const out = (await execute({} as any, { userId: A }) as any).value;
    const ev = admitToolEvidence('byte_import_status', out);
    expect(ev.admit).toBe('count_only');
    const recordCounts = figuresFromToolResult(ev.payload);
    const good = 'You have 4 statements: 2 imported and 2 held, with 30 transactions committed in total. '
      + 'Your latest, 10_hl-sav-scan (2).pdf, was uploaded Dec 2, 2026, 7:28 p.m. and added 12 transactions.';
    expect(guardByteFigures(good, { engineFigures: [], recordFigures: [], recordCounts, userMessage: 'how many statements do I have?' }).replacedSentences).toBe(0);
    const invented = 'You have 4 statements, and 4 of them are processed with 31 transactions.';
    expect(guardByteFigures(invented, { engineFigures: [], recordFigures: [], recordCounts, userMessage: '' }).replacedSentences).toBe(1);
  });
});
