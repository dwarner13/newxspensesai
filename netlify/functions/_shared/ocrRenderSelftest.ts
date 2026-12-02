/**
 * IN-WORKER RENDER SELFTEST (B1 live failure, 2026-12-02; owner requirement: "must use the same rendering
 * implementation and dependency packaging as the actual OCR function"; AI Architecture HQ design).
 *
 * The deployed smart-import-ocr-background function accepts ONE extra kind of request: a signed internal
 * `render_selftest` token. It then renders page 1 of the committed SYNTHETIC scanned fixture through the worker's
 * own pdfToImages (same module, same options, same bundled @napi-rs/canvas binding) and emits ONE log line that the
 * post-deploy verification reads back by nonce:
 *
 *   [OCR-SELFTEST] nonce=<n> rendered=<bool> width=<w> height=<h> imageBytes=<b> pages=<p> canvasBinary=<platform>
 *                  canvasVersion=<v> node=<v> deploy=<id> error=<name|->
 *
 * Fail-closed and privacy-safe:
 *  - the token is an HMAC over {kind:'render_selftest', aud, nonce, iat, exp} with a key DERIVED from the existing
 *    INTERNAL_JOB_SIGNING_SECRET under its own label (domain-separated from job tokens; no new secret); short TTL;
 *  - it carries no user, no document and no input; the branch reads nothing but the bundled fixture, never touches
 *    the database, storage or any provider, and returns before any job authorization or document work;
 *  - an ocr.run job token is never accepted as a selftest token, and a selftest token is never a job token;
 *  - logs carry numbers, a platform label and the error NAME only (never an image, text or stack).
 */
import { createHmac, timingSafeEqual } from 'crypto';
import { OCR_SELFTEST_FIXTURE_PDF_BASE64 } from './ocrSelftestFixture.js';

export const RENDER_SELFTEST_HEADER = 'x-xai-ocr-render-selftest';
export const RENDER_SELFTEST_KIND = 'render_selftest';
export const RENDER_SELFTEST_AUDIENCE = 'smart-import-ocr-background';
const KEY_LABEL = 'xspensesai/ocr-render-selftest/v1';
const MAX_TTL_SECONDS = 600;
const CLOCK_SKEW_SECONDS = 30;
const MAX_TOKEN_LENGTH = 1024;
const MIN_SECRET_LENGTH = 32;
const NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;

type Env = Record<string, string | undefined>;
const b64u = (b: Buffer) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64u = (s: string) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

function selftestKey(env: Env): Buffer | null {
  const secret = env.INTERNAL_JOB_SIGNING_SECRET;
  if (!secret || secret.length < MIN_SECRET_LENGTH) return null;
  return createHmac('sha256', secret).update(KEY_LABEL).digest();
}

/** Mint a selftest token (post-deploy verification only; it holds the signing secret locally, never printed). */
export function issueRenderSelftestToken(nonce: string, opts: { env?: Env; now?: number; ttlSeconds?: number } = {}): string {
  const key = selftestKey(opts.env ?? process.env);
  if (!key) throw new Error('render selftest: signing secret not configured');
  if (!NONCE_RE.test(nonce)) throw new Error('render selftest: invalid nonce');
  const iat = Math.floor((opts.now ?? Date.now()) / 1000);
  const ttl = Math.min(MAX_TTL_SECONDS, Math.max(1, opts.ttlSeconds ?? 300));
  const payload = b64u(Buffer.from(JSON.stringify({ v: 1, kind: RENDER_SELFTEST_KIND, aud: RENDER_SELFTEST_AUDIENCE, nonce, iat, exp: iat + ttl })));
  return `st1.${payload}.${b64u(createHmac('sha256', key).update(`st1.${payload}`).digest())}`;
}

/** ok:true carries the nonce; ok:false carries a reason code (one object type, so callers need no narrowing). */
export type SelftestVerdict = { ok: boolean; nonce?: string; code?: 'not_configured' | 'malformed' | 'signature' | 'claims' | 'expired' };

