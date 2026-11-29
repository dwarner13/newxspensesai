/**
 * P0-C1c — smart-import-sync and commit-import authorization.
 *
 * Committing transactions requires the user's verified Supabase JWT. x-user-id / body userId are
 * never proof of identity; internal job tokens never authorize a commit; every record is scoped
 * to the verified user; sync forwards the verified JWT to this same deploy only.
 * All Supabase access, AI categorization and network calls are in-memory fakes.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import * as fs from 'fs';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose rows for an in-memory Supabase stand-in
type Row = Record<string, any>;
type DbCall = { table: string; op: string; filters: Array<[string, unknown]> };
type FnCall = { url: string; fn: string; headers: Record<string, string>; body: Row | null };

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const TOKEN_A = 'user-a-jwt';
const SERVICE_KEY = 'test-service-role-key-not-a-secret';
const DOC_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const DOC_B = 'bbbbbbbb-0000-4000-8000-000000000001';
const DOC_ORPHAN = 'cccccccc-0000-4000-8000-000000000001';
const IMP_A = 'dddddddd-0000-4000-8000-000000000001';
const IMP_A2 = 'dddddddd-0000-4000-8000-000000000002';
const IMP_B = 'eeeeeeee-0000-4000-8000-000000000001';
const IMP_ORPHAN = 'ffffffff-0000-4000-8000-000000000001';
const SECRET = 'test-signing-secret-0123456789abcdef-c1c';
const DEPLOY = 'https://deploy-c1c--xspensesai-staging.netlify.app';

let db: Record<string, Row[]> = {};
let dbCalls: DbCall[] = [];
/** When true, a user_documents read of extracted_data (the page-coverage check) returns a DB error. */
let failCoverageRead = false;
let fnCalls: FnCall[] = [];

function stagingRow(id: string, importId: string, userId: string, amount: number) {
  return {
    id, import_id: importId, user_id: userId, hash: `h-${id}`, parsed_at: '2026-10-01T00:00:00Z',
    data_json: { date: '2026-10-01', description: `Merchant ${id}`, merchant: `Merchant ${id}`, amount, type: amount < 0 ? 'debit' : 'credit' },
  };
}

function seed() {
  db = {
    user_documents: [
      { id: DOC_A, user_id: USER_A, status: 'ready', ocr_status: 'ready', mime_type: 'text/csv', original_name: 'a.csv', storage_path: `${USER_A}/${DOC_A}/a.csv`, metadata: {}, created_at: '2026-10-01T00:00:00Z' },
      { id: DOC_B, user_id: USER_B, status: 'ready', ocr_status: 'ready', mime_type: 'text/csv', original_name: 'b.csv', storage_path: `${USER_B}/${DOC_B}/b.csv`, metadata: {}, created_at: '2026-10-01T00:00:00Z' },
      { id: DOC_ORPHAN, user_id: null, status: 'ready', ocr_status: 'ready', mime_type: 'text/csv', original_name: 'o.csv', metadata: {} },
    ],
    imports: [
      // Statement totals match the two staged rows so the (unchanged) reconciliation gate passes.
      { id: IMP_A, user_id: USER_A, document_id: DOC_A, status: 'parsed', approved_at: '2026-10-02T00:00:00Z', file_url: 'a.csv', file_type: 'csv', created_at: '2026-10-01T00:00:00Z', metadata: {}, statement_breakdown_json: { statementTotals: { totalDeducted: 12.5, totalAdded: 300 } } },
      { id: IMP_A2, user_id: USER_A, document_id: DOC_A, status: 'parsed', approved_at: '2026-10-02T00:00:00Z', file_url: 'a2.csv', file_type: 'csv', created_at: '2026-10-01T00:00:00Z', metadata: {} },
      { id: IMP_B, user_id: USER_B, document_id: DOC_B, status: 'parsed', approved_at: '2026-10-02T00:00:00Z', file_url: 'b.csv', file_type: 'csv', created_at: '2026-10-01T00:00:00Z', metadata: {} },
      { id: IMP_ORPHAN, user_id: null, document_id: DOC_ORPHAN, status: 'parsed', approved_at: '2026-10-02T00:00:00Z', file_url: 'o.csv', file_type: 'csv', created_at: '2026-10-01T00:00:00Z', metadata: {} },
    ],
    transactions_staging: [
      stagingRow('s-a1', IMP_A, USER_A, -12.5),
      stagingRow('s-a2', IMP_A, USER_A, 300),
      stagingRow('s-b1', IMP_B, USER_B, -99),
    ],
    transactions: [],
    import_summaries: [],
    ocr_jobs: [],
  };
}

function query(table: string) {
  const filters: Array<[string, unknown]> = [];
  let op = 'select';
  let payload: Row | Row[] | null = null;
  let limit = Infinity;
  let offset = 0;
  let wantCount = false;
  let selectCols = '';
  const matches = () =>
    (db[table] || []).filter((r) =>
      filters.every(([k, v]) => (k.startsWith('in:') ? (v as unknown[]).includes(r[k.slice(3)]) : r[k] === v))
    );
  const coverageReadFails = () => failCoverageRead && table === 'user_documents' && op === 'select' && selectCols === 'extracted_data';
  const run = () => {
    dbCalls.push({ table, op, filters: [...filters] });
    const rows = matches();
    if (op === 'update') { rows.forEach((r) => Object.assign(r, payload)); return { data: rows, error: null }; }
    if (op === 'delete') { db[table] = (db[table] || []).filter((r) => !rows.includes(r)); return { data: rows, error: null }; }
    if (op === 'insert' || op === 'upsert') {
      const list = Array.isArray(payload) ? payload : [payload];
      const inserted = list.map((p, i) => ({ id: (p as Row)?.id ?? `${table}-${(db[table] || []).length + i + 1}`, ...(p as Row) }));
      (db[table] ||= []).push(...inserted);
      return { data: inserted, error: null };
    }
    return { data: rows.slice(offset, offset + limit), error: null, count: wantCount ? rows.length : null };
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- chainable query-builder stand-in
  const q: any = {
    select: (c?: string, opts?: { count?: string }) => { selectCols = String(c || ''); if (opts?.count) wantCount = true; return q; },
    update: (p: Row) => { op = 'update'; payload = p; return q; },
    insert: (p: Row | Row[]) => { op = 'insert'; payload = p; return q; },
    upsert: (p: Row | Row[]) => { op = 'upsert'; payload = p; return q; },
    delete: () => { op = 'delete'; return q; },
    eq: (k: string, v: unknown) => { filters.push([k, v]); return q; },
    in: (k: string, v: unknown[]) => { filters.push([`in:${k}`, v]); return q; },
    neq: () => q, is: () => q, gte: () => q, lte: () => q, gt: () => q, lt: () => q, not: () => q, or: () => q, contains: () => q,
    order: () => q,
    range: (from: number, to: number) => { offset = from; limit = to - from + 1; return q; },
    limit: (n: number) => { limit = n; return q; },
    single: async () => { const r = run(); const row = (r.data as Row[])[0]; return row ? { data: row, error: null } : { data: null, error: { message: 'no rows', code: 'PGRST116' } }; },
    maybeSingle: async () => {
      if (coverageReadFails()) return { data: null, error: { message: 'simulated read failure', code: '08006' } };
      const r = run();
      return { data: (r.data as Row[])[0] ?? null, error: null };
    },
    then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(run()).then(res, rej),
  };
  return q;
}

let storageFiles: string[] = [];
let storageCalls: string[] = [];
const fakeClient = {
  auth: {
    getUser: async (token: string) =>
      token === TOKEN_A
        ? { data: { user: { id: USER_A } }, error: null }
        : { data: { user: null }, error: { message: 'invalid JWT' } },
  },
  from: (table: string) => query(table),
  rpc: async () => ({ data: null, error: null }),
  storage: { from: () => ({
    download: async () => ({ data: null, error: { message: 'n/a' } }),
    remove: async () => ({ data: [], error: null }),
    list: async (dir: string, opts?: { search?: string }) => { storageCalls.push(dir); return { data: storageFiles.filter((f) => f.startsWith(`${dir}/`) && (!opts?.search || f.endsWith(`/${opts.search}`))).map((f) => ({ name: f.split('/').pop() })), error: null }; },
  }) },
};

const paid = { categorize: vi.fn(async () => ({ category: 'Dining', confidence: 0.9, source: 'rule' })), openai: vi.fn() };
vi.mock('../_shared/supabase', () => ({ admin: () => fakeClient }));

// BYTE-LIVE-01: build-time deploy metadata as hosted Functions see it (null unless a test sets it).
const buildMeta = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));
vi.mock('../_shared/deployMetadata.generated', () => ({
  get BUILD_DEPLOY_METADATA() {
    return buildMeta.current;
  },
}));
const HOSTED_ORIGIN = 'https://f00dfacef00dfacef00dface--synthetic-staging.netlify.app';
const HOSTED_META = { context: 'production', deployId: 'f00dfacef00dfacef00dface', siteName: 'synthetic-staging', deployUrl: HOSTED_ORIGIN, siteUrl: null };
/** Exactly what hosted staging Functions see: URL and the job secret, no DEPLOY_URL or CONTEXT. */
function hostedRuntime(meta: Record<string, unknown> | null = { ...HOSTED_META }) {
  delete process.env.DEPLOY_URL;
  delete process.env.CONTEXT;
  process.env.URL = 'https://synthetic-staging.netlify.app';
  buildMeta.current = meta;
}
afterEach(() => {
  buildMeta.current = null;
});
vi.mock('../_shared/categorize', () => ({ categorizeTransactionWithLearning: (...a: unknown[]) => paid.categorize(...a) }));
vi.mock('../_shared/recurringDetection', () => ({ detectAndUpsertRecurringObligations: async () => ({ upserted: 0 }) }));
vi.mock('../_shared/chimeNotifications', () => ({ queueUpcomingPaymentNotifications: async () => undefined }));
vi.mock('openai', () => {
  class FakeOpenAI { chat = { completions: { create: (...a: unknown[]) => paid.openai(...a) } }; }
  return { default: FakeOpenAI, OpenAI: FakeOpenAI };
});

function respond(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}
const fakeFetch = vi.fn(async (url: string, init: RequestInit = {}) => {
  const headers: Record<string, string> = {};
  Object.entries((init.headers as Record<string, string>) || {}).forEach(([k, v]) => { headers[k.toLowerCase()] = v; });
  let body: Row | null = null;
  if (typeof init.body === 'string') { try { body = JSON.parse(init.body); } catch { body = null; } }
  const fn = String(url).match(/\/\.netlify\/functions\/([^/?]+)/)?.[1] ?? `external:${url}`;
  fnCalls.push({ url: String(url), fn, headers, body });
  if (fn === 'commit-import') return respond({ ok: true, committed: 2 });
  if (fn === 'normalize-transactions') return respond({ ok: true, completed: true, importId: IMP_A });
  // Tag HQ cb3f5ccf contract: finished only when ok && complete.
  if (fn === 'tag-categorize-committed') return respond({ ok: true, complete: true, updated: 0, total: 0, importId: body?.importId ?? null });
  return respond({ ok: true });
});

const lib = await import('../_shared/internalJobAuth');
const commit = await import('../commit-import');
const sync = await import('../smart-import-sync');
const { JOB_TOKEN_HEADER, issueJobToken, verifyOwnership, authenticateUser } = lib;

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Netlify handler / response shapes
async function invoke(h: any, headers: Record<string, string>, body: Row) {
  const res = await h({ httpMethod: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }, {});
  let json: Row = {};
  try { json = JSON.parse(res.body || '{}'); } catch { json = {}; }
  return { statusCode: res.statusCode as number, json, body: String(res.body || '') };
}
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
const approveStatement = await import('../approve-statement');
const readinessFn = await import('../import-readiness');
const readinessLib = await import('../_shared/importReadiness');
const tmLib = await import('../_shared/transactionMatch');
let workerRunSeq = 0;
/**
 * What the OCR worker does (plan 8.14): sign the document AND record that run as authoritative in the
 * server-only document_evidence_runs (one row per document; the newest run replaces the older).
 */
function workerSeal(documentId: string, userId: string, text: string, coverage: unknown, runId?: string) {
  // A Google Vision OCR text channel (non-model, independent), signed into the seal like the worker does.
  const seal = readinessLib.signDocumentEvidence(documentId, userId, text, coverage, runId ?? `job-test:${++workerRunSeq}`, 'google_vision_ocr');
  if (seal) {
    db.document_evidence_runs = [
      ...((db.document_evidence_runs || []) as Row[]).filter((r) => r.document_id !== documentId),
      { document_id: documentId, user_id: userId, run_id: seal.runId, doc_seal_sig_hash: createHash('sha256').update(seal.sig).digest('hex') },
    ];
  }
  return seal;
}
/** extracted_data as a server function loads it (with the authoritative run attached). */
const asLoaded = (documentId: string, ed: unknown) =>
  readinessLib.withAuthoritativeRun(ed, ((db.document_evidence_runs || []) as Row[]).find((r) => r.document_id === documentId) as never ?? null);
/**
 * Owner GO "SHARED IMPORT APPROVAL": a statement reaches the ledger only after the customer approves it.
 * This does what the approval card does: read the current evaluation, approve exactly that, then commit.
 * A held statement is refused at approval (409 not_approvable) and its commit returns the hold as before.
 */
/** What normalize does when it finishes: the server writer signs the evidence (owner decision 3). */
async function sealAsServer(importId: string) {
  // The OCR worker seals the document (text + page coverage) when it writes it; fixtures without one get it here.
  const imp = db.imports.find((i) => i.id === importId);
  const doc = imp ? db.user_documents.find((d) => d.id === imp.document_id) : undefined;
  if (doc && !doc.extracted_data?.docSeal) {
    // The OCR worker records real page coverage on every path (owner: missing coverage is never verified).
    const pageCoverage = doc.extracted_data?.pageCoverage ?? { pagesTotal: 1, pagesRead: 1, truncated: false, earlyStopped: false, earlyStopReason: null, incomplete: false, reason: 'all_pages_read', reader: 'embedded_text' };
    doc.extracted_data = { ...(doc.extracted_data || {}), pageCoverage, docSeal: workerSeal(String(doc.id), USER_A, '', pageCoverage) };
  }
  addE4(importId);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- fake client
  return readinessLib.writeEvidenceSeal(fakeClient as any, importId, USER_A, 'test-normalize');
}
/**
 * What normalize records for a well-formed statement: every staged row found on its own line of the statement
 * text (E4). Tests about E4 set transactionMatch themselves (including null for "not recorded").
 */
function addE4(importId: string) {
  const imp = db.imports.find((i) => i.id === importId);
  if (imp && imp.statement_breakdown_json && !('transactionMatch' in imp.statement_breakdown_json)) {
    const rows = db.transactions_staging.filter((r) => r.import_id === importId).map((r) => r.data_json);
    const text = rows.map((r) => `${r.date} ${String(r.merchant || r.description || '').toUpperCase()} ${Math.abs(Number(r.amount)).toFixed(2)}${Number(r.amount) > 0 ? ' CR' : ''}`).join(String.fromCharCode(10));
    imp.statement_breakdown_json = { ...imp.statement_breakdown_json, transactionMatch: tmLib.matchTransactions({ rows, statementText: text, rowsSource: 'claude_vision', accountClass: 'deposit' }) };
  }
}
async function commitAsCustomer(importId: string) {
  await sealAsServer(importId);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- fake client
  const loaded = await readinessLib.loadReadinessInputs(fakeClient as any, importId, USER_A);
  if (loaded.ok) {
    const r = readinessLib.evaluateReadinessFromInputs({
      extractedData: loaded.inputs.extractedData, sbd: loaded.inputs.importRow.statement_breakdown_json, stagedRows: loaded.inputs.stagedRows, importId, userId: USER_A, documentId: loaded.inputs.importRow.document_id,
      stagedFetch: loaded.inputs.stagedFetch, stagedTotals: loaded.inputs.stagedTotals,
    });
    await invoke(approveStatement.handler, { ...bearer(TOKEN_A), 'x-user-id': USER_A }, { importId, evaluationId: r.evaluationId, rowsFingerprint: r.rowsFingerprint });
  }
  return invoke(commit.handler, { ...bearer(TOKEN_A), 'x-user-id': USER_A }, { importId });
}
const writes = () => dbCalls.filter((c) => c.op !== 'select');
const txWrites = () => writes().filter((w) => w.table === 'transactions' || w.table === 'imports' || w.table === 'transactions_staging');
async function jobTokenFor(documentId: string, scope: 'normalize.run' | 'ocr.run' = 'normalize.run') {
  const a = await authenticateUser({ headers: bearer(TOKEN_A) });
  if (!a.ok) throw new Error('setup');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- fake client
  const o = await verifyOwnership(fakeClient as any, a.principal, { documentId });
  if (!o.ok) throw new Error('setup');
  return issueJobToken(o.proof, { scope, src: 'test' });
}
let logSpies: Array<ReturnType<typeof vi.spyOn>> = [];

