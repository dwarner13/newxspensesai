/**
 * POST /.netlify/functions/set-import-issuer: RETIRED (410).
 *
 * Owner "BYTE BENCHMARK AUTHORIZATION" (2026-11-28): "GO to retire set-import-issuer.ts locally after
 * confirming no active dependencies."
 *
 * Why: it read imports.file_url and up to 20 transactions_staging rows by importId WITHOUT a customer
 * filter, and sent the file path plus up to 15 transaction descriptions to Claude Haiku (a model not
 * in the extraction architecture) to GUESS an institution. That guess was unverified and was written
 * to imports.issuer.
 *
 * Dependencies checked (2026-11-28):
 * - Its only caller is a fire-and-forget fetch in src/pages/UploadV2/UploadPageV2.tsx after commit.
 *   The upload never depended on its result, and a 410 answer changes nothing there. UI/UX Studio owns
 *   removing that call.
 * - imports.issuer had no other writer. Every reader already falls back when it is empty:
 *   - StatementHistory: statement institution, then file name, then "Unknown";
 *   - useReportsData: label, then "Unknown";
 *   - statement-coverage: statement_meta.issuer first;
 *   - accountGroups: file name, then "Unknown" (no longer BMO);
 *   - useImportList: statement_meta.issuer.
 *   Existing rows keep their stored value; nothing is deleted.
 * It answers 410 before reading the body or credentials, and never calls a provider or the database.
 * The previous implementation is in git history (before this commit).
 */

import type { Handler } from '@netlify/functions';
import { corsHeaders, jsonResponse } from './_shared/http.js';

export const handler: Handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: corsHeaders, body: '' };
  }
  return jsonResponse(410, {
    ok: false,
    error: { code: 'ENDPOINT_RETIRED', message: 'This endpoint is no longer available.' },
  });
};
