/**
 * RUNTIME GATE (B1, 2026-12-02; AI Architecture HQ condition C2b, log-based readback): prove the DEPLOYED OCR worker
 * renders a scanned page with its own packaging, before publishing. For post-deploy verification of a DRAFT deploy.
 *
 *   1. mints a signed render_selftest token (random nonce; no user, no document) with the SAME module the worker
 *      verifies against (netlify/functions/_shared/ocrRenderSelftest.ts) and INTERNAL_JOB_SIGNING_SECRET from the
 *      environment (never printed);
 *   2. invokes <DRAFT_URL>/.netlify/functions/smart-import-ocr-background with the selftest header (background → 202);
 *   3. reads that deploy's function logs with the Netlify CLI (`netlify logs --source functions --deploy-id ...
 *      --function smart-import-ocr-background --json`), waiting up to 120 s for the line with this nonce;
 *   4. exits 0 only if the line says rendered=true (and prints only the label-only selftest line).
 *
 * Env: INTERNAL_JOB_SIGNING_SECRET, DRAFT_URL (deploy permalink, https://<deployId>--<site>.netlify.app),
 *      DEPLOY_ID, NETLIFY_SITE_ID (or a linked folder) and a logged-in Netlify CLI / NETLIFY_AUTH_TOKEN.
 * Run: npx -y tsx scripts/ci/verify-ocr-render-selftest.ts
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { issueRenderSelftestToken, RENDER_SELFTEST_HEADER } from '../../netlify/functions/_shared/ocrRenderSelftest';

const DRAFT_URL = String(process.env.DRAFT_URL || '').replace(/\/+$/, '');
const DEPLOY_ID = String(process.env.DEPLOY_ID || '');
const WAIT_MS = 120_000;
const fail = (msg: string): never => { console.error(`FAIL: ${msg}`); process.exit(1); };

async function main() {
  if (!/^https:\/\/[a-f0-9]{24}--[a-z0-9-]+\.netlify\.app$/.test(DRAFT_URL)) fail('DRAFT_URL must be a deploy permalink (https://<deployId>--<site>.netlify.app)');
  if (!/^[a-f0-9]{24}$/.test(DEPLOY_ID) || !DRAFT_URL.startsWith(`https://${DEPLOY_ID}--`)) fail('DEPLOY_ID must match the DRAFT_URL permalink');
  if (!process.env.INTERNAL_JOB_SIGNING_SECRET) fail('INTERNAL_JOB_SIGNING_SECRET is not set (value never printed)');

  const nonce = randomBytes(18).toString('base64url');
  const token = issueRenderSelftestToken(nonce);
  const res = await fetch(`${DRAFT_URL}/.netlify/functions/smart-import-ocr-background`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [RENDER_SELFTEST_HEADER]: token },
    body: '{}',
  });
  console.log(`invoked the draft worker: HTTP ${res.status} (background functions answer 202)`);

  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10_000));
    let out = '';
    try {
      out = execFileSync('npx', ['-y', 'netlify-cli@27.22.0', 'logs', '--source', 'functions', '--deploy-id', DEPLOY_ID,
        '--function', 'smart-import-ocr-background', '--json', '--since', '10m'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64e6, shell: process.platform === 'win32' });
    } catch (e) {
      out = String((e as { stdout?: string }).stdout || '');
    }
    // Print and evaluate ONLY the selftest line for this nonce (never any other log content).
    const m = out.match(new RegExp(`\\[OCR-SELFTEST\\] nonce=${nonce} [^"\\n]*`));
    if (m) {
      console.log(m[0]);
      if (/ rendered=true /.test(`${m[0]} `)) { console.log('PASS: the deployed OCR worker rendered a synthetic scanned page'); return; }
      fail('the deployed OCR worker did NOT render (publish blocked)');
    }
  }
  fail(`no selftest line for this nonce within ${WAIT_MS / 1000}s (publish blocked)`);
}
main().catch((e) => fail((e as Error)?.name || 'Error'));