beforeEach(() => {
  seed();
  storageFiles = []; storageCalls = [];
  failCoverageRead = false;
  dbCalls = []; fnCalls = [];
  paid.categorize.mockClear(); paid.openai.mockClear();
  process.env.INTERNAL_JOB_SIGNING_SECRET = SECRET;
  process.env.DEPLOY_URL = DEPLOY;
  // Controlled-testing configuration (owner): same-source approval is allowed here; the OFF case is tested below.
  process.env.IMPORT_SAME_SOURCE_APPROVAL_TEST = '1';
  process.env.SUPABASE_SERVICE_ROLE_KEY = SERVICE_KEY;
  delete process.env.CONTEXT;
  vi.stubGlobal('fetch', fakeFetch);
  fakeFetch.mockClear();
  logSpies = (['log', 'warn', 'error', 'info'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
});
afterEach(() => {
  logSpies.forEach((s) => s.mockRestore());
  vi.unstubAllGlobals();
  for (const k of ['INTERNAL_JOB_SIGNING_SECRET', 'DEPLOY_URL', 'CONTEXT', 'URL', 'IMPORT_SAME_SOURCE_APPROVAL_TEST']) delete process.env[k];
});

// ── commit-import ────────────────────────────────────────────────────────────
describe('commit-import — authentication', () => {
  const nothingTouched = () => {
    expect(dbCalls).toHaveLength(0);
    expect(fnCalls).toHaveLength(0);
    expect(paid.categorize).not.toHaveBeenCalled();
  };

  it('the old x-user-id-only call (as sync and ocr-background used to send) → 401, no database access', async () => {
    const r = await invoke(commit.handler, { 'x-user-id': USER_B }, { importId: IMP_B });
    expect(r.statusCode).toBe(401);
    nothingTouched();
  });

  it('the service-role key as a Bearer token → 401', async () => {
    const r = await invoke(commit.handler, { authorization: `Bearer ${SERVICE_KEY}`, 'x-user-id': USER_B }, { importId: IMP_B, userId: USER_B });
    expect(r.statusCode).toBe(401);
    expect(r.body).not.toContain(SERVICE_KEY);
    nothingTouched();
  });

  it('an invalid JWT → 401', async () => {
    expect((await invoke(commit.handler, bearer('forged'), { importId: IMP_A })).statusCode).toBe(401);
    nothingTouched();
  });

  it.each(['normalize.run', 'ocr.run'] as const)('a valid internal %s job token never authorizes a commit (even alongside a valid JWT)', async (scope) => {
    const t = await jobTokenFor(DOC_A, scope);
    dbCalls = [];
    expect((await invoke(commit.handler, { [JOB_TOKEN_HEADER]: t }, { importId: IMP_A })).statusCode).toBe(401);
    expect((await invoke(commit.handler, { [JOB_TOKEN_HEADER]: t, ...bearer(TOKEN_A) }, { importId: IMP_A })).statusCode).toBe(401);
    nothingTouched();
  });

  it('a spoofed x-user-id or body userId (another user) with a valid JWT → 403, no database access', async () => {
    expect((await invoke(commit.handler, { ...bearer(TOKEN_A), 'x-user-id': USER_B }, { importId: IMP_B })).statusCode).toBe(403);
    expect((await invoke(commit.handler, bearer(TOKEN_A), { importId: IMP_B, userId: USER_B })).statusCode).toBe(403);
    nothingTouched();
  });
});

describe('commit-import — ownership', () => {
  it.each([
    ["another user's import", IMP_B],
    ['an ownerless import', IMP_ORPHAN],
  ])('%s → 404 and no transactions, staging or import changes', async (_l, importId) => {
    const r = await invoke(commit.handler, bearer(TOKEN_A), { importId });
    expect(r.statusCode).toBe(404);
    expect(txWrites()).toHaveLength(0);
    expect(db.transactions).toHaveLength(0);
    expect(db.imports.find((i) => i.id === importId)?.status).toBe('parsed');
    expect(paid.categorize).not.toHaveBeenCalled();
    for (const c of dbCalls.filter((d) => d.table === 'imports')) expect(c.filters).toContainEqual(['user_id', USER_A]);
  });

  it("the owner's approved import commits only the owner's staged rows under the verified user id", async () => {
    const r = await commitAsCustomer(IMP_A);
    expect(r.statusCode, r.body.slice(0, 800)).toBe(200);
    expect(db.transactions.length).toBeGreaterThan(0);
    expect(db.transactions.every((t) => t.user_id === USER_A)).toBe(true);
    expect(db.transactions.some((t) => String(t.description || t.merchant || '').includes('s-b1'))).toBe(false);
    expect(db.imports.find((i) => i.id === IMP_B)?.status).toBe('parsed');
    for (const c of dbCalls.filter((d) => ['imports', 'transactions_staging', 'user_documents'].includes(d.table))) {
      expect(c.filters, `${c.table} ${c.op}`).toContainEqual(['user_id', USER_A]);
    }
  });

  // Owner 2026-11-27 (no silent page truncation), AI Architecture HQ condition: an import whose
  // statement was not read to the last page can NEVER reach committed, even when its totals match.
  it('a statement whose pages were not all read is held (parsed_unreconciled) and nothing is committed', async () => {
    const doc = db.user_documents.find((d) => d.id === DOC_A)!;
    doc.extracted_data = { pageCoverage: { pagesTotal: 14, pagesRead: 10, truncated: true, earlyStopped: false, earlyStopReason: null, incomplete: true, reason: 'page_cap' } };
    const r = await commitAsCustomer(IMP_A);
    expect(r.statusCode).toBe(422);
    expect(r.json.error).toBe('pages_not_read');
    expect(r.json.message).toBe("Pages 11–14 of this statement weren't read, so it wasn't imported. You can upload the full statement again to try reading every page.");
    expect(db.transactions).toHaveLength(0);
    expect(db.imports.find((i) => i.id === IMP_A)?.status).toBe('parsed_unreconciled');
  });

  it('complete coverage (every page read) commits as before', async () => {
    const doc = db.user_documents.find((d) => d.id === DOC_A)!;
    const cov = { pagesTotal: 3, pagesRead: 3, truncated: false, earlyStopped: false, earlyStopReason: null, incomplete: false, reason: 'all_pages_read' };
    // Signed by the OCR worker when it records it (owner decision 3); unsigned coverage is never trusted.
    doc.extracted_data = { pageCoverage: cov, docSeal: workerSeal(DOC_A, USER_A, '', cov) };
    const r = await commitAsCustomer(IMP_A);
    expect(r.statusCode, r.body.slice(0, 400)).toBe(200);
    expect(db.transactions.length).toBeGreaterThan(0);
  });

  it('pageCoverageHold wording per reason', () => {
    expect(commit.pageCoverageHold(null)).toBeNull();
    expect(commit.pageCoverageHold({ pageCoverage: { incomplete: false } })).toBeNull();
    expect(commit.pageCoverageHold({ pageCoverage: { incomplete: true, reason: 'early_stop', pagesRead: 3, pagesTotal: 4 } })?.message)
      .toBe("Page 4 of this statement wasn't read, so it wasn't imported. You can upload the full statement again to try reading every page.");
    expect(commit.pageCoverageHold({ pageCoverage: { incomplete: true, reason: 'pages_failed', pagesRead: 11, pagesTotal: 12 } })?.message)
      .toBe("Only 11 of 12 pages of this statement could be read, so it wasn't imported. You can upload a clearer copy of the full statement to try reading every page.");
    // No dead ends: never offer a "review" path, since every commit of this import is refused.
    for (const reason of ['page_cap', 'early_stop', 'pages_failed']) {
      expect(commit.pageCoverageHold({ pageCoverage: { incomplete: true, reason, pagesRead: 3, pagesTotal: 9 } })?.message).not.toMatch(/review/i);
    }
  });

  it('if page coverage cannot be read, the commit fails CLOSED (503 retryable, nothing committed)', async () => {
    failCoverageRead = true;
    const r = await commitAsCustomer(IMP_A);
    expect(r.statusCode).toBe(503);
    expect(r.json).toMatchObject({ error: 'coverage_check_unavailable', retryable: true });
    expect(db.transactions).toHaveLength(0);
  });

  // Owner gap 2 (2026-11-27): a statement stated in another currency is never imported as CAD.
  it('a statement stated in US dollars is held (parsed_unreconciled), even with matching totals', async () => {
    const imp = db.imports.find((i) => i.id === IMP_A)!;
    imp.statement_breakdown_json = { ...imp.statement_breakdown_json, statementCurrency: { code: 'USD', basis: 'printed', evidence: ['US Dollar Account'] } };
    const r = await commitAsCustomer(IMP_A);
    expect(r.statusCode).toBe(422);
    expect(r.json.error).toBe('currency_not_supported');
    expect(r.json.message).toBe("This statement is in US dollars (USD), so it wasn't imported. Only statements in Canadian dollars can be imported right now.");
    expect(db.transactions).toHaveLength(0);
    expect(imp.status).toBe('parsed_unreconciled');
  });

  it('an ASSUMED-CAD statement (no currency stated) commits as before', async () => {
    const imp = db.imports.find((i) => i.id === IMP_A)!;
    imp.statement_breakdown_json = { ...imp.statement_breakdown_json, statementCurrency: { code: 'CAD', basis: 'assumed_default', evidence: [] } };
    const r = await commitAsCustomer(IMP_A);
    expect(r.statusCode, r.body.slice(0, 400)).toBe(200);
    expect(db.transactions.length).toBeGreaterThan(0);
  });

  // Batch 1 (owner "BYTE LIVE BENCHMARK ACCEPTANCE" 2026-11-28): no circular verification; limited
  // verification is its own held state; HOW a statement was verified is recorded apart from the decision.
  it.each([
    ['no statementTotals at all', {}],
    ['only one printed total (the other was not printed → null)', { statementTotals: { totalDeducted: 12.5, totalAdded: null, source: 'claude_vision' } }],
    ['neither total printed', { statementTotals: { totalDeducted: null, totalAdded: null, source: 'claude_vision' } }],
  ])('%s → held as LIMITED verification, never reconciled, nothing committed', async (_l, sbd) => {
    const imp = db.imports.find((i) => i.id === IMP_A)!;
    imp.statement_breakdown_json = sbd;
    const r = await commitAsCustomer(IMP_A);
    expect(r.statusCode).toBe(422);
    expect(r.json.reason).toBe('no_statement_totals');
    expect(r.json.verification).toBe('limited');
    expect(r.json.message).toBe("We couldn't check this statement against printed totals because none were found on it, so it wasn't imported.");
    expect(db.transactions).toHaveLength(0);
    expect(imp.status).toBe('parsed_unreconciled');
  });

  it('totals read by the SAME reader as the rows reconcile as "same_source", never "independent"', async () => {
    const imp = db.imports.find((i) => i.id === IMP_A)!;
    imp.statement_breakdown_json = { statementTotals: { totalDeducted: 12.5, totalAdded: 300, source: 'claude_vision' }, printedTotalsCheck: { rowsSource: 'claude_vision' } };
    const r = await commitAsCustomer(IMP_A);
    expect(r.statusCode, r.body.slice(0, 400)).toBe(200);
    expect(imp.statement_breakdown_json.reconciliationVerification).toMatchObject({ state: 'same_source', reason: 'reconciled' });
  });

  it('printed totals from another channel than the rows reconcile as "independent"', async () => {
    const imp = db.imports.find((i) => i.id === IMP_A)!;
    imp.statement_breakdown_json = { statementTotals: { totalDeducted: 12.5, totalAdded: 300, source: 'closing_totals_inline' }, printedTotalsCheck: { rowsSource: 'claude_vision' } };
    const r = await commitAsCustomer(IMP_A);
    expect(r.statusCode, r.body.slice(0, 400)).toBe(200);
    expect(imp.statement_breakdown_json.reconciliationVerification).toMatchObject({ state: 'independent' });
  });

  it('printed totals that do not match the rows → held as a mismatch (unchanged), verification "failed"', async () => {
    const imp = db.imports.find((i) => i.id === IMP_A)!;
    imp.statement_breakdown_json = { statementTotals: { totalDeducted: 99, totalAdded: 300, source: 'closing_totals_inline' } };
    const r = await commitAsCustomer(IMP_A);
    expect(r.statusCode).toBe(422);
    expect(r.json).toMatchObject({ reason: 'reconciliation_failed', verification: 'failed' });
    expect(db.transactions).toHaveLength(0);
  });

  // Batch 2 (owner 2026-11-28): account-specific reconciliation at the gate. Staged rows: −12.50 (out),
  // +300.00 (in).
  it('owed account, Claude\'s totals swapped (as for the line of credit) → oriented by the basis → reconciled', async () => {
    const imp = db.imports.find((i) => i.id === IMP_A)!;
    imp.statement_breakdown_json = {
      statementTotals: { totalDeducted: 300, totalAdded: 12.5, source: 'claude_vision' },
      reconciliationBasis: { accountClass: 'owed', totalsOrientation: 'swapped', printedFiguresBalance: true, anchoredOpening: null, anchoredClosing: null },
    };
    const r = await commitAsCustomer(IMP_A);
    expect(r.statusCode, r.body.slice(0, 400)).toBe(200);
  });

  it('the swap is never applied to totals from another source than Claude, or to a deposit account', async () => {
    const imp = db.imports.find((i) => i.id === IMP_A)!;
    imp.statement_breakdown_json = {
      statementTotals: { totalDeducted: 300, totalAdded: 12.5, source: 'closing_totals_inline' },
      reconciliationBasis: { accountClass: 'owed', totalsOrientation: 'swapped', printedFiguresBalance: true, anchoredOpening: null, anchoredClosing: null },
    };
    const r = await commitAsCustomer(IMP_A);
    expect(r.statusCode).toBe(422);
    expect(db.transactions).toHaveLength(0);
  });

  it('only opening and closing balances, and they agree → LIMITED (held), never reconciled', async () => {
    const imp = db.imports.find((i) => i.id === IMP_A)!;
    imp.statement_breakdown_json = {
      statementTotals: { totalDeducted: null, totalAdded: null, openingBalance: 100, closingBalance: 387.5, source: 'claude_vision' },
      reconciliationBasis: { accountClass: 'deposit', totalsOrientation: 'unknown', printedFiguresBalance: null, anchoredOpening: 100, anchoredClosing: 387.5 },
    };
    const r = await commitAsCustomer(IMP_A);
    expect(r.statusCode).toBe(422);
    expect(r.json).toMatchObject({ reason: 'no_statement_totals', verification: 'limited' });
    expect(db.transactions).toHaveLength(0);
  });

  // Step 4: totals read from the statement's own text (a channel different from Claude's rows) decide.
  it('independent totals (universal reader) that match the rows → reconciled as "independent"', async () => {
    const imp = db.imports.find((i) => i.id === IMP_A)!;
    imp.statement_breakdown_json = {
      statementTotals: { totalDeducted: 12.5, totalAdded: 300, source: 'claude_vision' },
      printedTotalsSources: { claude_vision: { totalDeducted: 12.5, totalAdded: 300, source: 'claude_vision' }, ocr_text: { totalDeducted: 12.5, totalAdded: 300, source: 'universal_text_reader' } },
      printedTotalsCheck: { rowsSource: 'claude_vision' },
    };
    const r = await commitAsCustomer(IMP_A);
    expect(r.statusCode, r.body.slice(0, 400)).toBe(200);
    expect(imp.statement_breakdown_json.reconciliationVerification).toMatchObject({ state: 'independent' });
  });

  it("Claude's totals disagree but the rows match the independent reading → independent, with the disagreement recorded", async () => {
    const imp = db.imports.find((i) => i.id === IMP_A)!;
    imp.statement_breakdown_json = {
      statementTotals: { totalDeducted: 99, totalAdded: 300, source: 'claude_vision' },
      printedTotalsSources: { claude_vision: { totalDeducted: 99, totalAdded: 300, source: 'claude_vision' }, ocr_text: { totalDeducted: 12.5, totalAdded: 300, source: 'universal_text_reader' } },
      printedTotalsCheck: { rowsSource: 'claude_vision', comparison: 'disagree' },
    };
    const r = await commitAsCustomer(IMP_A);
    expect(r.statusCode, r.body.slice(0, 400)).toBe(200);
    expect(imp.statement_breakdown_json.reconciliationVerification).toMatchObject({
      state: 'independent', evidence: { decidedBy: 'universal_text_reader', method: 'totals', totalsComparison: 'disagree' },
    });
  });

  it('independent totals that DISAGREE with the rows hold, even when Claude\'s own totals agree (§C5)', async () => {
    const imp = db.imports.find((i) => i.id === IMP_A)!;
    imp.statement_breakdown_json = {
      statementTotals: { totalDeducted: 12.5, totalAdded: 300, source: 'claude_vision' },
      printedTotalsSources: { claude_vision: { totalDeducted: 12.5, totalAdded: 300, source: 'claude_vision' }, ocr_text: { totalDeducted: 99, totalAdded: 300, source: 'universal_text_reader' } },
      printedTotalsCheck: { rowsSource: 'claude_vision' },
    };
    const r = await commitAsCustomer(IMP_A);
    expect(r.statusCode).toBe(422);
    expect(r.json).toMatchObject({ reason: 'reconciliation_failed', verification: 'failed' });
    expect(db.transactions).toHaveLength(0);
  });

  // Step 6 (E4) first check: rows must sit inside the printed statement period (staged rows are dated 2026-10-01).
  it.each([
    ['inside the printed period', { start: '2026-09-15', end: '2026-10-14' }, 200, 'passed: printed statement period'],
    ['outside the printed period → held, never independent', { start: '2026-08-01', end: '2026-08-31' }, 422, null],
    ['no readable period → unavailable, recorded, no effect, never a pass', null, 200, 'unavailable (not checked; never counts as passed)'],
  ])('%s', async (_l, period, status, recorded) => {
    const imp = db.imports.find((i) => i.id === IMP_A)!;
    imp.statement_breakdown_json = {
      statementTotals: { totalDeducted: 12.5, totalAdded: 300, source: 'claude_vision' },
      printedTotalsSources: { ocr_text: { totalDeducted: 12.5, totalAdded: 300, source: 'universal_text_reader' } },
      printedTotalsCheck: { rowsSource: 'claude_vision' },
      ...(period ? { printedPeriodFromText: { ...period, source: 'statement_text' } } : {}),
    };
    const r = await commitAsCustomer(IMP_A);
    expect(r.statusCode, r.body.slice(0, 400)).toBe(status);
    if (status === 422) {
      expect(r.json).toMatchObject({ reason: 'rows_outside_period', verification: 'failed' });
      expect(r.json.message).toMatch(/dated outside its statement period/);
      expect(db.transactions).toHaveLength(0);
    } else {
      expect(imp.statement_breakdown_json.reconciliationVerification).toMatchObject({ state: 'independent', evidence: { periodCheck: recorded } });
    }
  });

  it('rows read from the OCR text itself: the OCR-text totals are the same channel, never "independent"', async () => {
    const imp = db.imports.find((i) => i.id === IMP_A)!;
    imp.statement_breakdown_json = {
      statementTotals: { totalDeducted: 12.5, totalAdded: 300, source: 'universal_text_reader' },
      printedTotalsSources: { ocr_text: { totalDeducted: 12.5, totalAdded: 300, source: 'universal_text_reader' } },
      printedTotalsCheck: { rowsSource: 'ocr_text' },
    };
    const r = await commitAsCustomer(IMP_A);
    expect(r.statusCode, r.body.slice(0, 400)).toBe(200);
    expect(imp.statement_breakdown_json.reconciliationVerification).toMatchObject({ state: 'same_source' });
  });
});

describe('shared import approval: one signed customer approval per statement (owner GO, design §8)', () => {
  const READY = { statementTotals: { totalDeducted: 12.5, totalAdded: 300, source: 'claude_vision' }, printedTotalsSources: { ocr_text: { totalDeducted: 12.5, totalAdded: 300, source: 'universal_text_reader' } }, printedTotalsCheck: { rowsSource: 'claude_vision' } };
  const userA = { ...bearer(TOKEN_A), 'x-user-id': USER_A };
  async function current(importId = IMP_A) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- fake client
    const l = await readinessLib.loadReadinessInputs(fakeClient as any, importId, USER_A);
    if (!l.ok) throw new Error('setup');
    return readinessLib.evaluateReadinessFromInputs({ extractedData: l.inputs.extractedData, sbd: l.inputs.importRow.statement_breakdown_json, stagedRows: l.inputs.stagedRows, importId, userId: USER_A, documentId: l.inputs.importRow.document_id, stagedFetch: l.inputs.stagedFetch, stagedTotals: l.inputs.stagedTotals });
  }
  const setReady = async () => { db.imports.find((i) => i.id === IMP_A)!.statement_breakdown_json = JSON.parse(JSON.stringify(READY)); await sealAsServer(IMP_A); };

  it('a ready statement is NOT committed without the customer approval → 409 approval_required, nothing inserted', async () => {
    await setReady();
    const r = await invoke(commit.handler, userA, { importId: IMP_A });
    expect(r.statusCode).toBe(409);
    expect(r.json.error).toBe('approval_required');
    expect(db.transactions).toHaveLength(0);
  });

  it('the legacy approve-import (approved_at only) is not a customer approval', async () => {
    await setReady();
    const legacy = await import('../approve-import');
    await invoke(legacy.handler, userA, { importId: IMP_A });
    const r = await invoke(commit.handler, userA, { importId: IMP_A });
    expect(r.json.error).toBe('approval_required');
    expect(db.transactions).toHaveLength(0);
  });

  it('approve → commit succeeds; the approval is signed and survives the verification write', async () => {
    await setReady();
    const c = await current();
    const a = await invoke(approveStatement.handler, userA, { importId: IMP_A, evaluationId: c.evaluationId, rowsFingerprint: c.rowsFingerprint });
    expect(a.statusCode).toBe(200);
    expect(a.json).toMatchObject({ approved: true, kind: 'verified_independent' });
    const again = await invoke(approveStatement.handler, userA, { importId: IMP_A, evaluationId: c.evaluationId, rowsFingerprint: c.rowsFingerprint });
    expect(again.statusCode).toBe(200); // idempotent
    const r = await invoke(commit.handler, userA, { importId: IMP_A });
    expect(r.statusCode, r.body.slice(0, 300)).toBe(200);
    const sbd = db.imports.find((i) => i.id === IMP_A)!.statement_breakdown_json;
    expect(readinessLib.approvalSignatureValid(sbd.customerApproval)).toBe(true);
    expect(sbd.reconciliationVerification).toMatchObject({ state: 'independent' });
  });

  it('an approval for an older evaluation → 409 approval_stale at approve', async () => {
    await setReady();
    const c = await current();
    const r = await invoke(approveStatement.handler, userA, { importId: IMP_A, evaluationId: 'a'.repeat(64), rowsFingerprint: c.rowsFingerprint });
    expect(r.statusCode).toBe(409);
    expect(r.json.error).toBe('approval_stale');
  });

  it('rows changed AFTER approval (concurrent modification) → commit refused, 0 inserted', async () => {
    await setReady();
    const c = await current();
    await invoke(approveStatement.handler, userA, { importId: IMP_A, evaluationId: c.evaluationId, rowsFingerprint: c.rowsFingerprint });
    const row = db.transactions_staging.find((t) => t.import_id === IMP_A)!;
    row.data_json = { ...row.data_json, description: 'CHANGED AFTER APPROVAL' };
    const r = await invoke(commit.handler, userA, { importId: IMP_A });
    expect(r.statusCode).toBe(422);
    expect(r.json.error).toBe('evidence_unverified'); // the sealed evidence is bound to the approved rows
    expect(db.transactions).toHaveLength(0);
    // A server re-read re-binds the untouched evidence to the edited rows, but the old approval stays stale.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- fake client
    const l = await readinessLib.loadReadinessInputs(fakeClient as any, IMP_A, USER_A);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- fake client
    if (l.ok) await readinessLib.refreshSealIfRowsChanged(fakeClient as any, l.inputs, IMP_A, USER_A);
    const r2 = await invoke(commit.handler, userA, { importId: IMP_A });
    // E4 (owner): the edited row is no longer on its source line → held, before the (stale) approval is even used.
    expect(r2.statusCode).toBe(422);
    expect(r2.json.error).toBe('rows_not_found_in_statement_text');
    expect(db.transactions).toHaveLength(0);
  });

  it('evidence changed AFTER approval (a browser rewrite of the record) → evidence_unverified, nothing committed', async () => {
    await setReady();
    const c = await current();
    await invoke(approveStatement.handler, userA, { importId: IMP_A, evaluationId: c.evaluationId, rowsFingerprint: c.rowsFingerprint });
    const imp = db.imports.find((i) => i.id === IMP_A)!;
    imp.statement_breakdown_json = { ...imp.statement_breakdown_json, printedTotalsSources: { ocr_text: { totalDeducted: 99, totalAdded: 300, source: 'universal_text_reader' } } };
    const r = await invoke(commit.handler, userA, { importId: IMP_A });
    expect(r.statusCode).toBe(422);
    expect(db.transactions).toHaveLength(0);
  });

  it('a held statement can never be approved → 409 not_approvable', async () => {
    const imp = db.imports.find((i) => i.id === IMP_A)!;
    imp.statement_breakdown_json = { statementTotals: { totalDeducted: 99, totalAdded: 300, source: 'claude_vision' } };
    await sealAsServer(IMP_A);
    const c = await current();
    expect(c.state).toBe('held');
    const r = await invoke(approveStatement.handler, userA, { importId: IMP_A, evaluationId: c.evaluationId, rowsFingerprint: c.rowsFingerprint });
    expect(r.statusCode).toBe(409);
    expect(r.json.error).toBe('not_approvable');
  });

  it('a statement without printed totals and without the section 3 evidence is HELD (joint review 9.9), not approvable', async () => {
    db.imports.find((i) => i.id === IMP_A)!.statement_breakdown_json = { transactionMatch: null }; // E4 not recorded
    await sealAsServer(IMP_A);
    const c = await current();
    expect(c.state).toBe('held');
    expect(c.verification).toBe('limited'); // verification stays a separate field
    expect(c.limitedApproval).toBeNull();
    expect(c.evidence.limitedEvidence).toMatchObject({ sufficient: false, e2: 'unavailable', e4: 'unavailable' });
    const r = await invoke(approveStatement.handler, userA, { importId: IMP_A, evaluationId: c.evaluationId, rowsFingerprint: c.rowsFingerprint });
    expect(r.json.error).toBe('not_approvable');
  });

  it('a forged approval written straight into the record (bad signature) is refused', async () => {
    await setReady();
    const c = await current();
    const imp = db.imports.find((i) => i.id === IMP_A)!;
    imp.statement_breakdown_json = { ...imp.statement_breakdown_json, customerApproval: { importId: IMP_A, userId: USER_A, evaluationId: c.evaluationId, rowsFingerprint: c.rowsFingerprint, kind: 'verified_independent', approvedAt: '2026-11-28T00:00:00Z', via: 'user_jwt', sig: 'f'.repeat(64) } };
    const r = await invoke(commit.handler, userA, { importId: IMP_A });
    expect(r.json.error).toBe('approval_required');
    expect(db.transactions).toHaveLength(0);
  });

  it('an internal job token cannot approve', async () => {
    await setReady();
    const c = await current();
    const job = await jobTokenFor(DOC_A);
    const r = await invoke(approveStatement.handler, { [JOB_TOKEN_HEADER]: job }, { importId: IMP_A, evaluationId: c.evaluationId, rowsFingerprint: c.rowsFingerprint });
    expect(r.statusCode).toBe(401);
  });

  it('no signing secret → nothing can be approved (fails closed), and commit refuses', async () => {
    await setReady();
    const c = await current();
    delete process.env.INTERNAL_JOB_SIGNING_SECRET;
    const a = await invoke(approveStatement.handler, userA, { importId: IMP_A, evaluationId: c.evaluationId, rowsFingerprint: c.rowsFingerprint });
    // Without the secret the evidence cannot be verified either: refused before any signing (fails closed).
    expect([409, 503]).toContain(a.statusCode);
    expect(a.json.approved).toBeUndefined();
    const r = await invoke(commit.handler, userA, { importId: IMP_A });
    expect(r.statusCode).not.toBe(200);
    expect(db.transactions).toHaveLength(0);
  });

  it('evidence never signed by the server (missing seal) → held, never approvable, never committed', async () => {
    db.imports.find((i) => i.id === IMP_A)!.statement_breakdown_json = JSON.parse(JSON.stringify(READY));
    const c = await current();
    expect(c).toMatchObject({ state: 'held', reason: 'evidence_unverified' });
    const r = await invoke(commit.handler, userA, { importId: IMP_A });
    expect(r.statusCode).toBe(422);
    expect(r.json.error).toBe('evidence_unverified');
    expect(db.transactions).toHaveLength(0);
  });

  it('a customer rewriting the signed evidence to make an unreconciled statement "pass" is refused', async () => {
    const imp = db.imports.find((i) => i.id === IMP_A)!;
    imp.statement_breakdown_json = { statementTotals: { totalDeducted: 99, totalAdded: 300, source: 'claude_vision' } };
    await sealAsServer(IMP_A); // server-signed: a mismatch (held)
    imp.statement_breakdown_json = { ...imp.statement_breakdown_json, ...JSON.parse(JSON.stringify(READY)) }; // browser rewrite
    const c = await current();
    expect(c).toMatchObject({ state: 'held', reason: 'evidence_unverified' });
    expect((c.evidence.held?.details as { seal: string }).seal).toBe('evidence_modified');
    const a = await invoke(approveStatement.handler, userA, { importId: IMP_A, evaluationId: c.evaluationId, rowsFingerprint: c.rowsFingerprint });
    expect(a.json.error).toBe('not_approvable');
    expect((await invoke(commit.handler, userA, { importId: IMP_A })).json.error).toBe('evidence_unverified');
    expect(db.transactions).toHaveLength(0);
  });

  it('a forged seal (bad signature) and a seal from another rules version are both unverified', async () => {
    await setReady();
    const imp = db.imports.find((i) => i.id === IMP_A)!;
    imp.statement_breakdown_json.evidenceSeal = { ...imp.statement_breakdown_json.evidenceSeal, sig: 'e'.repeat(64) };
    expect((await current()).reason).toBe('evidence_unverified');
    await setReady();
    imp.statement_breakdown_json.evidenceSeal = { ...imp.statement_breakdown_json.evidenceSeal, rulesVersion: 'import-readiness/v0' };
    expect((await current()).reason).toBe('evidence_unverified');
  });

  it('forged evidence can never be re-bound by a server re-read', async () => {
    await setReady();
    const imp = db.imports.find((i) => i.id === IMP_A)!;
    imp.statement_breakdown_json.printedTotalsSources = { ocr_text: { totalDeducted: 1, totalAdded: 1, source: 'universal_text_reader' } };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- fake client
    const l = await readinessLib.loadReadinessInputs(fakeClient as any, IMP_A, USER_A);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- fake client
    if (l.ok) await readinessLib.refreshSealIfRowsChanged(fakeClient as any, l.inputs, IMP_A, USER_A);
    expect((await current()).reason).toBe('evidence_unverified');
  });

  // AI Architecture HQ + Prime HQ seal reviews: the WRITER seals only what it wrote, from text it wrote.
  it('evidence rewritten between the writer\'s writes and the seal is NOT sealed (held)', async () => {
    const imp = db.imports.find((i) => i.id === IMP_A)!;
    imp.statement_breakdown_json = JSON.parse(JSON.stringify(READY));
    const whatTheWriterWrote = readinessLib.pickEvidence(READY);
    imp.statement_breakdown_json.printedTotalsSources = { ocr_text: { totalDeducted: 1, totalAdded: 1, source: 'universal_text_reader' } }; // browser rewrite
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- fake client
    const r = await readinessLib.writeEvidenceSeal(fakeClient as any, IMP_A, USER_A, 'normalize', whatTheWriterWrote);
    expect(r).toBe('evidence_mismatch');
    expect(imp.statement_breakdown_json.evidenceSeal).toBeUndefined();
    expect((await current()).reason).toBe('evidence_unverified');
  });

  it('page coverage rewritten after the OCR worker signed it → never trusted (held, and never sealed)', async () => {
    await setReady();
    const doc = db.user_documents.find((d) => d.id === DOC_A)!;
    const cov = { pagesTotal: 3, pagesRead: 1, incomplete: true, reason: 'page_cap' };
    doc.extracted_data = { pageCoverage: cov, docSeal: workerSeal(DOC_A, USER_A, '', cov) };
    await sealAsServer(IMP_A);
    doc.extracted_data = { ...doc.extracted_data, pageCoverage: { ...cov, pagesRead: 3, incomplete: false } }; // browser rewrite
    expect((await current()).reason).toBe('evidence_unverified');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- fake client
    expect(await readinessLib.writeEvidenceSeal(fakeClient as any, IMP_A, USER_A, 'normalize')).toBe('coverage_unsigned');
  });

  it('DELETING incomplete page coverage after the OCR worker sealed it is a modification too → held (Prime HQ P5)', async () => {
    await setReady();
    const doc = db.user_documents.find((d) => d.id === DOC_A)!;
    const cov = { pagesTotal: 4, pagesRead: 2, incomplete: true, reason: 'page_cap' };
    doc.extracted_data = { pageCoverage: cov, docSeal: workerSeal(DOC_A, USER_A, '', cov) };
    await sealAsServer(IMP_A);
    expect((await current()).reason).toBe('pages_not_read');
    const { pageCoverage: _gone, ...rest } = doc.extracted_data; // browser deletes the coverage
    void _gone;
    doc.extracted_data = rest;
    const c = await current();
    expect(c.state).not.toBe('ready');
    expect(c.reason).toBe('evidence_unverified');
    const r = await invoke(commit.handler, userA, { importId: IMP_A });
    expect(r.statusCode).toBe(422);
    expect(db.transactions).toHaveLength(0);
  });

  it('a sealed document with NO page coverage is never ready (owner: absence is never verified, even when signed)', async () => {
    db.imports.find((i) => i.id === IMP_A)!.statement_breakdown_json = JSON.parse(JSON.stringify(READY));
    const doc = db.user_documents.find((d) => d.id === DOC_A)!;
    doc.extracted_data = { docSeal: workerSeal(DOC_A, USER_A, '', null) };
    await sealAsServer(IMP_A);
    const c = await current();
    expect(c).toMatchObject({ state: 'held', reason: 'page_coverage_unavailable' });
    expect((await invoke(commit.handler, userA, { importId: IMP_A })).statusCode).toBe(422);
    expect(db.transactions).toHaveLength(0);
  });

  it('coverage recorded per path: Vision (≤100 pages), embedded text (pages with text), image, otherwise unavailable', () => {
    const f = readinessLib.pathPageCoverage;
    const common = { visionMaxPages: 100, textLength: 50 };
    expect(f({ ...common, isPdf: true, pageCount: 3, visionUsed: true, provider: null, pagesWithText: null })).toMatchObject({ pagesRead: 3, pagesTotal: 3, incomplete: false, reader: 'claude_vision' });
    expect(f({ ...common, isPdf: true, pageCount: 120, visionUsed: true, provider: null, pagesWithText: null })).toMatchObject({ pagesRead: 100, incomplete: true, reason: 'page_cap' });
    expect(f({ ...common, isPdf: true, pageCount: 4, visionUsed: false, provider: 'embedded_pdf_parse', pagesWithText: 4 })).toMatchObject({ pagesRead: 4, incomplete: false });
    expect(f({ ...common, isPdf: true, pageCount: 4, visionUsed: false, provider: 'embedded_pdf_parse', pagesWithText: 3 })).toMatchObject({ pagesRead: 3, incomplete: true, reason: 'pages_failed' });
    expect(f({ ...common, isPdf: true, pageCount: 4, visionUsed: false, provider: 'vision', pagesWithText: null })).toBeNull();
    expect(f({ ...common, isPdf: true, pageCount: null, visionUsed: true, provider: null, pagesWithText: null })).toBeNull();
    expect(f({ ...common, isPdf: false, pageCount: null, visionUsed: false, provider: 'vision', pagesWithText: null })).toMatchObject({ pagesRead: 1, pagesTotal: 1 });
    expect(f({ ...common, textLength: 0, isPdf: false, pageCount: null, visionUsed: false, provider: 'vision', pagesWithText: null })).toBeNull();
  });

  // Prime HQ P5: DELETION / SUBSTITUTION / REPLAY of the OCR worker's document evidence.
  describe('document evidence: deletion, substitution and replay are all held', () => {
    const FULL = { pagesTotal: 2, pagesRead: 2, truncated: false, earlyStopped: false, earlyStopReason: null, incomplete: false, reason: 'all_pages_read', reader: 'claude_vision' };
    const PART = { ...FULL, pagesRead: 1, incomplete: true, reason: 'page_cap' };
    async function sealedRun(cov: unknown, runId: string) {
      const doc = db.user_documents.find((d) => d.id === DOC_A)!;
      doc.extracted_data = { pageCoverage: cov, docSeal: workerSeal(DOC_A, USER_A, '', cov, runId) };
      db.imports.find((i) => i.id === IMP_A)!.statement_breakdown_json = JSON.parse(JSON.stringify(READY));
      addE4(IMP_A);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- fake client
      expect(await readinessLib.writeEvidenceSeal(fakeClient as any, IMP_A, USER_A, 'normalize')).toBe('sealed');
      return doc;
    }
    async function expectHeldAndNothingCommitted() {
      const c = await current();
      expect(c.state).not.toBe('ready');
      expect(c.reason).toBe('evidence_unverified');
      const r = await invoke(commit.handler, userA, { importId: IMP_A });
      expect(r.statusCode).toBe(422);
      expect(db.transactions).toHaveLength(0);
    }

    it('baseline: a genuine run is ready', async () => {
      await sealedRun(FULL, 'job-1:r1');
      expect((await current()).state).toBe('ready');
    });

    it('DELETION: removing the document seal, its signature, its text hash or its run id → held', async () => {
      for (const strip of ['docSeal', 'sig', 'textHash', 'runId'] as const) {
        const doc = await sealedRun(FULL, 'job-1:r1');
        if (strip === 'docSeal') { const { docSeal: _d, ...rest } = doc.extracted_data; void _d; doc.extracted_data = rest; }
        else { const { [strip]: _x, ...seal } = doc.extracted_data.docSeal; void _x; doc.extracted_data = { ...doc.extracted_data, docSeal: seal }; }
        await expectHeldAndNothingCommitted();
      }
    });

    it('SUBSTITUTION: a genuine seal from another document or another customer → held', async () => {
      const doc = await sealedRun(FULL, 'job-1:r1');
      doc.extracted_data = { ...doc.extracted_data, docSeal: readinessLib.signDocumentEvidence(DOC_B, USER_A, '', FULL, 'job-9:r9') };
      await expectHeldAndNothingCommitted();
      await sealedRun(FULL, 'job-1:r1');
      doc.extracted_data = { ...doc.extracted_data, docSeal: readinessLib.signDocumentEvidence(DOC_A, USER_B, '', FULL, 'job-9:r9') };
      await expectHeldAndNothingCommitted();
    });

    it('SUBSTITUTION: a mixed pair (coverage from one genuine run, seal from another) → held', async () => {
      const runPartial = readinessLib.signDocumentEvidence(DOC_A, USER_A, '', PART, 'job-1:r1');
      const doc = await sealedRun(FULL, 'job-2:r2');
      doc.extracted_data = { ...doc.extracted_data, pageCoverage: FULL, docSeal: runPartial }; // full coverage + the partial run's seal
      await expectHeldAndNothingCommitted();
    });

    it('REPLAY: an older genuine document seal put back after a newer run → held (the import seal pins the run)', async () => {
      const first = await sealedRun(FULL, 'job-1:r1');
      const oldSeal = first.extracted_data.docSeal;
      await sealedRun(FULL, 'job-2:r2'); // reprocessed: a new run, the import is re-sealed over it
      expect((await current()).state).toBe('ready');
      const doc = db.user_documents.find((d) => d.id === DOC_A)!;
      doc.extracted_data = { ...doc.extracted_data, docSeal: oldSeal }; // genuine, but from the earlier run
      await expectHeldAndNothingCommitted();
    });

    // Plan 8.14 PRODUCTION BLOCKER closed by the server-only authoritative run (document_evidence_runs).
    it('RESTORE: a complete, consistent OLDER evidence set (document + import evidence + import seal) → held', async () => {
      await sealedRun(FULL, 'job-1:r1');
      const doc = db.user_documents.find((d) => d.id === DOC_A)!;
      const imp = db.imports.find((i) => i.id === IMP_A)!;
      const olderDoc = JSON.parse(JSON.stringify(doc.extracted_data));
      const olderImport = JSON.parse(JSON.stringify(imp.statement_breakdown_json));
      expect((await current()).state).toBe('ready');
      await sealedRun(FULL, 'job-2:r2'); // a newer genuine read; the authoritative run moves to r2
      doc.extracted_data = olderDoc; // the browser restores the whole earlier set, all of it genuine
      imp.statement_breakdown_json = olderImport;
      await expectHeldAndNothingCommitted();
    });

    it('a genuine seal with NO authoritative record (older documents, or the record missing) → held, never auto-trusted', async () => {
      await sealedRun(FULL, 'job-1:r1');
      db.document_evidence_runs = [];
      await expectHeldAndNothingCommitted();
    });

    it('a record for another customer, another document, or a different signature → held', async () => {
      for (const tamper of [
        (r: Row) => ({ ...r, user_id: USER_B }),
        (r: Row) => ({ ...r, document_id: DOC_B }),
        (r: Row) => ({ ...r, doc_seal_sig_hash: 'f'.repeat(64) }),
        (r: Row) => ({ ...r, run_id: 'job-9:r9' }),
      ]) {
        await sealedRun(FULL, 'job-1:r1');
        db.document_evidence_runs = (db.document_evidence_runs as Row[]).map(tamper);
        await expectHeldAndNothingCommitted();
      }
    });

    it('CONCURRENT reads of one document: whichever order the writes interleave in, record ≠ seal → held (never a mix)', async () => {
      const doc = db.user_documents.find((d) => d.id === DOC_A)!;
      // Run A records, run B records + writes its seal, run A writes its seal last.
      const a = readinessLib.signDocumentEvidence(DOC_A, USER_A, '', FULL, 'job-A:ra')!;
      workerSeal(DOC_A, USER_A, '', FULL, 'job-A:ra');
      const b = workerSeal(DOC_A, USER_A, '', FULL, 'job-B:rb')!;
      doc.extracted_data = { pageCoverage: FULL, docSeal: b };
      db.imports.find((i) => i.id === IMP_A)!.statement_breakdown_json = JSON.parse(JSON.stringify(READY));
      doc.extracted_data = { pageCoverage: FULL, docSeal: a };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- fake client
      expect(await readinessLib.writeEvidenceSeal(fakeClient as any, IMP_A, USER_A, 'normalize')).toBe('coverage_unsigned');
      await expectHeldAndNothingCommitted();
    });

    it('REPLAY: an older genuine run whose coverage was incomplete cannot be swapped in for a later one either', async () => {
      const partial = await sealedRun(PART, 'job-1:r1');
      const partialEvidence = { ...partial.extracted_data };
      const doc = await sealedRun(FULL, 'job-2:r2');
      doc.extracted_data = partialEvidence; // a fully consistent older document pair; the import seal is the newer run's
      await expectHeldAndNothingCommitted();
    });
  });

  it('a document never sealed by the OCR worker (older uploads) is unverified → held (reprocessing path)', async () => {
    db.imports.find((i) => i.id === IMP_A)!.statement_breakdown_json = JSON.parse(JSON.stringify(READY));
    const doc = db.user_documents.find((d) => d.id === DOC_A)!;
    doc.extracted_data = {};
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- fake client
    expect(await readinessLib.writeEvidenceSeal(fakeClient as any, IMP_A, USER_A, 'normalize')).toBe('coverage_unsigned');
    expect((await current()).reason).toBe('evidence_unverified');
  });

  it('document text: only the text the OCR worker signed is trusted; any edit after OCR is not', () => {
    const text = ['Statement period 2026-03-01 to 2026-03-31', 'Total withdrawals 12.50', 'Total deposits 300.00'].join('\n');
    const docSeal = workerSeal(DOC_A, USER_A, text, null);
    expect(readinessLib.documentTextVerified(DOC_A, USER_A, text, asLoaded(DOC_A, { docSeal }))).toBe(true);
    expect(readinessLib.documentTextVerified(DOC_A, USER_A, text.replace('12.50', '99.00'), asLoaded(DOC_A, { docSeal }))).toBe(false);
    expect(readinessLib.documentTextVerified(DOC_A, USER_B, text, asLoaded(DOC_A, { docSeal }))).toBe(false); // another customer
    expect(readinessLib.documentTextVerified(DOC_A, USER_A, text, asLoaded(DOC_A, {}))).toBe(false); // unsigned
    // A genuine seal WITHOUT the server's run record (stored JSON alone, as the browser could restore it) → not trusted.
    expect(readinessLib.documentTextVerified(DOC_A, USER_A, text, { docSeal })).toBe(false);
  });

  it('normalize seals only from trusted text: request text only from an internal job, stored text only when OCR-signed', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '..', 'normalize-transactions.ts'), 'utf8');
    expect(src).toMatch(/let documentTextTrusted = transientTextPathActive\s*\?\s*options\?\.callerVia === 'job_token'\s*:\s*documentTextVerified\(/);
    expect(src).toMatch(/const sealed = !documentTextTrusted\s*\?\s*'document_text_unsigned'\s*:\s*await writeEvidenceSeal\(sb, String\(importRecord\.id\), userIdText, 'normalize', evidenceWritten\)/);
    expect(src).toMatch(/callerVia: authz\.via/);
    expect(src).toMatch(/for \(const k of EVIDENCE_SBD_KEYS\) delete resetSbd\[k\];/);
  });

  // P4 (joint review 9.9, binding): Prime HQ + AI Architecture HQ.
  describe('P4: limited-verification approval', () => {
    const rows = (amounts: number[]) => amounts.map((a, i) => ({ id: `r${i}`, import_id: IMP_A, user_id: USER_A, data_json: { amount: a, date: '2026-03-0' + (i + 1) } }));
    const indep = (open: number, close: number) => ({ printedTotalsSources: { ocr_text: { source: 'universal_text_reader', openingBalance: open, closingBalance: close, totalDeducted: null, totalAdded: null, accountClass: 'deposit' } }, printedTotalsCheck: { rowsSource: 'claude_vision' } });

    it('E1 is computed from the INDEPENDENT reading only; Claude\'s own balances or a same-channel reading never count', () => {
      const f = readinessLib.statementLimitedEvidence;
      // deposit: 100 - 12.50 + 300 = 387.50
      expect(f({ sbd: indep(100, 387.5), stagedRows: rows([-12.5, 300]) as never, coverageComplete: true, textIndependent: true }).e1).toBe('pass');
      expect(f({ sbd: indep(100, 387.6), stagedRows: rows([-12.5, 300]) as never, coverageComplete: true, textIndependent: true }).e1).toBe('fail'); // > $0.05
      // Arch HQ: balances read from a MODEL transcription (Claude PDF fallback text) are never independent.
      expect(f({ sbd: indep(100, 387.5), stagedRows: rows([-12.5, 300]) as never, coverageComplete: true, textIndependent: false }).e1).toBe('unavailable');
      expect(f({ sbd: { ...indep(100, 387.5), printedTotalsCheck: { rowsSource: 'ocr_text' } }, stagedRows: rows([-12.5, 300]) as never, coverageComplete: true, textIndependent: true }).e1).toBe('unavailable');
      expect(f({ sbd: { printedTotalsSources: { claude_vision: { openingBalance: 100, closingBalance: 387.5, source: 'claude_vision' } }, printedTotalsCheck: { rowsSource: 'claude_vision' } }, stagedRows: rows([-12.5, 300]) as never, coverageComplete: true, textIndependent: true }).e1).toBe('unavailable');
    });

    it('E1 + E3 alone are NOT sufficient (E2 / E4 required): held, not approvable even WITH an acknowledgement', async () => {
      db.imports.find((i) => i.id === IMP_A)!.statement_breakdown_json = { ...JSON.parse(JSON.stringify(indep(100, 387.5))), transactionMatch: null };
      await sealAsServer(IMP_A);
      const c = await current();
      expect(c.reason).toBe('no_statement_totals');
      expect(c.evidence.limitedEvidence).toMatchObject({ e3: true, e1: 'pass', sufficient: false });
      expect(c.state).toBe('held');
      const r = await invoke(approveStatement.handler, userA, { importId: IMP_A, evaluationId: c.evaluationId, rowsFingerprint: c.rowsFingerprint, acknowledgement: { kind: 'limited_verification', confirms: ['transactions_reviewed'] } });
      expect(r.statusCode).toBe(409);
      expect(r.json.error).toBe('not_approvable');
      expect(db.transactions).toHaveLength(0);
    });

    it('E1 + E3 + E4 (one-to-one match from the statement text) → LIMITED, approvable only WITH transactions_reviewed; an edited row → held again', async () => {
      const tmLib = await import('../_shared/transactionMatch');
      const staged = db.transactions_staging.filter((r) => r.import_id === IMP_A).map((r) => r.data_json);
      const text = ['2026-10-01 MERCHANT S-A1 12.50', '2026-10-01 MERCHANT S-A2 300.00 CR'].join('\n');
      const tm = tmLib.matchTransactions({ rows: staged, statementText: text, rowsSource: 'claude_vision', accountClass: 'deposit' })!;
      expect(tm.pass).toBe(true);
      db.imports.find((i) => i.id === IMP_A)!.statement_breakdown_json = { ...JSON.parse(JSON.stringify(indep(100, 387.5))), transactionMatch: tm };
      await sealAsServer(IMP_A);
      const c = await current();
      expect(c.evidence.limitedEvidence).toMatchObject({ e3: true, e1: 'pass', e4: 'pass', sufficient: true });
      expect(c).toMatchObject({ state: 'limited', limitedApproval: 'limited', approvable: true, requiredConfirmations: ['transactions_reviewed'] });
      expect(c.evidence.transactionMatch).toMatchObject({ rows: 2, matched: 2, current: 'pass' });
      // Customer confirmation never REPLACES the evidence, and the evidence never replaces the confirmation.
      const noAck = await invoke(approveStatement.handler, userA, { importId: IMP_A, evaluationId: c.evaluationId, rowsFingerprint: c.rowsFingerprint });
      expect(noAck.statusCode).toBe(409);
      expect(noAck.json).toMatchObject({ error: 'confirmations_required', requiredConfirmations: ['transactions_reviewed'] });
      const wrongAck = await invoke(approveStatement.handler, userA, { importId: IMP_A, evaluationId: c.evaluationId, rowsFingerprint: c.rowsFingerprint, acknowledgement: { kind: 'limited_verification', confirms: ['transactions_reviewed', 'currency_confirmed'] } });
      expect(wrongAck.statusCode).toBe(409);
      const ok = await invoke(approveStatement.handler, userA, { importId: IMP_A, evaluationId: c.evaluationId, rowsFingerprint: c.rowsFingerprint, acknowledgement: { kind: 'limited_verification', confirms: ['transactions_reviewed'] } });
      expect(ok.statusCode).toBe(200);
      expect(ok.json.kind).toBe('limited');
      expect(db.imports.find((i) => i.id === IMP_A)!.statement_breakdown_json.customerApproval).toMatchObject({ kind: 'limited', confirms: ['transactions_reviewed'] });
      // A staged row edited after approval loses its E4 match → held → commit refuses.
      const row = db.transactions_staging.find((r) => r.id === 's-a1')!;
      row.data_json = { ...row.data_json, amount: -13.5 };
      const after = await current();
      expect(after.state).toBe('held');
      expect((await invoke(commit.handler, userA, { importId: IMP_A })).statusCode).not.toBe(200);
      expect(db.transactions).toHaveLength(0);
    });

    it('E1 + E3 + E4 approved with the acknowledgement → commit succeeds as a limited import', async () => {
      const tmLib = await import('../_shared/transactionMatch');
      const staged = db.transactions_staging.filter((r) => r.import_id === IMP_A).map((r) => r.data_json);
      const text = ['2026-10-01 MERCHANT S-A1 12.50', '2026-10-01 MERCHANT S-A2 300.00 CR'].join('\n');
      const tm = tmLib.matchTransactions({ rows: staged, statementText: text, rowsSource: 'claude_vision', accountClass: 'deposit' })!;
      db.imports.find((i) => i.id === IMP_A)!.statement_breakdown_json = { ...JSON.parse(JSON.stringify(indep(100, 387.5))), transactionMatch: tm };
      await sealAsServer(IMP_A);
      const c = await current();
      expect((await invoke(approveStatement.handler, userA, { importId: IMP_A, evaluationId: c.evaluationId, rowsFingerprint: c.rowsFingerprint, acknowledgement: { kind: 'limited_verification', confirms: ['transactions_reviewed'] } })).statusCode).toBe(200);
      const r = await invoke(commit.handler, userA, { importId: IMP_A });
      expect(r.statusCode).toBe(200);
      expect(db.transactions.length).toBe(2);
    });

    it('a mandatory hold (pages not read) is never overridden by evidence or confirmation', async () => {
      const tmLib = await import('../_shared/transactionMatch');
      const staged = db.transactions_staging.filter((r) => r.import_id === IMP_A).map((r) => r.data_json);
      const tm = tmLib.matchTransactions({ rows: staged, statementText: ['2026-10-01 MERCHANT S-A1 12.50', '2026-10-01 MERCHANT S-A2 300.00 CR'].join('\n'), rowsSource: 'claude_vision', accountClass: 'deposit' })!;
      const doc = db.user_documents.find((d) => d.id === DOC_A)!;
      const part = { pagesTotal: 3, pagesRead: 2, truncated: true, earlyStopped: false, earlyStopReason: null, incomplete: true, reason: 'page_cap' };
      doc.extracted_data = { pageCoverage: part, docSeal: workerSeal(DOC_A, USER_A, '', part) };
      db.imports.find((i) => i.id === IMP_A)!.statement_breakdown_json = { ...JSON.parse(JSON.stringify(indep(100, 387.5))), transactionMatch: tm };
      await sealAsServer(IMP_A);
      const c = await current();
      expect(c).toMatchObject({ state: 'held', reason: 'pages_not_read', approvable: false });
      const r = await invoke(approveStatement.handler, userA, { importId: IMP_A, evaluationId: c.evaluationId, rowsFingerprint: c.rowsFingerprint, acknowledgement: { kind: 'limited_verification', confirms: ['transactions_reviewed'] } });
      expect(r.json.error).toBe('not_approvable');
    });

    it('an unexpected verification value on a ready evaluation is not approvable (Arch nit)', () => {
      const base = { state: 'ready', reason: 'reconciled', evidence: {}, rowsFingerprint: 'f', evaluationId: 'e', version: 'v', limitedApproval: null, requiredConfirmations: [] };
      expect(readinessLib.approvalKindFor({ ...base, verification: 'failed' } as never)).toBeNull();
      expect(readinessLib.approvalKindFor({ ...base, verification: null } as never)).toBeNull();
      expect(readinessLib.approvalKindFor({ ...base, verification: 'limited' } as never)).toBeNull();
    });

    it('mechanics: kinds are closed and distinct; a statement limited approval is never customer_attested', () => {
      const base = { state: 'limited', verification: 'limited', reason: 'no_statement_totals', evidence: {}, rowsFingerprint: 'f', evaluationId: 'e', version: 'v' };
      expect(readinessLib.approvalKindFor({ ...base, limitedApproval: 'limited', requiredConfirmations: ['transactions_reviewed'] } as never)).toBe('limited');
      expect(readinessLib.approvalKindFor({ ...base, limitedApproval: 'customer_attested', requiredConfirmations: ['transactions_reviewed'] } as never)).toBe('customer_attested');
      expect(readinessLib.approvalKindFor({ ...base, limitedApproval: null, requiredConfirmations: [] } as never)).toBeNull();
      expect(readinessLib.approvalKindFor({ ...base, state: 'held', limitedApproval: 'limited', requiredConfirmations: [] } as never)).toBeNull();
    });

    it('mechanics: the confirmations are a SET signed into the approval; forged / partial / extra / old confirms → stale at commit', () => {
      const cur = { state: 'limited', verification: 'limited', reason: 'no_statement_totals', evidence: {}, rowsFingerprint: 'f'.repeat(64), evaluationId: 'e'.repeat(64), version: 'v', limitedApproval: 'limited', requiredConfirmations: ['currency_confirmed', 'transactions_reviewed'] } as never;
      const sign = (confirms: string[]) => readinessLib.signApproval({ importId: IMP_A, userId: USER_A, evaluationId: 'e'.repeat(64), rowsFingerprint: 'f'.repeat(64), kind: 'limited', confirms, approvedAt: '2026-11-28T00:00:00Z', via: 'user_jwt' })!;
      const ctx = { importId: IMP_A, userId: USER_A };
      expect(readinessLib.approvalCheck(sign(['transactions_reviewed', 'currency_confirmed']), cur, ctx)).toEqual({ ok: true }); // order-independent set
      expect(readinessLib.approvalCheck(sign(['transactions_reviewed']), cur, ctx)).toMatchObject({ ok: false, code: 'approval_stale' }); // partial
      expect(readinessLib.approvalCheck(sign(['transactions_reviewed', 'currency_confirmed', 'mapping_confirmed']), cur, ctx)).toMatchObject({ ok: false, code: 'approval_stale' }); // extra
      const forged = { ...sign(['transactions_reviewed']), confirms: ['currency_confirmed', 'transactions_reviewed'] }; // edited after signing
      expect(readinessLib.approvalCheck(forged, cur, ctx)).toMatchObject({ ok: false, code: 'approval_required' });
      const kindSwap = { ...sign(['currency_confirmed', 'transactions_reviewed']), kind: 'customer_attested' };
      expect(readinessLib.approvalCheck(kindSwap, cur, ctx)).toMatchObject({ ok: false, code: 'approval_required' });
      expect(readinessLib.sameConfirmations(['a', 'a'], ['a'])).toBe(false); // duplicates are not a set match
    });
  });

  // Owner (2026-11-28): same-source reconciliation is approvable only in controlled testing (server flag, default OFF).
  describe('same-source approval: controlled testing only', () => {
    const SAME = { statementTotals: { totalDeducted: 12.5, totalAdded: 300, source: 'claude_vision' }, printedTotalsCheck: { rowsSource: 'claude_vision' } };
    const setSame = async () => { db.imports.find((i) => i.id === IMP_A)!.statement_breakdown_json = JSON.parse(JSON.stringify(SAME)); await sealAsServer(IMP_A); };

    it('flag OFF (default, any other value): held same_source_test_only, approvable false, approve AND commit refuse', async () => {
      for (const v of [undefined, '', 'true', 'TRUE', '0', ' 1']) {
        if (v === undefined) delete process.env.IMPORT_SAME_SOURCE_APPROVAL_TEST; else process.env.IMPORT_SAME_SOURCE_APPROVAL_TEST = v;
        await setSame();
        const c = await current();
        expect(c.verification, String(v)).toBe('same_source');
        expect(c).toMatchObject({ state: 'held', approvable: false, notApprovableReason: 'same_source_test_only' });
        const a = await invoke(approveStatement.handler, userA, { importId: IMP_A, evaluationId: c.evaluationId, rowsFingerprint: c.rowsFingerprint });
        expect(a.statusCode, String(v)).toBe(409);
        expect(a.json.error).toBe('not_approvable');
      }
      expect(db.transactions).toHaveLength(0);
    });

    it('approved while ON, flag turned OFF before commit → commit refuses (it re-checks), nothing inserted', async () => {
      await setSame();
      const c = await current();
      expect(c).toMatchObject({ state: 'ready', approvable: true, notApprovableReason: null });
      expect((await invoke(approveStatement.handler, userA, { importId: IMP_A, evaluationId: c.evaluationId, rowsFingerprint: c.rowsFingerprint })).statusCode).toBe(200);
      delete process.env.IMPORT_SAME_SOURCE_APPROVAL_TEST;
      const r = await invoke(commit.handler, userA, { importId: IMP_A });
      expect(r.statusCode).not.toBe(200);
      expect(db.transactions).toHaveLength(0);
    });

    it('approvable === what approve-statement accepts, for every case (the card can never disagree with the server)', async () => {
      const cases: Array<[string, () => Promise<void>, string | undefined]> = [
        ['independent', async () => { db.imports.find((i) => i.id === IMP_A)!.statement_breakdown_json = JSON.parse(JSON.stringify(READY)); await sealAsServer(IMP_A); }, undefined],
        ['same-source, flag on', setSame, '1'],
        ['same-source, flag off', setSame, undefined],
        ['no printed totals', async () => { db.imports.find((i) => i.id === IMP_A)!.statement_breakdown_json = {}; await sealAsServer(IMP_A); }, undefined],
        ['unsigned', async () => { db.imports.find((i) => i.id === IMP_A)!.statement_breakdown_json = JSON.parse(JSON.stringify(READY)); }, undefined],
      ];
      for (const [name, setup, flag] of cases) {
        seed();
        if (flag) process.env.IMPORT_SAME_SOURCE_APPROVAL_TEST = flag; else delete process.env.IMPORT_SAME_SOURCE_APPROVAL_TEST;
        await setup();
        const c = await current();
        const a = await invoke(approveStatement.handler, userA, { importId: IMP_A, evaluationId: c.evaluationId, rowsFingerprint: c.rowsFingerprint });
        expect(a.statusCode === 200, name).toBe(c.approvable);
        if (!c.approvable) expect(c.notApprovableReason, name).toBeTruthy();
      }
    });
  });

  // Owner decision "INDEPENDENT EVIDENCE" (Prime HQ + Arch HQ acceptance bar): independently reconciled totals with
  // transaction evidence UNAVAILABLE (decided from the text only) → LIMITED, never ready / verified, with two
  // separate confirmations. Each condition below fails on its own.
  describe('E4 unavailable + independent totals → limited (owner), and every condition is required', () => {
    const UNAVAIL = (rows: number) => ({ version: 'transaction-match/v1', channel: 'statement_text', rowsSource: 'claude_vision', rows, matched: 0, directionUnconfirmed: 0, unmatched: 0, matchedKeys: [], pass: false, status: 'unavailable', unavailableReason: 'no_candidate_lines' });
    const setUnavailable = async (extra: Record<string, unknown> = {}) => {
      db.imports.find((i) => i.id === IMP_A)!.statement_breakdown_json = { ...JSON.parse(JSON.stringify(READY)), transactionMatch: UNAVAIL(2), ...extra };
      await sealAsServer(IMP_A);
    };
    const BOTH = ['limited_verification_confirmed', 'transactions_reviewed'];
    const approve = (c: { evaluationId: string; rowsFingerprint: string }, confirms?: string[]) => invoke(approveStatement.handler, userA, {
      importId: IMP_A, evaluationId: c.evaluationId, rowsFingerprint: c.rowsFingerprint,
      ...(confirms ? { acknowledgement: { kind: 'limited_verification', confirms } } : {}),
    });

    it('all conditions met → limited (kind limited, verification stays independent, never ready); approve needs BOTH confirmations; commit succeeds', async () => {
      await setUnavailable();
      const c = await current();
      expect(c).toMatchObject({ state: 'limited', reason: 'transaction_check_unavailable', verification: 'independent', limitedApproval: 'limited', approvable: true, requiredConfirmations: BOTH });
      expect((await approve(c)).json.error).toBe('confirmations_required');
      expect((await approve(c, ['transactions_reviewed'])).statusCode).toBe(409); // 6: the limited confirmation alone missing
      expect((await approve(c, ['limited_verification_confirmed'])).statusCode).toBe(409); // 5: the review alone missing
      const ok = await approve(c, BOTH);
      expect(ok.statusCode).toBe(200);
      expect(ok.json.kind).toBe('limited');
      expect((await invoke(commit.handler, userA, { importId: IMP_A })).statusCode).toBe(200);
    });

    it('1. totals NOT independently reconciled (text from a MODEL transcription, e.g. the Claude PDF fallback) → not approvable', async () => {
      await setUnavailable();
      const doc = db.user_documents.find((d) => d.id === DOC_A)!;
      const cov = doc.extracted_data.pageCoverage;
      const s = readinessLib.signDocumentEvidence(DOC_A, USER_A, '', cov, 'job-m:1', 'claude_pdf_text')!;
      db.document_evidence_runs = [{ document_id: DOC_A, user_id: USER_A, run_id: s.runId, doc_seal_sig_hash: createHash('sha256').update(s.sig).digest('hex') }];
      doc.extracted_data = { pageCoverage: cov, docSeal: s };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- fake client
      await readinessLib.writeEvidenceSeal(fakeClient as any, IMP_A, USER_A, 'normalize');
      const c = await current();
      expect(c.verification).not.toBe('independent');
      expect(c.approvable).toBe(false);
      expect(c.state).not.toBe('limited');
    });

    it('a FORGED text channel (model text relabelled as Google OCR after signing) → the seal is invalid → held', async () => {
      await setUnavailable();
      const doc = db.user_documents.find((d) => d.id === DOC_A)!;
      const cov = doc.extracted_data.pageCoverage;
      const s = readinessLib.signDocumentEvidence(DOC_A, USER_A, '', cov, 'job-m:2', 'claude_pdf_text')!;
      db.document_evidence_runs = [{ document_id: DOC_A, user_id: USER_A, run_id: s.runId, doc_seal_sig_hash: createHash('sha256').update(s.sig).digest('hex') }];
      doc.extracted_data = { pageCoverage: cov, docSeal: { ...s, textChannel: 'google_vision_ocr' } };
      expect(readinessLib.documentSealValid(DOC_A, USER_A, asLoaded(DOC_A, doc.extracted_data))).toBe(false);
      expect(await current()).toMatchObject({ state: 'held', reason: 'evidence_unverified', approvable: false });
    });

    it('2. page coverage incomplete → held pages_not_read, not approvable', async () => {
      const doc = db.user_documents.find((d) => d.id === DOC_A)!;
      const part = { pagesTotal: 3, pagesRead: 2, truncated: true, earlyStopped: false, earlyStopReason: null, incomplete: true, reason: 'page_cap' };
      doc.extracted_data = { pageCoverage: part, docSeal: workerSeal(DOC_A, USER_A, '', part) };
      await setUnavailable();
      expect(await current()).toMatchObject({ state: 'held', reason: 'pages_not_read', approvable: false });
    });

    it('3a. a known transaction discrepancy (E4 FAIL: candidate lines, rows not on them) → held, never limited', async () => {
      await setUnavailable({ transactionMatch: { ...UNAVAIL(2), status: 'fail', unavailableReason: null } });
      expect(await current()).toMatchObject({ state: 'held', approvable: false });
      expect((await current()).evidence.held?.code).toBe('rows_not_found_in_statement_text');
    });

    it('3b. rows outside the printed statement period → held, never limited', async () => {
      await setUnavailable({ printedPeriodFromText: { start: '2025-01-01', end: '2025-01-31', basis: 'printed_range' } });
      const c = await current();
      expect(c.state).toBe('held');
      expect(c.approvable).toBe(false);
      expect(c.evidence.held?.code).toBe('rows_outside_period');
    });

    it('4a. another safeguard failing (evidence modified after sealing) → held', async () => {
      await setUnavailable();
      db.imports.find((i) => i.id === IMP_A)!.statement_breakdown_json.transactionMatch = { ...UNAVAIL(2), unavailableReason: 'rows_from_text' };
      expect(await current()).toMatchObject({ state: 'held', reason: 'evidence_unverified', approvable: false });
    });

    it('4b. another safeguard failing (statement in US dollars) → held', async () => {
      await setUnavailable({ statementCurrency: { code: 'USD', basis: 'printed' } });
      const c = await current();
      expect(c).toMatchObject({ state: 'held', approvable: false });
      expect(c.evidence.held?.code).toBe('currency_not_supported');
    });

    it('E4 never recorded (a processing failure) is not "unavailable" → held transaction_check_not_recorded', async () => {
      await setUnavailable({ transactionMatch: null });
      const c = await current();
      expect(c).toMatchObject({ state: 'held', approvable: false });
      expect(c.evidence.held?.code).toBe('transaction_check_not_recorded');
    });

    it('assumed CAD adds currency_confirmed to the required set', async () => {
      await setUnavailable({ statementCurrency: { code: 'CAD', basis: 'assumed_default' } });
      expect((await current()).requiredConfirmations).toEqual(['currency_confirmed', 'limited_verification_confirmed', 'transactions_reviewed']);
    });
  });

  // E5 Tier A end to end (plan 10.7 / 10.8): accept by id only; text_only rows → held rows_corrected_from_text.
  describe('E5: applying a re-read suggestion', () => {
    const NL = String.fromCharCode(10);
    const reread = () => import('../apply-reread-suggestion');
    // Statement text shows 13.50 for s-a1 where the rows read 12.50 (a misread): E4 fails with one suggestion.
    async function setMisread() {
      const rows = db.transactions_staging.filter((r) => r.import_id === IMP_A).map((r) => r.data_json);
      const text = ['2026-10-01 MERCHANT S-A1 13.50', '2026-10-01 MERCHANT S-A2 300.00 CR'].join(NL);
      const tm = tmLib.matchTransactions({ rows, statementText: text, rowsSource: 'claude_vision', accountClass: 'deposit' });
      // The statement's own printed totals are the true ones (13.50 deducted); the rows misread 12.50.
      const sbdTotals = { statementTotals: { totalDeducted: 13.5, totalAdded: 300, source: 'claude_vision' }, printedTotalsSources: { ocr_text: { totalDeducted: 13.5, totalAdded: 300, source: 'universal_text_reader' } }, printedTotalsCheck: { rowsSource: 'claude_vision' } };
      db.imports.find((i) => i.id === IMP_A)!.statement_breakdown_json = { ...sbdTotals, transactionMatch: tm };
      await sealAsServer(IMP_A);
      return tm;
    }
    const call = async (b: Record<string, unknown>, h: Record<string, string> = userA) => invoke((await reread()).handler, h, b);

    it('accept by id → the sealed value is applied with a text_only marker; held rows_corrected_from_text (never matched, never approvable)', async () => {
      const tm = await setMisread();
      const before = await current();
      expect(before.state).toBe('held'); // the misread row fails the printed totals first
      expect(before.evidence.held?.code).toBe('reconciliation_failed');
      const sug = tm.suggestions![0];
      const r = await call({ importId: IMP_A, suggestionId: sug.id, decision: 'accept', evaluationId: before.evaluationId, amount: -999 }); // a body amount is ignored
      expect(r.statusCode).toBe(200);
      const row = db.transactions_staging.find((x) => x.id === 's-a1')!;
      expect(row.data_json).toMatchObject({ amount: -13.5, secondReadingAgreed: false, acceptedBy: USER_A, correctedFrom: { suggestionId: sug.id, source: 'statement_text' } });
      const after = await current();
      expect(after).toMatchObject({ state: 'held', approvable: false });
      expect(after.evidence.held).toMatchObject({ code: 'rows_corrected_from_text', details: { corrected: 1 } });
      expect(after.evaluationId).not.toBe(before.evaluationId);
      // R2: the same suggestion twice → 409; a stale evaluation → 409.
      expect((await call({ importId: IMP_A, suggestionId: sug.id, decision: 'accept', evaluationId: after.evaluationId })).statusCode).toBe(409);
    });

    it('readiness serves the suggestions for the panel (sealed values; decision from the SIGNED record)', async () => {
      const tm = await setMisread();
      const c = await current();
      expect(c.evidence.rereadSuggestions).toEqual([{ id: tm.suggestions![0].id, kind: 'amount', statementValue: -13.5, byteValue: -12.5, row: { date: '2026-10-01', description: 'Merchant s-a1', amount: -12.5 }, decision: null }]);
      await call({ importId: IMP_A, suggestionId: tm.suggestions![0].id, decision: 'keep', evaluationId: c.evaluationId });
      expect((await current()).evidence.rereadSuggestions![0].decision).toBe('keep');
    });

    it('stale evaluation, unknown id, job token, no JWT → refused; nothing changes', async () => {
      const tm = await setMisread();
      const c = await current();
      const id = tm.suggestions![0].id;
      expect((await call({ importId: IMP_A, suggestionId: id, decision: 'accept', evaluationId: 'e'.repeat(64) })).json.error).toBe('suggestion_stale');
      expect((await call({ importId: IMP_A, suggestionId: 'f'.repeat(32), decision: 'accept', evaluationId: c.evaluationId })).json.error).toBe('suggestion_stale');
      const tok = await jobTokenFor(DOC_A, 'ocr.run');
      expect((await call({ importId: IMP_A, suggestionId: id, decision: 'accept', evaluationId: c.evaluationId }, { ...userA, [JOB_TOKEN_HEADER]: tok })).statusCode).toBe(401);
      expect((await call({ importId: IMP_A, suggestionId: id, decision: 'accept', evaluationId: c.evaluationId }, {})).statusCode).toBe(401);
      expect(db.transactions_staging.find((x) => x.id === 's-a1')!.data_json.amount).toBe(-12.5);
    });

    it('a decision recorded (even Keep, rows unchanged) changes the evaluation, so an earlier approval no longer applies (Arch)', async () => {
      const tm = await setMisread();
      const c = await current();
      await call({ importId: IMP_A, suggestionId: tm.suggestions![0].id, decision: 'keep', evaluationId: c.evaluationId });
      expect(db.transactions_staging.find((x) => x.id === 's-a1')!.data_json.amount).toBe(-12.5);
      expect((await current()).evaluationId).not.toBe(c.evaluationId);
    });

    it('keep → recorded; the statement returns through the normal gate (still rows_not_found, the row untouched)', async () => {
      const tm = await setMisread();
      const c = await current();
      const r = await call({ importId: IMP_A, suggestionId: tm.suggestions![0].id, decision: 'keep', evaluationId: c.evaluationId });
      expect(r.statusCode).toBe(200);
      expect(db.transactions_staging.find((x) => x.id === 's-a1')!.data_json.amount).toBe(-12.5);
      expect((await current()).evidence.held?.code).toBe('reconciliation_failed'); // unchanged: the normal gate decides
    });

    it('Arch (required before Q3): a FORGED correctedFrom on a customer-edited row never counts, even with the flag ON', async () => {
      await setMisread();
      const row = db.transactions_staging.find((x) => x.id === 's-a1')!;
      row.data_json = { ...row.data_json, amount: -13.5, correctedFrom: { suggestionId: 'f'.repeat(32), source: 'statement_text' }, secondReadingAgreed: false };
      // As the readiness read does: the server re-binds its untouched evidence to the customer-edited rows.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- fake client
      const l = await readinessLib.loadReadinessInputs(fakeClient as any, IMP_A, USER_A);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- fake client
      if (l.ok) await readinessLib.refreshSealIfRowsChanged(fakeClient as any, l.inputs, IMP_A, USER_A);
      process.env.IMPORT_TEXT_CORRECTIONS_LIMITED = '1';
      try {
        const c = await current();
        expect(c.state).toBe('held');
        expect(c.evidence.held?.code).toBe('rows_not_found_in_statement_text');
        expect(c.approvable).toBe(false);
      } finally { delete process.env.IMPORT_TEXT_CORRECTIONS_LIMITED; }
    });

    it('a forged (unsigned) or deleted decision record has no effect: the row is an ordinary unmatched row again', async () => {
      const tm = await setMisread();
      const c0 = await current();
      expect((await call({ importId: IMP_A, suggestionId: tm.suggestions![0].id, decision: 'accept', evaluationId: c0.evaluationId })).statusCode).toBe(200);
      expect((await current()).evidence.held?.code).toBe('rows_corrected_from_text');
      const imp = db.imports.find((i) => i.id === IMP_A)!;
      const genuine = imp.statement_breakdown_json.rereadDecisions;
      imp.statement_breakdown_json = { ...imp.statement_breakdown_json, rereadDecisions: { entries: genuine.entries, sig: 'e'.repeat(64) } };
      expect((await current()).evidence.held?.code).toBe('rows_not_found_in_statement_text');
      const { rereadDecisions: _gone, ...rest } = imp.statement_breakdown_json;
      void _gone;
      imp.statement_breakdown_json = rest;
      expect((await current()).evidence.held?.code).toBe('rows_not_found_in_statement_text');
      // An edit AFTER acceptance changes the row's key: it no longer equals the signed afterKey.
      imp.statement_breakdown_json = { ...rest, rereadDecisions: genuine };
      const row = db.transactions_staging.find((x) => x.id === 's-a1')!;
      row.data_json = { ...row.data_json, amount: -14.5 };
      expect((await current()).evidence.held?.code).not.toBe('rows_corrected_from_text');
    });

    it('Q3 variant (flag ON only): corrected rows → LIMITED with corrections_confirmed + transactions_reviewed, never verified', async () => {
      const tm = await setMisread();
      const c = await current();
      await call({ importId: IMP_A, suggestionId: tm.suggestions![0].id, decision: 'accept', evaluationId: c.evaluationId });
      process.env.IMPORT_TEXT_CORRECTIONS_LIMITED = '1';
      try {
        const after = await current();
        expect(after).toMatchObject({ state: 'limited', reason: 'transactions_resolved_by_customer', approvable: true, requiredConfirmations: ['corrections_confirmed', 'transactions_reviewed'] });
      } finally { delete process.env.IMPORT_TEXT_CORRECTIONS_LIMITED; }
      expect((await current()).state).toBe('held'); // default
    });
  });

  // Section 9 / joint review 9.9: spreadsheets are never verified; customer_attested only, with exact confirmations.
  describe('spreadsheets: customer_attested via the gate', () => {
    const SE = (extra: Record<string, unknown> = {}) => ({ spreadsheetEvidence: { version: 'spreadsheet-rules/v1', kind: 'spreadsheet', holds: [], requiredConfirmations: ['currency_confirmed', 'transactions_reviewed'], counts: { rowsInFile: 2, rowsParsed: 2 }, ...extra } });
    const setSheet = async (extra?: Record<string, unknown>) => { db.imports.find((i) => i.id === IMP_A)!.statement_breakdown_json = SE(extra); await sealAsServer(IMP_A); };

    it('rules passed → LIMITED customer_attested (never ready); approve needs EXACTLY the confirmations; commit succeeds', async () => {
      await setSheet();
      const c = await current();
      expect(c).toMatchObject({ state: 'limited', verification: 'customer_attested', limitedApproval: 'customer_attested', approvable: true, requiredConfirmations: ['currency_confirmed', 'transactions_reviewed'] });
      expect(c.evidence.spreadsheet).toMatchObject({ direction: { method: 'none' }, excludedTotals: [] });
      const ap = (confirms?: string[]) => invoke(approveStatement.handler, userA, { importId: IMP_A, evaluationId: c.evaluationId, rowsFingerprint: c.rowsFingerprint, ...(confirms ? { acknowledgement: { kind: 'limited_verification', confirms } } : {}) });
      expect((await ap()).json.error).toBe('confirmations_required');
      expect((await ap(['transactions_reviewed'])).statusCode).toBe(409);
      const ok = await ap(['currency_confirmed', 'transactions_reviewed']);
      expect(ok.statusCode).toBe(200);
      expect(ok.json.kind).toBe('customer_attested');
      expect((await invoke(commit.handler, userA, { importId: IMP_A })).statusCode).toBe(200);
    });

    it('the card can show what each confirmation confirms: headings per role, the applied convention, excluded total rows', async () => {
      await setSheet({ mapping: { method: 'model', columns: { date: 0, description: 1, amount: 2 }, headers: { date: 'Posted Date', description: 'Payee', amount: 'Amount' } }, direction: { method: 'convention', convention: 'all_out' }, excluded: [{ sheet: 'Sheet1', row: 41, reason: 'summary_row', hasDateAmount: true, date: '2031-04-30', amount: -5, description: 'TOTAL FEES' }, { sheet: 'Sheet1', row: 2, reason: 'blank', hasDateAmount: false }] });
      const sp = (await current()).evidence.spreadsheet!;
      expect(sp.mapping).toEqual({ method: 'model', columns: [{ role: 'date', header: 'Posted Date' }, { role: 'description', header: 'Payee' }, { role: 'amount', header: 'Amount' }] });
      expect(sp.direction).toEqual({ method: 'convention', convention: 'all_out' });
      expect(sp.excludedTotals).toEqual([{ sheet: 'Sheet1', row: 41, date: '2031-04-30', amount: -5, description: 'TOTAL FEES' }]);
      // 3 of the customer's staged rows beside the direction line (the card has no transaction list).
      expect(sp.examples).toEqual([{ date: '2026-10-01', description: 'Merchant s-a1', amount: 12.5, direction: 'out' }, { date: '2026-10-01', description: 'Merchant s-a2', amount: 300, direction: 'in' }]);
    });

    it('a failed rule (e.g. rows_unparsed) → held with that code, not approvable', async () => {
      await setSheet({ holds: ['rows_unparsed'] });
      const c = await current();
      expect(c).toMatchObject({ state: 'held', reason: 'rows_unparsed', approvable: false, verification: 'customer_attested' });
    });

    it('spreadsheet evidence edited after sealing (holds removed) → evidence_unverified, never limited', async () => {
      await setSheet({ holds: ['direction_unconfirmed'] });
      db.imports.find((i) => i.id === IMP_A)!.statement_breakdown_json.spreadsheetEvidence.holds = [];
      expect(await current()).toMatchObject({ state: 'held', reason: 'evidence_unverified', approvable: false });
    });
  });

  it('balances the CUSTOMER typed in (attestedBalances) never make a statement approvable', async () => {
    const imp = db.imports.find((i) => i.id === IMP_A)!;
    imp.statement_breakdown_json = { attestedBalances: { openingBalance: 100, closingBalance: 387.5, attestedBy: 'customer' } };
    await sealAsServer(IMP_A);
    const c = await current();
    expect(c).toMatchObject({ state: 'held', limitedApproval: null });
    expect(c.evidence.held?.code).toBe('customer_attested_balances');
    const a = await invoke(approveStatement.handler, userA, { importId: IMP_A, evaluationId: c.evaluationId, rowsFingerprint: c.rowsFingerprint });
    expect(a.json.error).toBe('not_approvable');
    const r = await invoke(commit.handler, userA, { importId: IMP_A });
    expect(r.statusCode).toBe(422);
    expect(db.transactions).toHaveLength(0);
  });

  // Prime HQ P5 note 3: staged rows are read in full (paged); an incomplete read is never approved or committed.
  it('an incomplete staged-row read → held read_incomplete (never evaluated as ready)', async () => {
    await setReady();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- fake client
    const l = await readinessLib.loadReadinessInputs(fakeClient as any, IMP_A, USER_A);
    if (!l.ok) throw new Error('setup');
    expect(l.inputs.stagedFetch).toMatchObject({ complete: true, truncated: false, rowsFetched: 2 });
    const r = readinessLib.evaluateReadinessFromInputs({
      extractedData: l.inputs.extractedData, sbd: l.inputs.importRow.statement_breakdown_json, stagedRows: l.inputs.stagedRows,
      importId: IMP_A, userId: USER_A, documentId: l.inputs.importRow.document_id,
      stagedFetch: { complete: false, truncated: true, rowsFetched: 20000 }, stagedTotals: l.inputs.stagedTotals,
    });
    expect(r).toMatchObject({ state: 'held', reason: 'read_incomplete' });
  });

  it('the card gets Deposits / Withdrawals for the staged rows, classified exactly as the commit will', async () => {
    await setReady();
    const c = await current();
    const totals = c.evidence.stagedTotals as { deposits: { amount: number; count: number }; withdrawals: { amount: number; count: number }; complete: boolean };
    expect(totals).toMatchObject({ complete: true, readComplete: true, excluded: 0, labels: { deposits: 'Deposits', withdrawals: 'Withdrawals' } });
    const a = await invoke(approveStatement.handler, userA, { importId: IMP_A, evaluationId: c.evaluationId, rowsFingerprint: c.rowsFingerprint });
    expect(a.statusCode).toBe(200);
    expect((await invoke(commit.handler, userA, { importId: IMP_A })).statusCode).toBe(200);
    // The preview equals what the commit stored (same income / expense rule), whatever the classification is.
    const committed = db.transactions.filter((t) => t.import_id === IMP_A);
    const sum = (type: string) => Math.round(committed.filter((t) => t.type === type).reduce((n, t) => n + Math.abs(Number(t.amount)), 0) * 100) / 100;
    expect(totals.deposits.amount).toBe(sum('income'));
    expect(totals.withdrawals.amount).toBe(sum('expense'));
    expect(totals.deposits.count + totals.withdrawals.count).toBe(committed.length);
  });

  // Owner "FINAL DATE CORRECTION": posting-date provenance on the transactions (Prime HQ + Arch HQ design).
  const commitWithBasis = async (basis: 'transaction' | 'posted' | 'unknown' | null, stagedCopy?: string) => {
    seed();
    const imp = db.imports.find((i) => i.id === IMP_A)!;
    imp.statement_breakdown_json = JSON.parse(JSON.stringify(READY));
    addE4(IMP_A); // the real E4 record for these rows (basis 'unknown' from the plain text)
    if (basis) imp.statement_breakdown_json.transactionMatch = { ...imp.statement_breakdown_json.transactionMatch, dateBasis: basis };
    else delete imp.statement_breakdown_json.transactionMatch.dateBasis;
    if (stagedCopy) db.transactions_staging.filter((r) => r.import_id === IMP_A).forEach((r) => { r.data_json = { ...r.data_json, dateBasis: stagedCopy }; });
    await sealAsServer(IMP_A);
    const c = await current();
    await invoke(approveStatement.handler, userA, { importId: IMP_A, evaluationId: c.evaluationId, rowsFingerprint: c.rowsFingerprint });
    const r = await invoke(commit.handler, userA, { importId: IMP_A });
    return { c, r, rows: db.transactions.filter((t) => t.import_id === IMP_A) };
  };
  it('date basis: readiness serves it ONLY from the sealed E4 record; the staged display copy never decides', async () => {
    expect((await commitWithBasis('posted')).c.evidence.dateBasis).toBe('posted');
    // no basis in the sealed record, staged rows claiming 'transaction' → nothing served, nothing written
    const none = await commitWithBasis(null, 'transaction');
    expect(none.c.evidence.dateBasis).toBeNull();
    for (const t of none.rows) expect('transaction_date' in t).toBe(false);
  });
  it('date basis: transaction_date is written ONLY for the transaction basis and ONLY equal to date; posted_at / date unchanged', async () => {
    const tx = await commitWithBasis('transaction');
    expect(tx.r.statusCode, `${JSON.stringify(tx.r.json?.error)} ${tx.c.state} ${JSON.stringify(tx.c.evidence.held)}`).toBe(200);
    expect(tx.rows.length).toBeGreaterThan(0);
    for (const t of tx.rows) expect(t.transaction_date).toBe(t.date);
    for (const basis of ['posted', 'unknown', null] as const) {
      const o = await commitWithBasis(basis, basis === null ? 'transaction' : undefined);
      expect(o.r.statusCode, `${String(basis)} ${JSON.stringify(o.r.json?.error)} ${JSON.stringify(o.c.evidence.held)}`).toBe(200);
      for (const t of o.rows) expect('transaction_date' in t, String(basis)).toBe(false);
    }
  });
  it('date basis: period totals and every date field are identical whichever basis (provenance added, never substituted)', async () => {
    const view = (rows: Record<string, unknown>[]) => rows.map((t) => ({ date: t.date, posted_at: t.posted_at, amount: t.amount, type: t.type })).sort((a, b) => String(a.date).localeCompare(String(b.date)) || Number(a.amount) - Number(b.amount));
    const base = view((await commitWithBasis(null)).rows);
    expect(view((await commitWithBasis('posted')).rows)).toEqual(base);
    expect(view((await commitWithBasis('transaction')).rows)).toEqual(base);
  });

  it('readinessView (shared with Byte) returns EXACTLY the item import-readiness serves to the card', async () => {
    await setReady();
    const rf = await import('../import-readiness');
    const { readinessView } = await import('../_shared/readinessView');
    const res = await rf.handler({ httpMethod: 'GET', headers: userA, queryStringParameters: { importId: IMP_A } } as never, {} as never) as { body: string };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- fake client
    const view = await readinessView(fakeClient as any, IMP_A, USER_A);
    expect(JSON.parse(JSON.stringify(view))).toEqual(JSON.parse(res.body).item);
    expect((view as { readiness: { evidence: { dateBasis?: unknown } } }).readiness.evidence).toHaveProperty('dateBasis');
  });

  // Owner "SHARED IMPORT APPROVAL FOLLOW-UP": after a successful customer commit, Byte's notice + Tag, once.
  it('an approved commit triggers Tag for THIS import with the customer JWT and logs Byte\'s notice once; a retry does not repeat them', async () => {
    await setReady();
    const c = await current();
    await invoke(approveStatement.handler, userA, { importId: IMP_A, evaluationId: c.evaluationId, rowsFingerprint: c.rowsFingerprint });
    const r = await invoke(commit.handler, userA, { importId: IMP_A });
    expect(r.statusCode).toBe(200);
    const tagCalls = fnCalls.filter((f) => f.fn === 'tag-categorize-committed');
    expect(tagCalls).toHaveLength(1);
    expect(tagCalls[0].body).toMatchObject({ importId: IMP_A });
    expect(tagCalls[0].headers.authorization).toBe(`Bearer ${TOKEN_A}`);
    expect(r.json.postCommit).toMatchObject({ byteEvent: 'logged', tag: { status: 'finished' } });
    const sbd = db.imports.find((i) => i.id === IMP_A)!.statement_breakdown_json;
    expect(sbd.postCommit).toMatchObject({ tag: { status: 'finished' } });
    const events = () => (db.ai_activity_events || []).filter((e: Row) => JSON.stringify(e).includes(`import-${IMP_A}`));
    const eventsAfterCommit = events().length;
    expect(eventsAfterCommit).toBe(1);
    // Retry of the commit: already committed → nothing re-done that already finished.
    const again = await invoke(commit.handler, userA, { importId: IMP_A });
    expect(again.json).toMatchObject({ idempotent: true, error: 'already_committed' });
    expect(fnCalls.filter((f) => f.fn === 'tag-categorize-committed')).toHaveLength(1);
    expect(events().length).toBe(eventsAfterCommit);
  });

  it('Tag answering complete:false is never recorded as finished ("incomplete"; one pass within the budget)', async () => {
    const { runPostCommitHandoff } = await import('../_shared/postCommitHandoff');
    const imp = db.imports.find((i) => i.id === IMP_A)!;
    imp.status = 'committed';
    let calls = 0;
    const fetchImpl = (async () => { calls += 1; return new Response(JSON.stringify({ ok: true, complete: false }), { status: 200 }); }) as unknown as typeof fetch;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- fake client
    const st = await runPostCommitHandoff({ sb: fakeClient as any, importId: IMP_A, userId: USER_A, authorization: `Bearer ${TOKEN_A}`, documentId: DOC_A, committedCount: 2, durationMs: 0, fetchImpl });
    expect(calls).toBe(1);
    expect(st.tag.status).toBe('incomplete');
    expect(imp.statement_breakdown_json.postCommit.tag.status).toBe('incomplete');
    // Not committed → nothing runs at all.
    imp.status = 'parsed';
    calls = 0;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- fake client
    const none = await runPostCommitHandoff({ sb: fakeClient as any, importId: IMP_A, userId: USER_A, authorization: `Bearer ${TOKEN_A}`, documentId: DOC_A, committedCount: 0, durationMs: 0, fetchImpl });
    expect(calls).toBe(0);
    expect(none.tag.status).toBe('not_started');
  });

  it('Tag slower than the budget → the handoff gives up in time, "timeout", never finished; "pending" was recorded first', async () => {
    const { runPostCommitHandoff } = await import('../_shared/postCommitHandoff');
    const imp = db.imports.find((i) => i.id === IMP_A)!;
    imp.status = 'committed';
    let sawPending = false;
    const fetchImpl = ((_u: string, init: RequestInit) => new Promise((_res, rej) => {
      sawPending = imp.statement_breakdown_json?.postCommit?.tag?.status === 'pending';
      init.signal?.addEventListener('abort', () => rej(Object.assign(new Error('slow'), { name: 'TimeoutError' })));
    })) as unknown as typeof fetch;
    const t0 = Date.now();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- fake client
    const st = await runPostCommitHandoff({ sb: fakeClient as any, importId: IMP_A, userId: USER_A, authorization: `Bearer ${TOKEN_A}`, documentId: DOC_A, committedCount: 2, durationMs: 0, fetchImpl, tagTimeoutMs: 50 });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(sawPending).toBe(true);
    expect(st.tag.status).toBe('timeout');
    expect(imp.statement_breakdown_json.postCommit.tag.status).toBe('timeout');
  });

  it('a commit whose Tag pass is not complete still answers 200 ok (the commit never depends on Tag)', async () => {
    await setReady();
    const c = await current();
    await invoke(approveStatement.handler, userA, { importId: IMP_A, evaluationId: c.evaluationId, rowsFingerprint: c.rowsFingerprint });
    fakeFetch.mockImplementationOnce(async () => new Response(JSON.stringify({ ok: true, complete: false }), { status: 200 }));
    const r = await invoke(commit.handler, userA, { importId: IMP_A });
    expect(r.statusCode).toBe(200);
    expect(r.json.ok).toBe(true);
    expect(r.json.postCommit.tag.status).not.toBe('finished');
  });

  it('a held or unapproved commit never triggers Tag or Byte\'s completion notice', async () => {
    await setReady();
    const unapproved = await invoke(commit.handler, userA, { importId: IMP_A }); // ready but not approved
    expect(unapproved.statusCode).toBe(409);
    const imp = db.imports.find((i) => i.id === IMP_A)!;
    imp.statement_breakdown_json = { statementTotals: { totalDeducted: 99, totalAdded: 300, source: 'claude_vision' } };
    await sealAsServer(IMP_A);
    const held = await commitAsCustomer(IMP_A);
    expect(held.statusCode).toBe(422);
    expect(fnCalls.filter((f) => f.fn === 'tag-categorize-committed')).toHaveLength(0);
    expect((db.ai_activity_events || []).filter((e: Row) => JSON.stringify(e).includes(`import-${IMP_A}`))).toHaveLength(0);
  });

  it('the evaluation the card shows equals the commit gate\'s decision on the same inputs', async () => {
    const cases: Array<[Row, number]> = [
      [READY, 200],
      [{ statementTotals: { totalDeducted: 99, totalAdded: 300, source: 'claude_vision' } }, 422],
      [{}, 422],
      [{ ...READY, statementCurrency: { code: 'USD', basis: 'printed', evidence: [] } }, 422],
      [{ ...READY, printedPeriodFromText: { start: '2026-08-01', end: '2026-08-31', source: 'statement_text' } }, 422],
    ];
    for (const [sbd, expected] of cases) {
      db.transactions = [];
      const imp = db.imports.find((i) => i.id === IMP_A)!;
      imp.status = 'parsed';
      imp.statement_breakdown_json = JSON.parse(JSON.stringify(sbd));
      await sealAsServer(IMP_A);
      const c = await current();
      expect(c.state === 'ready' ? 200 : 422).toBe(expected);
      const r = await commitAsCustomer(IMP_A);
      expect(r.statusCode, JSON.stringify(sbd)).toBe(expected);
    }
  });
});

