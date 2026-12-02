/**
 * B1 companion (AI Architecture HQ option A, owner-approved 2026-12-02): ocr-render-selftest verifies the signed
 * render_selftest token ITSELF and only then invokes the OCR worker's own handler with ONLY that header.
 * Missing/invalid token, a normal OCR job token, or a document body → 401 and the worker handler is NEVER invoked.
 * The response carries only the selftest result fields.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { randomUUID } from 'crypto';

const W = vi.hoisted(() => ({ calls: [] as Array<{ headers: Record<string, string>; body: unknown; method: string }>, reply: null as null | { statusCode: number; body: string } }));
vi.mock('../smart-import-ocr-background', () => ({
  handler: vi.fn(async (event: { headers: Record<string, string>; body: unknown; httpMethod: string }) => {
    W.calls.push({ headers: event.headers, body: event.body, method: event.httpMethod });
    return W.reply ?? { statusCode: 200, body: JSON.stringify({ ok: true, selftest: {
      nonce: 'n', rendered: true, width: 2550, height: 3301, imageBytes: 1489541, pages: 1, canvasBinary: 'linux-x64-gnu',
      canvasVersion: '1.2.1', node: 'v22.23.5', deploy: 'abc', error: '-', extraFieldThatMustNotLeak: 'x',
    } }) };
  }),
}));

const SECRET = 'synthetic-companion-signing-secret-0123456789abcdef';
const lib = await import('../_shared/ocrRenderSelftest');
const jobAuth = await import('../_shared/internalJobAuth');
const { handler } = await import('../ocr-render-selftest');

let spies: Array<ReturnType<typeof vi.spyOn>> = [];
beforeEach(() => {
  W.calls = []; W.reply = null;
  vi.stubEnv('INTERNAL_JOB_SIGNING_SECRET', SECRET);
  spies = (['log', 'warn', 'error', 'info'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
});
afterEach(() => { spies.forEach((s) => s.mockRestore()); vi.unstubAllEnvs(); });

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Netlify handler shapes
const call = async (method: string, headers: Record<string, string>, body: string | null = null): Promise<any> =>
  handler({ httpMethod: method, headers, body } as never, {} as never);
const nonce = () => randomUUID().replace(/-/g, '');

describe('ocr-render-selftest companion', () => {
  it.each(['GET', 'POST'])('%s with a valid selftest token → the worker handler runs with ONLY that header and no body; only result fields returned', async (m) => {
    const t = lib.issueRenderSelftestToken(nonce());
    const r = await call(m, { [lib.RENDER_SELFTEST_HEADER]: t, 'x-extra': 'never-forwarded', authorization: 'Bearer user-jwt' }, '{"docId":"d"}');
    expect(r.statusCode).toBe(200);
    expect(W.calls).toHaveLength(1);
    expect(W.calls[0].headers).toEqual({ [lib.RENDER_SELFTEST_HEADER]: t });
    expect(W.calls[0].body).toBe('');
    const body = JSON.parse(r.body);
    expect(Object.keys(body).sort()).toEqual(['canvasBinary', 'canvasVersion', 'deploy', 'error', 'height', 'imageBytes', 'node', 'nonce', 'ok', 'pages', 'rendered', 'width']);
    expect(body).toMatchObject({ ok: true, rendered: true, canvasBinary: 'linux-x64-gnu' });
    expect(r.headers['Access-Control-Allow-Origin']).toBeUndefined();
  });

  it.each([
    ['no header', {}],
    ['empty header', { [lib.RENDER_SELFTEST_HEADER]: '' }],
    ['forged token', { [lib.RENDER_SELFTEST_HEADER]: 'st1.eyJ2IjoxfQ.AAAA' }],
  ])('%s → 401 and the worker handler is NOT invoked', async (_l, headers) => {
    const r = await call('POST', headers as Record<string, string>, '{"docId":"dddddddd-0000-4000-8000-000000000001"}');
    expect(r.statusCode).toBe(401);
    expect(W.calls).toHaveLength(0);
  });

  it('a normal OCR JOB token (in either header) → 401; the worker handler is NOT invoked (no synchronous document processing)', async () => {
    const proof = { userId: '11111111-1111-4111-8111-111111111111', documentId: 'dddddddd-0000-4000-8000-000000000001', retryAllowed: false } as unknown as Parameters<typeof jobAuth.issueJobToken>[0];
    let jobToken = '';
    try { jobToken = jobAuth.issueJobToken(proof, { scope: 'ocr.run', src: 'test' }); } catch { jobToken = 'v1.forged.job'; }
    for (const headers of [{ [lib.RENDER_SELFTEST_HEADER]: jobToken }, { [jobAuth.JOB_TOKEN_HEADER]: jobToken }]) {
      const r = await call('POST', headers, JSON.stringify({ docId: 'dddddddd-0000-4000-8000-000000000001', userId: '11111111-1111-4111-8111-111111111111', importRunId: 'r' }));
      expect(r.statusCode).toBe(401);
    }
    expect(W.calls).toHaveLength(0);
  });

  it('other methods → 405, nothing invoked; an expired token → 401', async () => {
    expect((await call('PUT', { [lib.RENDER_SELFTEST_HEADER]: lib.issueRenderSelftestToken(nonce()) })).statusCode).toBe(405);
    const expired = lib.issueRenderSelftestToken(nonce(), { now: Date.now() - 3_600_000, ttlSeconds: 60 });
    expect((await call('GET', { [lib.RENDER_SELFTEST_HEADER]: expired })).statusCode).toBe(401);
    expect(W.calls).toHaveLength(0);
  });

  it('fail-closed: the worker reports rendered:false (or no result) → 503', async () => {
    W.reply = { statusCode: 503, body: JSON.stringify({ ok: false, selftest: { nonce: 'n', rendered: false, width: 0, height: 0, imageBytes: 0, pages: 0, canvasBinary: 'linux-x64-gnu', canvasVersion: '1.2.1', node: 'v22', deploy: '-', error: 'NativeBindingError' } }) };
    const r = await call('GET', { [lib.RENDER_SELFTEST_HEADER]: lib.issueRenderSelftestToken(nonce()) });
    expect(r.statusCode).toBe(503);
    expect(JSON.parse(r.body)).toMatchObject({ ok: false, rendered: false, error: 'NativeBindingError' });
    W.reply = { statusCode: 500, body: 'not json' };
    expect((await call('GET', { [lib.RENDER_SELFTEST_HEADER]: lib.issueRenderSelftestToken(nonce()) })).statusCode).toBe(503);
  });
});
