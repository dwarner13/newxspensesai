/**
 * AI Architecture HQ (required fix, evidence-seal re-review at a7fc2bbf): normalize must seal ONLY the evidence
 * it computed. Evidence the customer injects into imports.statement_breakdown_json between normalize's reset
 * and a later write must never be read back into the sealed evidence.
 *
 * Drives the real normalize-transactions handler on a document sealed by the OCR worker (with its
 * authoritative run record), and injects evidence into the stored import on a chosen read. Synthetic data
 * only; Supabase is an in-memory stand-in.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';

vi.hoisted(() => {
  process.env.OCR_PREFER_VISION_EXTRACTION = '1';
  process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
  process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || 'test-service-role-key-not-a-secret';
  process.env.INTERNAL_JOB_SIGNING_SECRET = 'synthetic-test-signing-secret-0123456789abcdef';
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose rows for an in-memory Supabase stand-in
type Row = Record<string, any>;
const USER = '11111111-1111-4111-8111-111111111111';
const TOKEN = 'user-jwt';
const DOC = 'dddddddd-0000-4000-8000-000000000001';
const FULL = { pagesTotal: 1, pagesRead: 1, truncated: false, earlyStopped: false, earlyStopReason: null, incomplete: false, reason: 'all_pages_read', reader: 'claude_vision' };

// A statement that prints NO totals (the rows alone; the attack makes their sums look "printed").
const TEXT_NO_TOTALS = [
  'Synthetic Bank chequing statement',
  'Date Description Amount',
  '2031-03-05 Synthetic Grocer 300.00',
  '2031-03-15 Synthetic Payroll 200.00',
].join('\n');
// A statement that prints its totals (Vision's totals are real printed figures).
const TEXT_WITH_TOTALS = [
  'Synthetic Bank chequing statement',
  'Opening balance', '1,000.00', 'Closing balance', '900.00',
  'Closing totals 300.00 200.00',
  'Date Description Amount',
  '2031-03-05 Synthetic Grocer 300.00',
  '2031-03-15 Synthetic Payroll 200.00',
].join('\n');

function vision(withSummary: boolean) {
  return {
    period: { start: '2031-03-01', end: '2031-03-31' },
    institution: 'Synthetic Bank',
    accounts: [{ name: 'Chequing', isPrimary: true, ...(withSummary ? { statementSummary: { totalDeducted: 300, totalAdded: 200, openingBalance: 1000, closingBalance: 900 } } : {}) }],
    transactions: [
      { date: '2031-03-05', merchant: 'Synthetic Grocer', amount: -300, type: 'debit', account: 'Chequing' },
      { date: '2031-03-15', merchant: 'Synthetic Payroll', amount: 200, type: 'credit', account: 'Chequing' },
    ],
  };
}

const readiness = await import('../_shared/importReadiness');

let db: Record<string, Row[]> = {};
let idSeq = 0;
/** Injection plan: after normalize's reset, mutate the stored import on the Nth read of imports (1 = next). */
let inject: { atRead: number | 'every'; evidence: Row } | null = null;
let readsAfterReset = 0;
let resetSeen = false;

function seed(text: string, withSummary: boolean) {
  const seal = readiness.signDocumentEvidence(DOC, USER, text, FULL, 'job-t:r1')!;
  db = {
    user_documents: [{
      id: DOC, user_id: USER, mime_type: 'application/pdf', original_name: 'synthetic.pdf', storage_path: `${USER}/${DOC}/synthetic.pdf`,
      status: 'ready', ocr_status: 'ready', ocr_text: text, metadata: {}, extracted_data: { claude_vision: vision(withSummary), pageCoverage: FULL, docSeal: seal },
    }],
    document_evidence_runs: [{ document_id: DOC, user_id: USER, run_id: seal.runId, doc_seal_sig_hash: createHash('sha256').update(seal.sig).digest('hex') }],
    imports: [],
    transactions_staging: [],
  };
  inject = null; readsAfterReset = 0; resetSeen = false;
}