describe('import-readiness: the owner-scoped read behind the approval card (design §8.8-3)', () => {
  const get = async (headers: Record<string, string>, qs: Record<string, string> = {}) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Netlify handler shape
    const res = await (readinessFn.handler as any)({ httpMethod: 'GET', headers, queryStringParameters: qs, body: null }, {});
    return { statusCode: res.statusCode as number, json: JSON.parse(res.body || '{}') };
  };
  it('one statement: the current evaluation, owner only; never approves or commits', async () => {
    db.imports.find((i) => i.id === IMP_A)!.statement_breakdown_json = { statementTotals: { totalDeducted: 12.5, totalAdded: 300, source: 'claude_vision' } };
    await sealAsServer(IMP_A);
    const r = await get(bearer(TOKEN_A), { importId: IMP_A });
    expect(r.statusCode).toBe(200);
    expect(r.json.item.readiness).toMatchObject({ state: 'ready', version: 'import-readiness/v1' });
    expect(r.json.item.approvedCurrent).toBe(false);
    expect(db.transactions).toHaveLength(0);
    expect(db.imports.find((i) => i.id === IMP_A)!.statement_breakdown_json.customerApproval).toBeUndefined();
    const other = await get(bearer(TOKEN_A), { importId: IMP_B });
    expect(other.statusCode).toBe(404); // another customer's import is never visible
  });
  it('list: only uncommitted statements of the caller', async () => {
    const r = await get(bearer(TOKEN_A));
    expect(r.statusCode).toBe(200);
    const ids = r.json.items.map((i: { importId: string }) => i.importId);
    expect(ids).toContain(IMP_A);
    expect(ids).not.toContain(IMP_B); // never another customer's
  });
  it('the internal job token or no token → 401', async () => {
    const job = await jobTokenFor(DOC_A);
    expect((await get({ [JOB_TOKEN_HEADER]: job })).statusCode).toBe(401);
    expect((await get({})).statusCode).toBe(401);
  });
});

