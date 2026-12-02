/**
 * RUNTIME GATE (B1, 2026-12-02; AI Architecture HQ option A, owner-approved): prove the DEPLOYED OCR worker code
 * renders a scanned page with its own packaging, before publishing. For post-deploy verification of a DRAFT deploy.
 *
 *   1. mints a signed render_selftest token (random nonce; no user, no document) with the SAME module the worker
 *      verifies against (netlify/functions/_shared/ocrRenderSelftest.ts) and INTERNAL_JOB_SIGNING_SECRET from the
 *      environment (never printed);
 *   2. calls <DRAFT_URL>/.netlify/functions/ocr-render-selftest (the synchronous companion, which runs the OCR
 *      worker's own handler and selftest branch; the CI gate proves its canvas packaging is byte-identical);
 *   3. passes (exit 0) ONLY if the response is rendered:true with canvasBinary linux-x64-gnu for this nonce;
 *      anything else blocks the publish (exit 1). Prints only the selftest result fields.
 *
 * (The earlier log-based readback was removed: Netlify does not serve a background function's console output
 * through `netlify logs`.)
 *
 * Secret handling: run in the owner's own terminal with the STAGING value injected and never displayed, e.g.
 *   netlify dev:exec --context <ctx> -- npx -y tsx scripts/ci/verify-ocr-render-selftest.ts
 * Env: INTERNAL_JOB_SIGNING_SECRET, DRAFT_URL (deploy permalink, https://<deployId>--<site>.netlify.app).
 */
import { randomBytes } from 'node:crypto';
import { issueRenderSelftestToken, RENDER_SELFTEST_HEADER } from '../../netlify/functions/_shared/ocrRenderSelftest';

const DRAFT_URL = String(process.env.DRAFT_URL || '').replace(/\/+$/, '');
const FIELDS = ['nonce', 'rendered', 'width', 'height', 'imageBytes', 'pages', 'canvasBinary', 'canvasVersion', 'node', 'deploy', 'error'];
const fail = (msg: string): never => { console.error(`FAIL: ${msg} (publish blocked)`); process.exit(1); };

async function main() {
  if (!/^https:\/\/[a-f0-9]{24}--[a-z0-9-]+\.netlify\.app$/.test(DRAFT_URL)) fail('DRAFT_URL must be a deploy permalink (https://<deployId>--<site>.netlify.app)');
  if (!process.env.INTERNAL_JOB_SIGNING_SECRET) fail('INTERNAL_JOB_SIGNING_SECRET is not set (value never printed)');

  const nonce = randomBytes(18).toString('base64url');
  const res = await fetch(`${DRAFT_URL}/.netlify/functions/ocr-render-selftest`, {
    method: 'GET',
    headers: { [RENDER_SELFTEST_HEADER]: issueRenderSelftestToken(nonce) },
    signal: AbortSignal.timeout(60_000),
  }).catch((e: Error) => fail(`request failed: ${e?.name || 'Error'}`));
  let body: Record<string, unknown> = {};
  try { body = (await res.json()) as Record<string, unknown>; } catch { fail(`HTTP ${res.status}, no JSON result`); }
  const shown = Object.fromEntries(FIELDS.map((k) => [k, body[k] ?? null]));
  console.log(`HTTP ${res.status} ${JSON.stringify(shown)}`);
  if (res.status !== 200) fail(`HTTP ${res.status}`);
  if (body.nonce !== nonce) fail('the result is not for this nonce');
  if (body.rendered !== true) fail('the deployed OCR worker code did NOT render');
  if (body.canvasBinary !== 'linux-x64-gnu') fail(`unexpected canvas binding: ${String(body.canvasBinary)}`);
  console.log('PASS: the deployed OCR worker code rendered a synthetic scanned page with the linux-x64-gnu canvas binding');
}
main().catch((e) => fail((e as Error)?.name || 'Error'));
