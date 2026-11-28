/**
 * Owner "BYTE BENCHMARK AUTHORIZATION" (2026-11-28):
 * - "Correct unidentified institutions defaulting to BMO. Unknown must remain unknown until verified."
 * - "GO to retire set-import-issuer.ts locally after confirming no active dependencies. Add regression tests."
 * Synthetic data only. The database and providers are spies that fail the test if touched.
 */
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

const touched = (): never => { throw new Error('database / provider must not be touched'); };
vi.mock('../_shared/supabase.js', () => ({ serverSupabase: () => ({ from: touched, rpc: touched, storage: { from: touched } }) }));
vi.mock('@anthropic-ai/sdk', () => ({ default: vi.fn(() => ({ messages: { create: touched } })) }));

const ROOT = path.resolve(__dirname, '../../..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('set-import-issuer is retired (410)', () => {
  it.each([
    ['POST with a body and a token', { httpMethod: 'POST', headers: { authorization: 'Bearer anything' }, body: JSON.stringify({ importId: 'someone-elses-import' }) }],
    ['POST with no credentials', { httpMethod: 'POST', headers: {}, body: '{}' }],
    ['GET', { httpMethod: 'GET', headers: {}, body: null }],
  ])('%s → 410 ENDPOINT_RETIRED; no database or provider call', async (_label, event) => {
    const { handler } = await import('../set-import-issuer');
    const r = (await handler(event as never, {} as never)) as { statusCode: number; body: string };
    expect(r.statusCode).toBe(410);
    expect(JSON.parse(r.body).error.code).toBe('ENDPOINT_RETIRED');
  });

  it('OPTIONS still answers the CORS preflight', async () => {
    const { handler } = await import('../set-import-issuer');
    const r = (await handler({ httpMethod: 'OPTIONS', headers: {} } as never, {} as never)) as { statusCode: number };
    expect(r.statusCode).toBe(204);
  });

  it('the source no longer reads imports or staging, and never calls a model', () => {
    const src = read('netlify/functions/set-import-issuer.ts').replace(/\/\*[\s\S]*?\*\//g, '');
    expect(src).not.toMatch(/from\(['"](imports|transactions_staging)['"]\)/);
    expect(src).not.toMatch(/anthropic|haiku|messages\.create/i);
  });

  it('no server function calls it', () => {
    const dir = path.join(ROOT, 'netlify/functions');
    const callers = fs.readdirSync(dir).filter((f) => f.endsWith('.ts') && f !== 'set-import-issuer.ts')
      .filter((f) => fs.readFileSync(path.join(dir, f), 'utf8').includes('set-import-issuer'));
    expect(callers).toEqual([]);
  });
});

describe('an unidentified institution stays Unknown (never BMO)', () => {
  it('accountGroups.detectIssuer: no column and an unrecognised name → Unknown', async () => {
    const { detectIssuer, groupImportsIntoAccounts } = await import('../../../src/lib/accountGroups');
    expect(detectIssuer({ id: 'x', docName: 'statement.pdf' })).toBe('Unknown');
    expect(detectIssuer({ id: 'x', docName: null, file_name: null })).toBe('Unknown');
    // A recognised name or a stored issuer is still used.
    expect(detectIssuer({ id: 'x', docName: 'BMO chequing.pdf' })).toBe('BMO');
    expect(detectIssuer({ id: 'x', issuer: 'Northbridge Credit Union', docName: 'x.pdf' })).toBe('Northbridge Credit Union');
    const groups = groupImportsIntoAccounts([{ id: 'a', status: 'committed', docName: 'march.pdf' }]);
    expect(groups.map((g) => g.id)).toEqual(['Unknown|Chequing']);
  });

  it('byte-ocr-parse never labels a parse as BMO', () => {
    const src = read('netlify/functions/byte-ocr-parse.ts');
    expect(src).not.toMatch(/detectedFormat:[^\n]*BMO/);
  });
});