describe('commit-import — batch keeps the verified identity', () => {
  it('each self-call goes to this deploy with the caller\'s own JWT and x-user-id', async () => {
    const r = await invoke(commit.handler, bearer(TOKEN_A), { importIds: [IMP_A, IMP_A2] });
    expect(r.statusCode).toBe(200);
    const calls = fnCalls.filter((c) => c.fn === 'commit-import');
    expect(calls).toHaveLength(2);
    for (const c of calls) {
      expect(c.url).toBe(`${DEPLOY}/.netlify/functions/commit-import`);
      expect(c.headers.authorization).toBe(`Bearer ${TOKEN_A}`);
      expect(c.headers['x-user-id']).toBe(USER_A);
      expect(c.headers[JOB_TOKEN_HEADER]).toBeUndefined();
    }
  });

  it('an unauthenticated batch is rejected before any self-call', async () => {
    const r = await invoke(commit.handler, { 'x-user-id': USER_B }, { importIds: [IMP_B] });
    expect(r.statusCode).toBe(401);
    expect(fnCalls).toHaveLength(0);
  });

  it('a batch in a deploy preview without DEPLOY_URL → 503, never the published URL', async () => {
    delete process.env.DEPLOY_URL;
    process.env.CONTEXT = 'deploy-preview';
    process.env.URL = 'https://xspensesai-staging.netlify.app';
    const r = await invoke(commit.handler, bearer(TOKEN_A), { importIds: [IMP_A] });
    expect(r.statusCode).toBe(503);
    expect(fnCalls).toHaveLength(0);
  });
});

