/**
 * Smart Import CSV route (Byte chat "Import this statement" for CSV): internal csv.parse job token only.
 * Reads the STORED original and hands it to the ONE spreadsheet reader (_shared/spreadsheetImport.ts):
 * section 9 rules, signed reader, authoritative run (CAS), sealed evidence. Never approves or commits.
 */

import { Handler } from '@netlify/functions';
import { admin, markDocStatus } from './_shared/upload.js';
import { authorizeJobRequest, claimedUserIdMatches, type OwnershipClient } from './_shared/internalJobAuth.js';
import { importSpreadsheetDocument } from './_shared/spreadsheetImport.js';
import { ownedStoragePath } from './_shared/ownedStorage.js';

const BUCKET = 'docs';

export const handler: Handler = async (event) => {
  try {
    const sb = admin();

    // Internal-only: requires a csv.parse job token issued by smart-import-finalize for an
    // authenticated, ownership-verified document. Identity and document come from the token only.
    const authz = await authorizeJobRequest(event, sb as unknown as OwnershipClient, {
      audience: 'smart-import-parse-csv',
      scope: 'csv.parse',
    });
    if (!authz.ok) {
      return { statusCode: authz.status, body: JSON.stringify({ error: authz.status === 500 ? 'Processing unavailable' : 'Unauthorized' }) };
    }

    const body = JSON.parse(event.body || '{}');
    if ((body.docId && String(body.docId) !== authz.proof.documentId) || !claimedUserIdMatches(body.userId, authz.proof.userId)) {
      return { statusCode: 403, body: JSON.stringify({ error: 'Forbidden' }) };
    }
    const userId = authz.proof.userId;
    const docId = authz.proof.documentId;
    // Joint review 9.9 (owner: complete the signed CSV route through Byte chat): the SAME reader as the Upload page.
    // The STORED original is read through the owned path (any csvText / key in the body is ignored), section 9
    // rules apply, the reader signs what it read, records the run (CAS) and seals; nothing is approved or committed.
    const { data: ownedDoc } = await sb.from('user_documents').select('storage_path, original_name').eq('id', docId).eq('user_id', userId).maybeSingle();
    // F1 Stage 1: only a path inside the verified owner's folder is read (storage_path is customer-editable).
    const key = ownedStoragePath(ownedDoc?.storage_path, userId, { site: 'smart-import-parse-csv', docId }) || '';
    const { data: file, error: downloadErr } = key
      ? await sb.storage.from(BUCKET).download(key)
      : { data: null, error: { message: 'no_storage_path' } };
    if (downloadErr || !file) {
      console.error('[CSV Parser] Failed to download file');
      await markDocStatus(docId, 'rejected', 'Failed to load statement file');
      return { statusCode: 404, body: JSON.stringify({ error: 'Redacted statement file not found' }) };
    }
    const f = file as { arrayBuffer?: () => Promise<ArrayBuffer>; text?: () => Promise<string> };
    const buffer = typeof f.arrayBuffer === 'function' ? Buffer.from(await f.arrayBuffer()) : Buffer.from(await (f.text?.() ?? Promise.resolve('')));
    if (buffer.length === 0) {
      await markDocStatus(docId, 'rejected', 'No CSV text available');
      return { statusCode: 200, body: JSON.stringify({ rejected: true, reason: 'empty_file' }) };
    }
    const filename = String(ownedDoc?.original_name || 'statement.csv');
    const r = await importSpreadsheetDocument({ supabase: sb, userId, documentId: docId, filename, buffer, via: 'csv-parse' });
    if (!r.ok) {
      if (r.status === 400) await markDocStatus(docId, 'rejected', 'No transactions found in file');
      return { statusCode: r.status, body: JSON.stringify({ ok: false, error: r.error }) };
    }
    await markDocStatus(docId, 'ready', null);
    return {
      statusCode: 200,
      body: JSON.stringify({ ok: true, importId: r.importId, reused: r.reused, parsed: r.transactionCount, holds: r.holds }),
    };

  } catch (e: any) {
    console.error('[Smart Import Parse CSV Error]', e?.name || 'Error');
    return {
      statusCode: 500,
      body: JSON.stringify({ error: 'parse_failed' })
    };
  }
};

