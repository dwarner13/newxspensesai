/**
 * GET/POST /.netlify/functions/ocr-render-selftest — SYNCHRONOUS readback of the OCR worker's render selftest
 * (B1, 2026-12-02; owner-approved companion, AI Architecture HQ option A).
 *
 * Netlify does not serve a BACKGROUND function's console output through `netlify logs`, so the worker's selftest
 * line cannot be read back after a deploy. This companion imports the WORKER MODULE ITSELF and invokes the worker's
 * OWN handler with the selftest header, so the exact same branch runs with the same bundled pdfToImages + canvas
 * binding (the CI gate proves the canvas files and the renderer source are byte-identical in both archives).
 *
 *  - It FIRST verifies the signed render_selftest token on its own; missing/invalid → 401 WITHOUT invoking the worker.
 *  - It never reads the request body and never forwards anything but the verified selftest header, so it can never
 *    process a document or run a normal OCR job synchronously.
 *  - The response is ONLY the selftest result fields (numbers, labels, the error name). No CORS headers
 *    (server-to-server only). No database, storage or provider access (the worker's selftest branch has none).
 */
import type { Handler } from '@netlify/functions';
import { handler as ocrWorkerHandler } from './smart-import-ocr-background.js';
import { RENDER_SELFTEST_HEADER, renderSelftestHeader, verifyRenderSelftestToken } from './_shared/ocrRenderSelftest.js';

const RESULT_FIELDS = ['nonce', 'rendered', 'width', 'height', 'imageBytes', 'pages', 'canvasBinary', 'canvasVersion', 'node', 'deploy', 'error'] as const;
const json = (statusCode: number, body: Record<string, unknown>) => ({
  statusCode,
  headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  body: JSON.stringify(body),
});

export const handler: Handler = async (event, context) => {
  if (event.httpMethod !== 'GET' && event.httpMethod !== 'POST') return json(405, { ok: false, error: 'method_not_allowed' });
  const token = renderSelftestHeader(event.headers as Record<string, string | undefined>);
  const verdict = verifyRenderSelftestToken(token);
  if (token === undefined || !verdict.ok || !verdict.nonce) {
    console.warn('[OCR-SELFTEST] companion denied', { code: verdict.code ?? 'missing' });
    return json(401, { ok: false, error: 'Unauthorized' });
  }
  // The worker's own handler, with ONLY the verified selftest header (no body, no other header).
  const event_ = { httpMethod: 'POST', headers: { [RENDER_SELFTEST_HEADER]: String(token) }, body: '', isBase64Encoded: false } as unknown as Parameters<Handler>[0];
  const res = (await ocrWorkerHandler(event_, context, () => undefined)) as unknown as { body?: string } | undefined;
  let selftest: Record<string, unknown> | null = null;
  try {
    selftest = (JSON.parse(String(res?.body || '{}')) as { selftest?: Record<string, unknown> }).selftest ?? null;
  } catch {
    selftest = null;
  }
  if (!selftest) return json(503, { ok: false, rendered: false, error: 'NoSelftestResult' });
  const out = Object.fromEntries(RESULT_FIELDS.map((k) => [k, selftest![k] ?? null]));
  return json(out.rendered === true ? 200 : 503, { ok: out.rendered === true, ...out });
};