// ── smart-import-sync ────────────────────────────────────────────────────────
describe('smart-import-sync — authentication and ownership', () => {
  const nothingTouched = () => {
    expect(writes()).toHaveLength(0);
    expect(fnCalls).toHaveLength(0);
    expect(paid.categorize).not.toHaveBeenCalled();
  };

  it('the old body-userId call → 401 before any database read', async () => {
    const r = await invoke(sync.handler, {}, { userId: USER_B, docIds: [DOC_B] });
    expect(r.statusCode).toBe(401);
    expect(dbCalls).toHaveLength(0);
    nothingTouched();
  });

  it('an invalid JWT → 401', async () => {
    expect((await invoke(sync.handler, bearer('forged'), { docIds: [DOC_A] })).statusCode).toBe(401);
    expect(dbCalls).toHaveLength(0);
  });

  it('a spoofed body userId → 403 before any database read', async () => {
    const r = await invoke(sync.handler, bearer(TOKEN_A), { userId: USER_B, docIds: [DOC_A] });
    expect(r.statusCode).toBe(403);
    expect(dbCalls).toHaveLength(0);
  });

  it.each([
    ["another user's document", [DOC_B]],
    ['a mix of own and foreign documents', [DOC_A, DOC_B]],
    ['an ownerless document', [DOC_ORPHAN]],
  ])('%s → 403; only ownership lookups run; no normalize, commit or writes', async (_l, docIds) => {
    const r = await invoke(sync.handler, bearer(TOKEN_A), { docIds, waitForOcrMs: 0 });
    expect(r.statusCode).toBe(403);
    expect(dbCalls.every((c) => c.table === 'user_documents' && c.op === 'select')).toBe(true);
    for (const c of dbCalls) expect(c.filters).toContainEqual(['user_id', USER_A]);
    nothingTouched();
  });

  it('non-string or excessive docIds → 400', async () => {
    expect((await invoke(sync.handler, bearer(TOKEN_A), { docIds: [{ id: DOC_A }] })).statusCode).toBe(400);
    expect((await invoke(sync.handler, bearer(TOKEN_A), { docIds: Array.from({ length: 51 }, () => DOC_A) })).statusCode).toBe(400);
  });

  it('deploy preview without DEPLOY_URL → 503 after ownership, with no downstream calls', async () => {
    delete process.env.DEPLOY_URL;
    process.env.CONTEXT = 'deploy-preview';
    const r = await invoke(sync.handler, bearer(TOKEN_A), { docIds: [DOC_A] });
    expect(r.statusCode).toBe(503);
    expect(r.json).toMatchObject({ retryable: true, error: 'processing_unavailable' });
    nothingTouched();
  });
});

