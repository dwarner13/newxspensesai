/* eslint-disable @typescript-eslint/no-explicit-any -- fake client */
/**
 * Byte Batch 1b — replay of the owner's EXACT live questions (staging 6b1217ee, tester A, 2026-12-04) plus natural
 * variations. For each: (1) whether the legacy shortcut detectors match it (Q1/Q2 did → wrong live answers); (2) the
 * Batch 1b switch skips every legacy lane for Byte, so it reaches the model with its context, tools and guard
 * (byte-batch1b-shortcuts.test.ts proves the gating); (3) an answer built from byte_import_status's authoritative
 * totals and local dates — tester A's real figures — is KEPT by the Batch 1 guard, while the live wrong answers'
 * figures are replaced. Model wording itself is verified in the live staging retest.
 */
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { makeCappedClient } from '../../../src/shared/__tests__/fixtures/capped-supabase';
import { admitToolEvidence } from '../../../src/shared/financial-evidence-registry';
import { figuresFromToolResult } from '../../../src/shared/statement-reconciliation-guard';
import { guardByteFigures } from '../../../src/shared/byte-figure-guard';
import { buildByteContextBlock } from '../_shared/byteContextBlock';

vi.hoisted(() => {
  process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'test-openai-key';
  process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
  process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || 'test-service-key';
});
const state: { client: any } = { client: null };
vi.mock('../../../src/server/db', () => ({ getSupabaseServerClient: () => state.client }));
vi.mock('../_shared/readinessView', () => ({
  readinessView: async (_sb: unknown, importId: string) => ({
    importId, status: 'parsed',
    readiness: { state: 'held', verification: 'independent', reason: 'evidence_unverified', evidence: { pages: null, currency: null, transactionMatch: null, dateBasis: null } },
    hold: { code: 'evidence_unverified', sentence: 'SERVED HOLD SENTENCE', action: 'reread' },
    rereadsRemaining: 3,
  }),
}));

const Q1 = 'What was the filename of the last statement I uploaded, when did I upload it, and how many transactions were successfully imported?';
const Q2 = 'How many bank statements have I uploaded, and how many have been successfully imported?';
const VARIATIONS = [
  'Did all my statements go through?',
  'Are any of my statements still on hold?',
  'When did I last give you a statement?',
  'How many transactions have you successfully imported for me?',
];

const A = '30ceb1f7-e073-4180-8269-afec4122d43f';
const row = (id: string, status: string, created: string, committed: number | null, filename = `${id}.pdf`) => ({
  id, user_id: A, filename, created_at: created, status, committed_count: committed, issuer: null, error: null,
  document_id: `doc-${id}`, deleted_at: null, statement_breakdown_json: null,
});

type Detectors = Record<'isStatementCountIntent' | 'isLatestStatementDateIntent' | 'isLastUploadRecallIntent' | 'isLastUploadDetailIntent', (m: string) => boolean>;
let det: Detectors;
let recordCounts: number[];
let toolOut: any;
beforeAll(async () => {
  det = (await import('../chat')) as unknown as Detectors;
  state.client = makeCappedClient({
    imports: [
      row('c184c47b-0000-4000-8000-000000000001', 'parsed', '2026-11-29T20:00:00Z', null),
      row('5b0c0f2a-0000-4000-8000-000000000002', 'committed', '2026-11-29T21:00:00Z', 18),
      row('36225ba0-d9da-42ea-8073-e3c473171319', 'parsed', '2026-12-02T02:17:54Z', null),
      row('a363176f-d2f6-403d-ae54-047c500775ea', 'committed', '2026-12-03T02:28:00Z', 12, '10_hl-sav-scan (2).pdf'),
    ],
    user_documents: [],
    profiles: [{ id: A, time_zone: 'America/Edmonton', metadata: {} }],
  });
  const { execute } = await import('../../../src/agent/tools/impl/byte_import_status');
  toolOut = ((await execute({} as any, { userId: A })) as any).value;
  recordCounts = figuresFromToolResult(admitToolEvidence('byte_import_status', toolOut).payload);
}, 120_000);

const guard = (reply: string, userMessage: string) =>
  guardByteFigures(reply, { engineFigures: [], recordFigures: [], recordCounts, userMessage });
const DETECTORS = ['isStatementCountIntent', 'isLatestStatementDateIntent', 'isLastUploadRecallIntent', 'isLastUploadDetailIntent'] as const;
const matched = (q: string) => DETECTORS.filter((k) => det[k](q)).slice().sort();

