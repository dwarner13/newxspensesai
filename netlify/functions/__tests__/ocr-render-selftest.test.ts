/**
 * B1 (2026-12-02): the in-worker render selftest (owner: same rendering implementation and packaging as the OCR
 * function; AI Architecture HQ hard requirements).
 *  - only a valid signed render_selftest token runs it; it renders the bundled SYNTHETIC fixture through the
 *    worker's own pdfToImages with the production options, and touches no database, storage or provider;
 *  - fail-closed: a render error → rendered:false (error NAME only), 503;
 *  - a normal ocr.run job token cannot trigger the selftest, and a selftest token cannot process a document;
 *  - the log line carries numbers and labels only.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash, randomUUID } from 'crypto';

const S = vi.hoisted(() => ({
  render: { calls: [] as Array<{ sha: string; opts: Record<string, unknown> }>, mode: 'ok' as 'ok' | 'throw' | 'empty' },
  db: { from: 0, storage: 0 },
  net: [] as string[],
}));

const fakeClient = {
  auth: { getUser: async () => ({ data: { user: { id: '11111111-1111-4111-8111-111111111111' } }, error: null }) },
  from: (table: string) => {
    S.db.from += 1;
    const q: Record<string, unknown> = {};
    const chain = () => q;
    Object.assign(q, {
      select: chain, eq: chain, in: chain, is: chain, order: chain, limit: chain, update: chain, insert: chain, upsert: chain,
      maybeSingle: async () => ({ data: table === 'user_documents' ? { id: 'dddddddd-0000-4000-8000-000000000001', user_id: '11111111-1111-4111-8111-111111111111' } : null, error: null }),
      single: async () => ({ data: null, error: { message: 'n/a' } }),
      then: (res: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(res),
    });
    return q;
  },
  storage: { from: () => { S.db.storage += 1; return {}; } },
};
vi.mock('../_shared/supabase', () => ({ admin: () => fakeClient, serverSupabase: () => fakeClient }));
vi.mock('../_shared/upload', () => ({ admin: () => fakeClient, markDocStatus: async () => undefined }));
vi.mock('../../../src/lib/ai/userActivity', () => ({ logUserEvent: async () => undefined, recalcFluency: async () => undefined }));
vi.mock('openai', () => {
  class SpyOpenAI {
    chat = { completions: { create: async () => { S.net.push('openai'); throw new Error('must not be called'); } } };
    moderations = { create: async () => { S.net.push('openai'); throw new Error('must not be called'); } };
  }
  return { default: SpyOpenAI, OpenAI: SpyOpenAI };
});
vi.mock('../lib/pdf/pdfToImages', () => ({
  pdfToImages: async (pdf: Buffer, opts: Record<string, unknown>) => {
    S.render.calls.push({ sha: createHash('sha256').update(pdf).digest('hex'), opts });
    if (S.render.mode === 'throw') { const e = new Error('Cannot find native binding — statement text must never be logged'); e.name = 'NativeBindingError'; throw e; }
    if (S.render.mode === 'empty') return { pages: [], totalPages: 1, processedPages: 0, truncated: false };
    return { pages: [{ pageIndex: 0, imageBuffer: Buffer.alloc(5000, 1), width: 2550, height: 3300 }], totalPages: 1, processedPages: 1, truncated: false };
  },
}));

const SECRET = 'synthetic-selftest-signing-secret-0123456789abcdef';
const lib = await import('../_shared/ocrRenderSelftest');
const fixture = await import('../_shared/ocrSelftestFixture');
const jobAuth = await import('../_shared/internalJobAuth');
const worker = await import('../smart-import-ocr-background');

let logs: string[] = [];
let spies: Array<ReturnType<typeof vi.spyOn>> = [];
beforeEach(() => {
  S.render.calls = []; S.render.mode = 'ok'; S.db.from = 0; S.db.storage = 0; S.net = [];
  vi.stubEnv('INTERNAL_JOB_SIGNING_SECRET', SECRET);
  vi.stubEnv('DEPLOY_URL', 'https://deploy-selftest--synthetic-staging.netlify.app');
  vi.stubGlobal('fetch', vi.fn(async (u: unknown) => { S.net.push(String(u)); return new Response('{}', { status: 599 }); }));
  logs = [];
  const cap = (...a: unknown[]) => { logs.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); };
  spies = (['log', 'warn', 'error', 'info'] as const).map((m) => vi.spyOn(console, m).mockImplementation(cap));
});
afterEach(() => { spies.forEach((s) => s.mockRestore()); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Netlify handler shapes
const invoke = async (headers: Record<string, string>, body: Record<string, unknown> = {}): Promise<any> =>
  worker.handler({ httpMethod: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) } as never, {} as never);
const nonce = () => randomUUID().replace(/-/g, '');
const selftestLines = () => logs.filter((l) => l.startsWith('[OCR-SELFTEST] nonce='));

describe('render selftest token', () => {
  it('round-trips; nonce comes back; domain-separated from the job-token key', () => {
    const n = nonce();
    const t = lib.issueRenderSelftestToken(n);
    expect(lib.verifyRenderSelftestToken(t)).toEqual({ ok: true, nonce: n });
    expect(t.startsWith('st1.')).toBe(true);
  });
  it.each([
    ['tampered payload', (t: string) => { const p = t.split('.'); return `${p[0]}.${p[1].slice(0, -2)}xx.${p[2]}`; }, 'signature'],
    ['tampered signature', (t: string) => `${t.slice(0, -3)}abc`, 'signature'],
    ['wrong prefix', (t: string) => t.replace(/^st1/, 'v1'), 'malformed'],
    ['not a string', () => 42 as unknown as string, 'malformed'],
  ])('rejects %s', (_l, mutate, code) => {
    expect(lib.verifyRenderSelftestToken(mutate(lib.issueRenderSelftestToken(nonce())))).toMatchObject({ ok: false, code });
  });
  it('rejects an expired token and a token signed with another secret; no secret → not_configured', () => {
    const t = lib.issueRenderSelftestToken(nonce(), { now: Date.now() - 3_600_000, ttlSeconds: 60 });
    expect(lib.verifyRenderSelftestToken(t)).toMatchObject({ ok: false, code: 'expired' });
    const other = lib.issueRenderSelftestToken(nonce(), { env: { INTERNAL_JOB_SIGNING_SECRET: 'a-different-secret-0123456789abcdefghij' } });
    expect(lib.verifyRenderSelftestToken(other)).toMatchObject({ ok: false, code: 'signature' });
    expect(lib.verifyRenderSelftestToken(lib.issueRenderSelftestToken(nonce()), { env: {} })).toMatchObject({ ok: false, code: 'not_configured' });
  });
});

describe('the worker runs the selftest through its own pdfToImages and nothing else', () => {
  it('valid token → renders the bundled synthetic fixture with the production options; one label-only log line; no DB, storage or network', async () => {
    const n = nonce();
    const r = await invoke({ [lib.RENDER_SELFTEST_HEADER]: lib.issueRenderSelftestToken(n) }, { docId: 'ignored', userId: 'ignored' });
    expect(r.statusCode).toBe(200);
    expect(S.render.calls).toHaveLength(1);
    expect(S.render.calls[0].sha).toBe(fixture.OCR_SELFTEST_FIXTURE_SHA256);
    expect(S.render.calls[0].opts).toMatchObject({ maxPages: 10, scale: 300 / 72, maxImageBytes: 950 * 1024, continueOnPageError: true });
    expect(S.db).toEqual({ from: 0, storage: 0 });
    expect(S.net).toEqual([]);
    const lines = selftestLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(new RegExp(`^\\[OCR-SELFTEST\\] nonce=${n} rendered=true width=2550 height=3300 imageBytes=5000 pages=1 canvasBinary=\\S+ canvasVersion=\\S+ node=v\\d+\\S* deploy=\\S+ error=-$`));
  });

  it('fail-closed: a render error → rendered:false, 503; the log carries the error NAME only (no message)', async () => {
    S.render.mode = 'throw';
    const r = await invoke({ [lib.RENDER_SELFTEST_HEADER]: lib.issueRenderSelftestToken(nonce()) });
    expect(r.statusCode).toBe(503);
    const line = selftestLines()[0];
    expect(line).toMatch(/rendered=false .* error=NativeBindingError$/);
    expect(logs.join('\n')).not.toMatch(/statement text|Cannot find native binding/);
  });

  it('no page produced → rendered:false', async () => {
    S.render.mode = 'empty';
    const r = await invoke({ [lib.RENDER_SELFTEST_HEADER]: lib.issueRenderSelftestToken(nonce()) });
    expect(r.statusCode).toBe(503);
    expect(selftestLines()[0]).toMatch(/rendered=false .* error=NoImage$/);
  });

  it.each([
    ['forged', 'st1.eyJ2IjoxfQ.AAAA'],
    ['empty', ''],
  ])('%s selftest header → 401; nothing rendered; no DB, storage or network', async (_l, token) => {
    const r = await invoke({ [lib.RENDER_SELFTEST_HEADER]: token }, { docId: 'x' });
    expect(r.statusCode).toBe(401);
    expect(S.render.calls).toHaveLength(0);
    expect(S.db).toEqual({ from: 0, storage: 0 });
    expect(S.net).toEqual([]);
    expect(selftestLines()).toHaveLength(0);
  });
});

describe('the synchronous companion runs THIS worker branch end to end', () => {
  it('companion + real worker: rendered result returned synchronously; same fixture, same options; no DB, storage or network', async () => {
    const companion = await import('../ocr-render-selftest');
    const n = nonce();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Netlify handler shapes
    const r: any = await companion.handler({ httpMethod: 'GET', headers: { [lib.RENDER_SELFTEST_HEADER]: lib.issueRenderSelftestToken(n) }, body: null } as never, {} as never);
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.body)).toMatchObject({ ok: true, nonce: n, rendered: true, width: 2550, height: 3300, pages: 1 });
    expect(S.render.calls).toHaveLength(1);
    expect(S.render.calls[0].sha).toBe(fixture.OCR_SELFTEST_FIXTURE_SHA256);
    expect(S.db).toEqual({ from: 0, storage: 0 });
    expect(S.net).toEqual([]);
  });
});

describe('the two token kinds never cross', () => {
  it('a normal ocr.run JOB token cannot trigger the selftest (rejected in the selftest header)', async () => {
    const a = await jobAuth.authenticateUser({ headers: { authorization: 'Bearer t' } });
    if (!a.ok) throw new Error('setup');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- fake client satisfies the ownership shape
    const o = await jobAuth.verifyOwnership(fakeClient as any, a.principal, { documentId: 'dddddddd-0000-4000-8000-000000000001' });
    if (!o.ok) throw new Error('setup ownership');
    const jobToken = jobAuth.issueJobToken(o.proof, { scope: 'ocr.run', src: 'test' });
    S.db.from = 0;
    const r = await invoke({ [lib.RENDER_SELFTEST_HEADER]: jobToken });
    expect(r.statusCode).toBe(401);
    expect(S.render.calls).toHaveLength(0);
    expect(lib.verifyRenderSelftestToken(jobToken)).toMatchObject({ ok: false });
  });

  it('a SELFTEST token cannot process a document (rejected as a job token; no document work)', async () => {
    const r = await invoke({ [jobAuth.JOB_TOKEN_HEADER]: lib.issueRenderSelftestToken(nonce()) }, { docId: 'd', userId: '11111111-1111-4111-8111-111111111111', importRunId: 'r' });
    expect(r.statusCode).toBe(401);
    expect(S.render.calls).toHaveLength(0);
    expect(S.db.storage).toBe(0);
    expect(selftestLines()).toHaveLength(0);
  });
});