describe('smart-import-sync — authorized synchronization', () => {
  it("the owner's sync forwards the verified JWT to this deploy's downstream functions, NEVER commits (Step 0), and touches only the owner's records", async () => {
    const r = await invoke(sync.handler, { ...bearer(TOKEN_A) }, { docIds: [DOC_A], importRunId: 'run-c1c', waitForOcrMs: 0, pollForOcrMs: 100 });
    expect(r.statusCode).toBe(200);
    const downstream = fnCalls.filter((c) => c.url.includes('/.netlify/functions/'));
    // Step 0: with the commit gone, an already-parsed import may need no downstream call at all; every
    // call that IS made must still go to this deploy with the owner's JWT only.
    for (const c of downstream) {
      expect(c.url.startsWith(`${DEPLOY}/.netlify/functions/`), c.url).toBe(true);
      expect(c.headers.authorization, c.fn).toBe(`Bearer ${TOKEN_A}`);
      expect(c.headers.authorization).not.toContain(SERVICE_KEY);
      if (c.headers['x-user-id']) expect(c.headers['x-user-id']).toBe(USER_A);
      expect(JSON.stringify(c.body || {})).not.toContain(USER_B);
    }
    // Owner GO "SHARED IMPORT APPROVAL", Step 0: sync never commits and never approves on the customer's behalf.
    expect(fnCalls.map((c) => c.fn)).not.toContain('commit-import');
    expect(db.transactions).toHaveLength(0);
    const impA = db.imports.find((i) => i.id === IMP_A)!;
    expect(impA.statement_breakdown_json?.customerApproval).toBeUndefined();
    expect(r.json.approvalRequired).toBe(true);
    expect(r.json.importReadiness?.[IMP_A]?.state).toBeDefined();
    for (const c of dbCalls.filter((d) => ['user_documents', 'imports', 'transactions_staging', 'transactions'].includes(d.table))) {
      expect(c.filters, `${c.table} ${c.op}`).toContainEqual(['user_id', USER_A]);
    }
    expect(db.imports.find((i) => i.id === IMP_B)?.status).toBe('parsed');
  });
});