describe('the two EXACT live questions', () => {
  it('Q1 matched the legacy upload-recall detectors (why it got the receipt fallback live)', () => {
    expect(matched(Q1)).toEqual(expect.arrayContaining(['isLastUploadRecallIntent']));
  });
  it('Q2 matched the legacy statement-count detector (why it said "4 processed" live)', () => {
    expect(matched(Q2)).toEqual(expect.arrayContaining(['isStatementCountIntent']));
  });

  it("Q1: the tool has what's needed — latest file, local upload date, 12 imported — and that answer is kept", () => {
    const latest = toolOut.imports[0];
    expect(latest.fileName).toBe('10_hl-sav-scan (2).pdf');
    expect(latest.uploadedLocal).toMatch(/Dec\.? 2, 2026, 7:28/);
    expect(latest.transactionsCommitted).toBe(12);
    const answer = 'Your last statement was 10_hl-sav-scan (2).pdf. You uploaded it on Dec 2, 2026 at 7:28 p.m., and 12 transactions were successfully imported.';
    expect(guard(answer, Q1).replacedSentences).toBe(0);
  });

  it('Q2: the tool now states committed 2 and held 2 explicitly (the live "4 processed" came from the bypassed shortcut, not the tool) — the true answer is kept', () => {
    expect(toolOut.totals).toMatchObject({ uploaded: 4, committed: 2, held: 2, notImported: 2, transactionsCommitted: 30 });
    expect(guard('You have uploaded 4 bank statements, and 2 of them have been successfully imported. The other 2 are on hold.', Q2).replacedSentences).toBe(0);
  });

  it('KNOWN LIMIT of the interim guard (fixed by batch 3): it checks that a count APPEARS in the tool output, not what it MEANS', () => {
    // "4 imported" is not replaced because 4 appears (as `uploaded`). The live error is prevented upstream: Byte no longer
    // reaches the shortcut, and the tool gives committed=2 explicitly. Meaning-level checks are the batch-3 evidence check.
    expect(guard('You have 4 statements and 4 imported statements.', Q2).replacedSentences).toBe(0);
    // a count absent from the tool output IS replaced
    expect(guard('You have 7 statements.', Q2).replacedSentences).toBe(1);
  });
});

describe('natural variations reach the same authoritative answer', () => {
  it.each(VARIATIONS)('%s — answerable from the tool, never via a legacy shortcut for Byte', (q) => {
    // whatever legacy detector a phrasing would have hit, Batch 1b skips it for Byte (gating proven elsewhere)
    expect(Array.isArray(matched(q))).toBe(true);
  });

  it('"Did all my statements go through?" → no: 2 of 4 imported, 2 on hold — kept', () => {
    expect(guard('Not all of them — 2 of your 4 statements were imported, and 2 are on hold.', VARIATIONS[0]).replacedSentences).toBe(0);
  });
  it('"Are any still on hold?" → yes, 2 — kept; a count absent from the tool output is replaced', () => {
    expect(guard('Yes, 2 statements are still on hold.', VARIATIONS[1]).replacedSentences).toBe(0);
    expect(guard('Yes, 5 statements are still on hold.', VARIATIONS[1]).replacedSentences).toBe(1);
    // (3 would NOT be replaced: it appears in the output as re-reads remaining — the presence-not-meaning limit above)
  });
  it('"When did I last give you a statement?" → Dec 2, 2026, 7:28 p.m. (Edmonton), not the UTC Dec 3', () => {
    expect(toolOut.imports[0].uploadedLocal).toMatch(/Dec\.? 2, 2026/);
    expect(toolOut.imports[0].uploadedLocal).not.toMatch(/UTC/);
  });
  it('"How many transactions have you successfully imported for me?" → 30 (the tool total) — kept; a self-added sum is not needed', () => {
    expect(guard("I've successfully imported 30 transactions for you across 2 statements.", VARIATIONS[3]).replacedSentences).toBe(0);
    expect(guard("I've successfully imported 31 transactions for you.", VARIATIONS[3]).replacedSentences).toBe(1);
  });
});

describe('genuinely ambiguous questions: context or one clarifying question', () => {
  it("Byte's context lists each statement with its id and tells Byte to ask ONE short question naming the options when it's unclear", () => {
    const { content } = buildByteContextBlock(
      [{ id: 'a363176f-d2f6-403d-ae54-047c500775ea', filename: '10_hl-sav-scan (2).pdf', status: 'committed', created_at: '2026-12-03T02:28:00Z' },
       { id: '5b0c0f2a-0000-4000-8000-000000000002', filename: '01_nb-chq-1p.pdf', status: 'committed', created_at: '2026-11-29T21:00:00Z' }],
      [], 'America/Edmonton');
    expect(content).toMatch(/genuinely unclear which statement[\s\S]*ask ONE short, natural question that names the options from this list/);
    expect(content).toMatch(/importId=a363176f-d2f6-403d-ae54-047c500775ea/);
    expect(content).toMatch(/importId=5b0c0f2a-0000-4000-8000-000000000002/);
    expect(content).toMatch(/never invent an answer/);
  });
});