/** Verify a selftest token. Never throws; returns a reason code only. */
export function verifyRenderSelftestToken(token: unknown, opts: { env?: Env; now?: number } = {}): SelftestVerdict {
  const key = selftestKey(opts.env ?? process.env);
  if (!key) return { ok: false, code: 'not_configured' };
  if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) return { ok: false, code: 'malformed' };
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'st1' || !parts[1] || !parts[2]) return { ok: false, code: 'malformed' };
  const expected = createHmac('sha256', key).update(`st1.${parts[1]}`).digest();
  const given = fromB64u(parts[2]);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, code: 'signature' };
  let claims: Record<string, unknown>;
  try { claims = JSON.parse(fromB64u(parts[1]).toString('utf8')); } catch { return { ok: false, code: 'malformed' }; }
  const keys = Object.keys(claims).sort().join(',');
  if (keys !== 'aud,exp,iat,kind,nonce,v' || claims.v !== 1 || claims.kind !== RENDER_SELFTEST_KIND || claims.aud !== RENDER_SELFTEST_AUDIENCE
    || typeof claims.nonce !== 'string' || !NONCE_RE.test(claims.nonce) || typeof claims.iat !== 'number' || typeof claims.exp !== 'number') {
    return { ok: false, code: 'claims' };
  }
  const now = Math.floor((opts.now ?? Date.now()) / 1000);
  if (claims.exp - claims.iat > MAX_TTL_SECONDS || claims.iat > now + CLOCK_SKEW_SECONDS || claims.exp < now - CLOCK_SKEW_SECONDS) {
    return { ok: false, code: 'expired' };
  }
  return { ok: true, nonce: claims.nonce };
}

/** The selftest header, case-insensitively (Netlify lower-cases header names, tests may not). */
export function renderSelftestHeader(headers: Record<string, string | undefined> | null | undefined): string | undefined {
  for (const [k, v] of Object.entries(headers || {})) if (k.toLowerCase() === RENDER_SELFTEST_HEADER) return v ?? '';
  return undefined;
}

type RenderFn = (pdf: Buffer, opts: { maxPages: number; scale: number; maxImageBytes: number; continueOnPageError: boolean }) =>
  Promise<{ pages: Array<{ imageBuffer: Buffer; width: number; height: number }>; totalPages: number }>;

export type SelftestResult = {
  nonce: string; rendered: boolean; width: number; height: number; imageBytes: number; pages: number;
  canvasBinary: string; canvasVersion: string; node: string; deploy: string; error: string;
};

/** Which native binding this runtime loads for @napi-rs/canvas (label only). */
function canvasBinaryLabel(): string {
  let libc = '';
  try {
    const report = (process as unknown as { report?: { getReport?: () => { header?: { glibcVersionRuntime?: string } } } }).report?.getReport?.();
    libc = report?.header?.glibcVersionRuntime ? 'gnu' : (process.platform === 'linux' ? 'musl' : '');
  } catch { libc = ''; }
  return [process.platform, process.arch, libc].filter(Boolean).join('-');
}

function canvasPackageVersion(): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires -- runtime lookup inside the bundled (CJS) worker
    const req = typeof require === 'function' ? require : null;
    return req ? String((req('@napi-rs/canvas/package.json') as { version?: string }).version || 'unknown') : 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Render page 1 of the bundled synthetic scanned fixture through the worker's OWN pdfToImages with the worker's
 * production options. Fail-closed: any error → rendered:false with the error NAME. No provider, DB or storage call.
 */
export async function runRenderSelftest(
  nonce: string,
  render: RenderFn,
  options: { maxPages: number; scale: number; maxImageBytes: number },
  deployId: string | null,
): Promise<SelftestResult> {
  const base = {
    nonce, rendered: false, width: 0, height: 0, imageBytes: 0, pages: 0,
    canvasBinary: canvasBinaryLabel(), canvasVersion: canvasPackageVersion(), node: process.version, deploy: deployId || '-', error: '-',
  };
  try {
    const pdf = Buffer.from(OCR_SELFTEST_FIXTURE_PDF_BASE64, 'base64');
    const r = await render(pdf, { ...options, continueOnPageError: true });
    const first = r.pages[0];
    const rendered = Boolean(first && first.width > 0 && first.height > 0 && first.imageBuffer?.length > 1000);
    return { ...base, rendered, width: first?.width ?? 0, height: first?.height ?? 0, imageBytes: first?.imageBuffer?.length ?? 0, pages: r.pages.length, error: rendered ? '-' : 'NoImage' };
  } catch (e) {
    return { ...base, error: (e as Error)?.name || 'Error' };
  }
}

/** The ONE log line (numbers, labels and the error name only). */
export function selftestLogLine(r: SelftestResult): string {
  return `[OCR-SELFTEST] nonce=${r.nonce} rendered=${r.rendered} width=${r.width} height=${r.height} imageBytes=${r.imageBytes} pages=${r.pages} `
    + `canvasBinary=${r.canvasBinary} canvasVersion=${r.canvasVersion} node=${r.node} deploy=${r.deploy} error=${r.error}`;
}