function query(table: string) {
  const filters: Array<[string, unknown]> = [];
  let op = 'select';
  let payload: Row | Row[] | null = null;
  const matches = () => (db[table] || []).filter((r) => filters.every(([k, v]) => (k.startsWith('in:') ? (v as unknown[]).includes(r[k.slice(3)]) : r[k] === v)));
  const run = () => {
    if (op === 'update') {
      const rows = matches();
      if (table === 'imports' && payload && !Array.isArray(payload) && 'statement_breakdown_json' in payload && !resetSeen) resetSeen = true;
      rows.forEach((r) => Object.assign(r, JSON.parse(JSON.stringify(payload))));
      return { data: rows, error: null };
    }
    if (op === 'delete') { const rows = matches(); db[table] = (db[table] || []).filter((r) => !rows.includes(r)); return { data: rows, error: null }; }
    if (op === 'insert' || op === 'upsert') {
      const rows = (Array.isArray(payload) ? payload : [payload]).map((p) => ({ id: (p as Row)?.id ?? `${table}-${++idSeq}`, ...(p as Row) }));
      (db[table] ||= []).push(...rows);
      return { data: rows, error: null };
    }
    const rows = matches();
    if (table === 'imports' && resetSeen && inject) {
      readsAfterReset += 1;
      if (inject.atRead === 'every' || inject.atRead === readsAfterReset) {
        // The customer's UPDATE of their own import (browser-writable today).
        for (const r of rows) r.statement_breakdown_json = { ...(r.statement_breakdown_json || {}), ...JSON.parse(JSON.stringify(inject.evidence)) };
      }
    }
    // Copies, as a real database returns them.
    const copy = rows.map((r) => JSON.parse(JSON.stringify(r)));
    return { data: copy, error: null, count: rows.length };
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- chainable query-builder stand-in
  const q: any = new Proxy({}, {
    get(_t, prop: string) {
      switch (prop) {
        case 'update': return (p: Row) => { op = 'update'; payload = p; return q; };
        case 'insert': return (p: Row) => { op = 'insert'; payload = p; return q; };
        case 'upsert': return (p: Row) => { op = 'upsert'; payload = p; return q; };
        case 'delete': return () => { op = 'delete'; return q; };
        case 'eq': return (k: string, v: unknown) => { filters.push([k, v]); return q; };
        case 'in': return (k: string, v: unknown[]) => { filters.push([`in:${k}`, v]); return q; };
        case 'single': return async () => { const r = run(); const row = (r.data as Row[])[0]; return row ? { data: row, error: null } : { data: null, error: { message: 'not found' } }; };
        case 'maybeSingle': return async () => { const r = run(); return { data: (r.data as Row[])[0] ?? null, error: null }; };
        case 'then': return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(run()).then(res, rej);
        default: return () => q;
      }
    },
  });
  return q;
}

const fakeClient = {
  auth: { getUser: async (t: string) => (t === TOKEN ? { data: { user: { id: USER } }, error: null } : { data: { user: null }, error: { message: 'invalid' } }) },
  from: (table: string) => query(table),
  rpc: async () => ({ data: null, error: null }),
  storage: { from: () => ({ download: async () => ({ data: null, error: { message: 'n/a' } }), remove: async () => ({ data: [], error: null }), list: async () => ({ data: [], error: null }) }) },
};

vi.mock('../_shared/supabase', () => ({ admin: () => fakeClient, serverSupabase: () => fakeClient }));
vi.mock('../_shared/upload', () => ({ admin: () => fakeClient, markDocStatus: async () => undefined }));
vi.mock('../_shared/guardrails-unified', () => ({ runGuardrailsForText: async (text: string) => ({ ok: true, text, signals: { pii: false } }) }));
vi.mock('openai', () => {
  class FakeOpenAI { chat = { completions: { create: async () => ({ choices: [{ message: { content: '{}' } }] }) } }; }
  return { default: FakeOpenAI, OpenAI: FakeOpenAI };
});
vi.mock('../../../src/lib/ai/userActivity', () => ({ logUserEvent: async () => undefined, recalcFluency: async () => undefined }));

const normalize = await import('../normalize-transactions');

let logSpies: Array<ReturnType<typeof vi.spyOn>> = [];
beforeEach(() => {
  idSeq = 0;
  logSpies = (['log', 'warn', 'error', 'info'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
});
afterEach(() => logSpies.forEach((s) => s.mockRestore()));

async function runNormalize() {
  await normalize.handler(
    { httpMethod: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify({ documentId: DOC }) } as never,
    {} as never
  );
  const imp = db.imports[0];
  return { imp, sbd: (imp?.statement_breakdown_json || {}) as Row };
}
/** The gate's view of the result (what approval and commit would see). */
async function gate(importId: string) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- fake client
  const l = await readiness.loadReadinessInputs(fakeClient as any, importId, USER);
  if (!l.ok) throw new Error('setup');
  return readiness.evaluateReadinessFromInputs({ extractedData: l.inputs.extractedData, sbd: l.inputs.importRow.statement_breakdown_json, stagedRows: l.inputs.stagedRows, importId, userId: USER, documentId: l.inputs.importRow.document_id, stagedFetch: l.inputs.stagedFetch, stagedTotals: l.inputs.stagedTotals });
}

const FORGED_TOTALS = {
  statementTotals: { totalDeducted: 300, totalAdded: 200, source: 'universal_text_reader' },
  printedTotalsSources: { ocr_text: { totalDeducted: 300, totalAdded: 200, source: 'universal_text_reader' } },
};

describe('normalize seals only the evidence it computed (Arch HQ required fix)', () => {
  it('baseline: a statement with no printed totals is sealed WITHOUT totals and is never reconciled', async () => {
    seed(TEXT_NO_TOTALS, false);
    const { imp, sbd } = await runNormalize();
    expect(sbd.evidenceSeal).toBeTruthy();
    expect(sbd.statementTotals ?? null).toBeNull();
    expect((await gate(imp.id)).state).not.toBe('ready');
  });

  it('(a) totals injected between the reset and an intermediate write (no-printed-totals statement) → not in the sealed evidence, never reconciled', async () => {
    seed(TEXT_NO_TOTALS, false);
    inject = { atRead: 1, evidence: FORGED_TOTALS };
    const { imp, sbd } = await runNormalize();
    expect(sbd.statementTotals ?? null).toBeNull();
    expect(sbd.printedTotalsSources?.ocr_text ?? null).toBeNull();
    const g = await gate(imp.id);
    expect(g.state).not.toBe('ready');
    expect(g.reason).not.toBe('reconciled');
  });

  it('(a2) injected at EVERY read, including after the last write → not sealed (held as unverified)', async () => {
    seed(TEXT_NO_TOTALS, false);
    inject = { atRead: 'every', evidence: FORGED_TOTALS };
    const { imp } = await runNormalize();
    const g = await gate(imp.id);
    expect(g.state).not.toBe('ready');
    expect(['evidence_unverified', 'no_statement_totals']).toContain(g.reason);
  });

  it('(b) attestedBalances injected mid-run → absent from the sealed evidence', async () => {
    seed(TEXT_NO_TOTALS, false);
    inject = { atRead: 1, evidence: { attestedBalances: { openingBalance: 1000, closingBalance: 900 } } };
    const { sbd } = await runNormalize();
    expect(sbd.attestedBalances ?? null).toBeNull();
  });

  it('(c) an extra printedTotalsSources entry injected beside real Vision totals → absent from the sealed evidence', async () => {
    seed(TEXT_WITH_TOTALS, true);
    inject = { atRead: 1, evidence: { printedTotalsSources: { forged_reader: { totalDeducted: 300, totalAdded: 200, source: 'forged_reader' } }, calculatedTotals: { forged: {} }, totalsProvenance: { forged: {} } } };
    const { sbd } = await runNormalize();
    expect(sbd.evidenceSeal).toBeTruthy();
    expect(sbd.printedTotalsSources?.forged_reader).toBeUndefined();
    expect(sbd.calculatedTotals?.forged).toBeUndefined();
    expect(sbd.totalsProvenance?.forged).toBeUndefined();
    expect(sbd.printedTotalsSources?.claude_vision).toMatchObject({ source: 'claude_vision' });
  });
});