// -- BYTE-LIVE-01: hosted runtime without DEPLOY_URL/CONTEXT --
describe('sync / commit in the hosted runtime (BYTE-LIVE-01 build metadata)', () => {
  it('reproduces the staging failure without metadata: sync -> 503 after ownership, nothing downstream', async () => {
    hostedRuntime(null);
    const r = await invoke(sync.handler, bearer(TOKEN_A), { docIds: [DOC_A] });
    expect(r.statusCode).toBe(503);
    expect(fnCalls).toHaveLength(0);
    expect(writes()).toHaveLength(0);
  });

  it('sync reaches the downstream functions of this exact deploy with the owner JWT only', async () => {
    hostedRuntime();
    const r = await invoke(sync.handler, bearer(TOKEN_A), { docIds: [DOC_A], importRunId: 'run-hosted', waitForOcrMs: 0, pollForOcrMs: 100 });
    expect(r.statusCode).toBe(200);
    const downstream = fnCalls.filter((c) => c.url.includes('/.netlify/functions/'));
    // Step 0: with the commit gone, an already-parsed import may need no downstream call at all; every
    // call that IS made must still go to this deploy with the owner's JWT only.
    for (const c of downstream) {
      expect(c.url.startsWith(`${HOSTED_ORIGIN}/.netlify/functions/`), c.url).toBe(true);
      expect(c.headers.authorization).toBe(`Bearer ${TOKEN_A}`);
    }
    expect(fnCalls.map((c) => c.fn)).not.toContain('commit-import'); // Step 0: never commits
    for (const c of dbCalls.filter((d) => ['user_documents', 'imports', 'transactions_staging', 'transactions'].includes(d.table))) {
      expect(c.filters, `${c.table} ${c.op}`).toContainEqual(['user_id', USER_A]);
    }
  });

  it('commit-import batch self-calls go to this exact deploy with the verified identity', async () => {
    hostedRuntime();
    const r = await invoke(commit.handler, bearer(TOKEN_A), { importIds: [IMP_A, IMP_A2] });
    expect(r.statusCode).toBe(200);
    const calls = fnCalls.filter((c) => c.fn === 'commit-import');
    expect(calls).toHaveLength(2);
    for (const c of calls) {
      expect(c.url).toBe(`${HOSTED_ORIGIN}/.netlify/functions/commit-import`);
      expect(c.headers['x-user-id']).toBe(USER_A);
      expect(c.headers[JOB_TOKEN_HEADER]).toBeUndefined();
    }
  });

  it('commit still refuses an unauthenticated caller in the hosted runtime', async () => {
    hostedRuntime();
    const r = await invoke(commit.handler, { 'x-user-id': USER_B }, { importIds: [IMP_B] });
    expect(r.statusCode).toBe(401);
    expect(fnCalls).toHaveLength(0);
  });
});

// ── static guards ────────────────────────────────────────────────────────────
describe('static guards for the sync / commit chain', () => {
  const fnDir = path.resolve(__dirname, '..');

  it('sync has no id-only user_id bypass, no main-site URL fallback, and no service-role Bearer', () => {
    const src = fs.readFileSync(path.join(fnDir, 'smart-import-sync.ts'), 'latin1');
    expect(src).not.toMatch(/bypassed user_id filter/);
    expect(src).not.toMatch(/sourceDocFallback|docDataById/);
    expect(src).not.toMatch(/process\.env\.(URL|NETLIFY_URL|DEPLOY_PRIME_URL)\b/);
    expect(src).not.toMatch(/SERVICE_ROLE/);
    expect(src).not.toMatch(/event\.headers\['x-authorization'\]/);
  });

  it('commit-import takes identity from the JWT, uses the same-deploy helper and has no unscoped fallback', () => {
    const src = fs.readFileSync(path.join(fnDir, 'commit-import.ts'), 'utf8');
    expect(src).toMatch(/authenticateUser\(event\)/);
    expect(src).not.toMatch(/const userId = event\.headers\['x-user-id'\]/);
    expect(src).not.toMatch(/process\.env\.(URL|NETLIFY_URL|DEPLOY_PRIME_URL|DEPLOY_URL)\b/);
    expect(src).not.toMatch(/SERVICE_ROLE/);
    expect(src).not.toMatch(/const fallback = await sb/);
  });

  it('original encodings are intact (sync non-UTF-8 bytes, commit-import BOM)', () => {
    const syncBytes = fs.readFileSync(path.join(fnDir, 'smart-import-sync.ts'));
    expect([...syncBytes].filter((b) => b > 127).length).toBe(16);
    expect([...syncBytes].includes(13)).toBe(false);
    const commitBytes = fs.readFileSync(path.join(fnDir, 'commit-import.ts'));
    expect([...commitBytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
  });
});

// ── Safe reprocessing: "Re-read statement" (owner; Prime HQ P5 design OK, conditions 1-6; plan 8.15) ──
describe('reread-statement: customer-initiated fresh read of an unsigned statement', () => {
  const reread = await_import();
  function await_import() { return import('../reread-statement'); }
  const policy = () => import('../_shared/rereadPolicy');
  const userA = { ...bearer(TOKEN_A), 'x-user-id': USER_A };
  const READY = { statementTotals: { totalDeducted: 12.5, totalAdded: 300, source: 'claude_vision' }, printedTotalsSources: { ocr_text: { totalDeducted: 12.5, totalAdded: 300, source: 'universal_text_reader' } }, printedTotalsCheck: { rowsSource: 'claude_vision' } };
  const FULL = { pagesTotal: 1, pagesRead: 1, truncated: false, earlyStopped: false, earlyStopReason: null, incomplete: false, reason: 'all_pages_read', reader: 'claude_vision' };
  const doc = () => db.user_documents.find((d) => d.id === DOC_A)!;
  const imp = () => db.imports.find((i) => i.id === IMP_A)!;
  function unsignedWithinRetention() {
    doc().extracted_data = { pageCoverage: FULL }; // processed before the OCR worker signed documents
    doc().created_at = new Date(Date.now() - 3600 * 1000).toISOString();
    storageFiles = [String(doc().storage_path)];
    imp().statement_breakdown_json = JSON.parse(JSON.stringify(READY));
  }
  async function current() {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- fake client
    const l = await readinessLib.loadReadinessInputs(fakeClient as any, IMP_A, USER_A);
    if (!l.ok) throw new Error('setup');
    return readinessLib.evaluateReadinessFromInputs({ extractedData: l.inputs.extractedData, sbd: l.inputs.importRow.statement_breakdown_json, stagedRows: l.inputs.stagedRows, importId: IMP_A, userId: USER_A, documentId: l.inputs.importRow.document_id, stagedFetch: l.inputs.stagedFetch, stagedTotals: l.inputs.stagedTotals });
  }
  /** What the OCR worker + normalize do after the fresh read: new run, new seal, re-staged, re-sealed. */
  async function freshRunCompletes(runId: string) {
    doc().extracted_data = { pageCoverage: FULL, docSeal: workerSeal(DOC_A, USER_A, '', FULL, runId) };
    imp().status = 'parsed';
    // normalize (job-token path) clears the pending re-read when it re-stages.
    imp().statement_breakdown_json = { ...imp().statement_breakdown_json, ...JSON.parse(JSON.stringify(READY)), reread: { pending: false } };
    delete imp().statement_breakdown_json.transactionMatch;
    addE4(IMP_A);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- fake client
    expect(await readinessLib.writeEvidenceSeal(fakeClient as any, IMP_A, USER_A, 'normalize')).toBe('sealed');
  }
  const ocrDispatches = () => fnCalls.filter((c) => c.fn === 'smart-import-ocr-background');

  it('unsigned + in window → one fresh read is started for THIS document; the token is reread-only, with retry; then sealed → ready', async () => {
    unsignedWithinRetention();
    expect((await current()).reason).toBe('evidence_unverified');
    const r = await invoke((await reread).handler, userA, { importId: IMP_A });
    expect(r.statusCode).toBe(202);
    expect(ocrDispatches()).toHaveLength(1);
    const tok = ocrDispatches()[0].headers[JOB_TOKEN_HEADER];
    const claims = JSON.parse(Buffer.from(String(tok).split('.')[1], 'base64url').toString('utf8'));
    expect(claims).toMatchObject({ sub: USER_A, doc: DOC_A, imp: IMP_A, scope: 'ocr.run', retry: true, src: 'reread-statement' });
    expect(imp().status).toBe('ocr_processing');
    expect(imp().statement_breakdown_json.reread.pending).toBe(true);
    expect(doc().metadata.rereads).toHaveLength(1);
    await freshRunCompletes('job-2:r2');
    expect((await current()).state).toBe('ready');
  });

  it('an earlier customer approval is void after a re-read (removed, and the new evaluation differs) → commit refused', async () => {
    // A genuine sealed run r1 approved by the customer, whose document seal is later lost (unsigned again).
    doc().extracted_data = { pageCoverage: FULL, docSeal: workerSeal(DOC_A, USER_A, '', FULL, 'job-1:r1') };
    imp().statement_breakdown_json = JSON.parse(JSON.stringify(READY));
    addE4(IMP_A);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- fake client
    await readinessLib.writeEvidenceSeal(fakeClient as any, IMP_A, USER_A, 'normalize');
    const before = await current();
    expect(before.state).toBe('ready');
    expect((await invoke(approveStatement.handler, userA, { importId: IMP_A, evaluationId: before.evaluationId, rowsFingerprint: before.rowsFingerprint })).statusCode).toBe(200);
    const oldApproval = imp().statement_breakdown_json.customerApproval;
    expect(oldApproval).toBeTruthy();
    doc().extracted_data = { pageCoverage: FULL };
    doc().created_at = new Date(Date.now() - 3600 * 1000).toISOString();
    storageFiles = [String(doc().storage_path)];
    expect((await invoke((await reread).handler, userA, { importId: IMP_A })).statusCode).toBe(202);
    expect(imp().statement_breakdown_json.customerApproval).toBeUndefined();
    await freshRunCompletes('job-2:r2');
    const after = await current();
    expect(after.evaluationId).not.toBe(before.evaluationId);
    imp().statement_breakdown_json = { ...imp().statement_breakdown_json, customerApproval: oldApproval }; // put the old one back
    const c = await invoke(commit.handler, userA, { importId: IMP_A });
    expect(c.statusCode).toBe(409);
    expect(['approval_stale', 'approval_required']).toContain(c.json.error);
    expect(db.transactions).toHaveLength(0);
  });

  it('CONCURRENCY: approve, then re-read before commit → the approval is void and commit refuses; commit, then re-read → refused', async () => {
    unsignedWithinRetention();
    expect((await invoke((await reread).handler, userA, { importId: IMP_A })).statusCode).toBe(202);
    await freshRunCompletes('job-2:r2');
    const c1 = await current();
    expect(c1.state).toBe('ready');
    expect((await invoke(approveStatement.handler, userA, { importId: IMP_A, evaluationId: c1.evaluationId, rowsFingerprint: c1.rowsFingerprint })).statusCode).toBe(200);
    // A second re-read is refused while the document's evidence is valid (nothing to fix, no paid read) …
    expect((await invoke((await reread).handler, userA, { importId: IMP_A })).json.error).toBe('reread_not_needed');
    // … but if the seal is lost and a re-read runs between approval and commit, the approval no longer applies.
    doc().extracted_data = { pageCoverage: FULL };
    expect((await invoke((await reread).handler, userA, { importId: IMP_A })).statusCode).toBe(202);
    expect((await invoke(commit.handler, userA, { importId: IMP_A })).statusCode).not.toBe(200); // mid re-read
    await freshRunCompletes('job-3:r3');
    const c = await invoke(commit.handler, userA, { importId: IMP_A });
    expect(c.statusCode).toBe(409);
    expect(db.transactions).toHaveLength(0);
    // Approve the new evaluation and commit; a re-read after commit is refused.
    const c2 = await current();
    expect((await invoke(approveStatement.handler, userA, { importId: IMP_A, evaluationId: c2.evaluationId, rowsFingerprint: c2.rowsFingerprint })).statusCode).toBe(200);
    expect((await invoke(commit.handler, userA, { importId: IMP_A })).statusCode).toBe(200);
    doc().extracted_data = { pageCoverage: FULL };
    expect((await invoke((await reread).handler, userA, { importId: IMP_A })).json.error).toBe('already_committed');
  });

  it('two re-reads at once: only one claims the import (compare-and-set), the other is refused', async () => {
    unsignedWithinRetention();
    const [r1, r2] = await Promise.all([
      invoke((await reread).handler, userA, { importId: IMP_A }),
      invoke((await reread).handler, userA, { importId: IMP_A }),
    ]);
    expect([r1.statusCode, r2.statusCode].sort()).toEqual([202, 409]);
    expect(ocrDispatches()).toHaveLength(1);
  });

  // Plan 10.9 (owner GO; Prime HQ + Arch HQ additions): recovery for statements held by E4.
  it('10.9: a VALID-seal re-read is allowed ONLY for rows_not_found / rows_corrected; refused for ready / other holds', async () => {
    const p = await policy();
    const base = { importStatus: 'parsed', sbd: {}, isChatDocument: false, documentSealValid: true, originalWithinRetention: true, rereadsRecorded: [] };
    expect(p.rereadOffer({ ...base, heldCode: 'rows_not_found_in_statement_text' })).toMatchObject({ allowed: true, action: 'reread', rereadsRemaining: 3 });
    expect(p.rereadOffer({ ...base, heldCode: 'rows_corrected_from_text' })).toMatchObject({ allowed: true, action: 'reread' });
    for (const code of [null, 'pages_not_read', 'currency_not_supported', 'transaction_check_unavailable', 'reconciliation_failed'])
      expect(p.rereadOffer({ ...base, heldCode: code }), String(code)).toMatchObject({ allowed: false, reason: 'not_needed', action: 'none' });
    expect(p.rereadOffer({ ...base, importStatus: 'committed', heldCode: 'rows_not_found_in_statement_text' }).reason).toBe('committed');
    expect(p.rereadOffer({ ...base, importStatus: 'normalizing', heldCode: 'rows_not_found_in_statement_text' }).reason).toBe('in_progress');
    expect(p.rereadOffer({ ...base, heldCode: 'rows_not_found_in_statement_text', originalWithinRetention: false })).toMatchObject({ allowed: false, action: 'upload_again' });
    const recent = new Date().toISOString();
    expect(p.rereadOffer({ ...base, heldCode: 'rows_not_found_in_statement_text', rereadsRecorded: [recent, recent, recent] })).toMatchObject({ allowed: false, action: 'retry', rereadsRemaining: 0 });
    expect(p.rereadOffer({ ...base, heldCode: 'rows_not_found_in_statement_text', rereadsRecorded: [recent] }).rereadsRemaining).toBe(2);
  });

  it('10.9: import-readiness OFFERS exactly what reread-statement ACCEPTS, for each hold (Arch addition 5)', async () => {
    const NL = String.fromCharCode(10);
    const rf = await import('../import-readiness');
    const setups: Array<[string, () => Promise<void>]> = [
      ['rows_not_found (E4 fail, valid seal)', async () => {
        const rows = db.transactions_staging.filter((r) => r.import_id === IMP_A).map((r) => r.data_json);
        const tm = tmLib.matchTransactions({ rows, statementText: ['2026-10-01 MERCHANT S-A1 13.50', '2026-10-01 MERCHANT S-A2 300.00 CR'].join(NL), rowsSource: 'claude_vision', accountClass: 'deposit' });
        imp().statement_breakdown_json = { ...JSON.parse(JSON.stringify(READY)), transactionMatch: tm };
        await sealAsServer(IMP_A);
      }],
      ['ready (valid seal)', async () => { imp().statement_breakdown_json = JSON.parse(JSON.stringify(READY)); await sealAsServer(IMP_A); }],
      ['unsigned', async () => { unsignedWithinRetention(); }],
      ['pages_not_read (valid seal)', async () => {
        const part = { pagesTotal: 3, pagesRead: 2, truncated: true, earlyStopped: false, earlyStopReason: null, incomplete: true, reason: 'page_cap' };
        doc().extracted_data = { pageCoverage: part, docSeal: workerSeal(DOC_A, USER_A, '', part) };
        imp().statement_breakdown_json = JSON.parse(JSON.stringify(READY)); await sealAsServer(IMP_A);
      }],
    ];
    for (const [name, setup] of setups) {
      seed();
      doc().created_at = new Date(Date.now() - 3600 * 1000).toISOString();
      storageFiles = [String(doc().storage_path)];
      await setup();
      const res = await rf.handler({ httpMethod: 'GET', headers: userA, queryStringParameters: { importId: IMP_A } } as never, {} as never) as { body: string };
      const item = JSON.parse(res.body).item ?? JSON.parse(res.body);
      const offered = item.reread?.action === 'reread';
      const accepted = (await invoke((await reread).handler, userA, { importId: IMP_A })).statusCode === 202;
      expect(accepted, name).toBe(offered);
    }
  });

  it('10.9: the fresh run discards the earlier decisions and approval; a row still unmatched returns to rows_not_found with an action', async () => {
    const src = (await import('fs')).readFileSync((await import('path')).resolve(__dirname, '../normalize-transactions.ts'), 'utf8');
    expect(src).toMatch(/if \(rereadRestage\) \{\s*delete resetSbd\.customerApproval;[\s\S]{0,400}delete resetSbd\.rereadDecisions;/);
    const p = await policy();
    // After a fresh run whose rows still do not match, the hold is rows_not_found again and the offer is real (or retry / upload_again).
    expect(p.rereadOffer({ importStatus: 'parsed', sbd: {}, isChatDocument: false, documentSealValid: true, heldCode: 'rows_not_found_in_statement_text', originalWithinRetention: true, rereadsRecorded: [new Date().toISOString()] }).action).toBe('reread');
  });

  it('10.9: hold sentences carry the SERVER action (reread / retry tomorrow / upload_again), never a guess', async () => {
    const { holdSentence } = await import('../../../src/shared/importHoldSentences');
    expect(holdSentence('rows_corrected_from_text', { corrected: 2 }, { rereadAction: 'reread' })).toMatchObject({ action: 'reread', actionLabel: 'Re-read statement' });
    expect(holdSentence('rows_corrected_from_text', { corrected: 2 }, { rereadAction: 'retry' }).sentence).toMatch(/again tomorrow/);
    expect(holdSentence('rows_not_found_in_statement_text', null, { rereadAction: 'upload_again' }).action).toBe('upload_again');
    expect(holdSentence('rows_corrected_from_text', { corrected: 1 }, { rereadAction: 'reread' }).sentence).toBe("You changed 1 transaction from the statement text. Byte needs to confirm it with another reading before it's added.");
  });

  it('past the retention window → "upload again", and the original is not touched (no storage call, no read)', async () => {
    unsignedWithinRetention();
    doc().created_at = new Date(Date.now() - 73 * 3600 * 1000).toISOString();
    const r = await invoke((await reread).handler, userA, { importId: IMP_A });
    expect(r.statusCode).toBe(410);
    expect(r.json).toMatchObject({ error: 'original_expired', action: 'upload_again' });
    expect(storageCalls).toHaveLength(0);
    expect(ocrDispatches()).toHaveLength(0);
  });

  it('original missing from storage → "upload again", no read', async () => {
    unsignedWithinRetention();
    storageFiles = [];
    const r = await invoke((await reread).handler, userA, { importId: IMP_A });
    expect(r.statusCode).toBe(410);
    expect(r.json.error).toBe('original_missing');
    expect(ocrDispatches()).toHaveLength(0);
  });

  it('a storage path outside the customer\'s folder is refused before any storage call', async () => {
    unsignedWithinRetention();
    doc().storage_path = `${USER_B}/${DOC_B}/b.pdf`;
    const r = await invoke((await reread).handler, userA, { importId: IMP_A });
    expect(r.statusCode).toBe(403);
    expect(r.json.error).toBe('storage_path_not_owned');
    expect(storageCalls).toHaveLength(0);
    expect(ocrDispatches()).toHaveLength(0);
  });

  it('nothing to fix (validly signed), committed, another customer\'s import, a job token or no JWT → no read', async () => {
    unsignedWithinRetention();
    doc().extracted_data = { pageCoverage: FULL, docSeal: workerSeal(DOC_A, USER_A, '', FULL, 'job-1:r1') };
    expect((await invoke((await reread).handler, userA, { importId: IMP_A })).json.error).toBe('reread_not_needed');
    unsignedWithinRetention();
    imp().status = 'committed';
    expect((await invoke((await reread).handler, userA, { importId: IMP_A })).json.error).toBe('already_committed');
    expect((await invoke((await reread).handler, userA, { importId: IMP_B })).statusCode).toBe(404);
    imp().status = 'parsed';
    const tok = await jobTokenFor(DOC_A, 'ocr.run');
    expect((await invoke((await reread).handler, { ...userA, [JOB_TOKEN_HEADER]: tok }, { importId: IMP_A })).statusCode).toBe(401);
    expect((await invoke((await reread).handler, {}, { importId: IMP_A })).statusCode).toBe(401);
    expect(ocrDispatches()).toHaveLength(0);
  });

  it('cost guard: at most 3 re-reads per document per day, then a clear message and no read', async () => {
    unsignedWithinRetention();
    const recent = new Date(Date.now() - 60_000).toISOString();
    doc().metadata = { rereads: [recent, recent, recent, '2020-01-01T00:00:00Z'] };
    const r = await invoke((await reread).handler, userA, { importId: IMP_A });
    expect(r.statusCode).toBe(429);
    expect(r.json).toMatchObject({ error: 'reread_limit', limit: 3 });
    expect(String(r.json.message)).toMatch(/again tomorrow/);
    expect(r.json.rereadsRemaining).toBe(0);
    expect(ocrDispatches()).toHaveLength(0);
  });

  it('worker caches: only a reread token re-reads an unsigned document; a sealed one is never re-read; statement documents never take the ocr_jobs cache', async () => {
    const p = await policy();
    const base = { alreadyProcessed: true, hasUsableCachedEvidence: true };
    expect(p.skipAsAlreadyProcessed({ ...base, customerReread: true, documentSealValid: false })).toBe(false); // fresh read
    // Plan 10.9: a customer re-read token exists only after rereadOffer allowed it, so it always reads fresh.
    expect(p.skipAsAlreadyProcessed({ ...base, customerReread: true, documentSealValid: true })).toBe(false);
    expect(p.skipAsAlreadyProcessed({ ...base, customerReread: false, documentSealValid: false })).toBe(true); // never automatic
    expect(p.isCustomerReread({ src: 'reread-statement' }, true)).toBe(true);
    expect(p.isCustomerReread({ src: 'reread-statement' }, false)).toBe(false);
    expect(p.isCustomerReread({ src: 'prime-router' }, true)).toBe(false); // stale-lock recovery is not a re-read
    expect(p.mayApplyOcrJobCache({ isChatDocument: false })).toBe(false); // cache (2) + unsigned statement → fresh read
    expect(p.mayApplyOcrJobCache({ isChatDocument: true })).toBe(true);
  });
});
