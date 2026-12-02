import { Handler } from '@netlify/functions';
import { createHash } from 'crypto';
import { admin, markDocStatus } from './_shared/upload.js';
// Phase 2.2: Use unified guardrails API (single source of truth)
import { runStatementIngestionGuardrails } from './_shared/guardrails-unified.js';
import {
  authenticateUser,
  claimedUserIdMatches,
  issueJobToken,
  jobTokenHeaders,
  verifyOwnership,
  type OwnershipClient,
  type OwnershipProof,
} from './_shared/internalJobAuth.js';
import { buildInternalFunctionUrl } from './_shared/internalBaseUrl.js';
import { checkChatDocumentFile, chatDocumentModeEnabled, isChatDocumentRow } from './_shared/documentPurpose.js';
import { ownedStoragePath } from './_shared/ownedStorage.js';

const BUCKET = 'docs';

const json = (statusCode: number, body: unknown) => ({ statusCode, body: JSON.stringify(body) });

/** Retryable "try again shortly" response used when a job cannot be authorised/dispatched. */
const processingUnavailable = () =>
  json(503, { ok: false, retryable: true, error: 'processing_unavailable', message: 'Processing is temporarily unavailable. Please retry.' });

/** Issue a job token and resolve this deploy's URL for `fn`, or null (fail closed). */
function prepareJob(
  proof: OwnershipProof,
  scope: 'ocr.run' | 'csv.parse',
  fn: 'smart-import-ocr-background' | 'smart-import-parse-csv',
  retry: boolean
): { url: string; token: string } | null {
  try {
    const token = issueJobToken(proof, { scope, src: 'smart-import-finalize', retry });
    return { url: buildInternalFunctionUrl(fn), token };
  } catch {
    console.warn('[smart-import-finalize] job dispatch unavailable', { code: 'not_configured', scope });
    return null;
  }
}

function isImageOrPdf(mime: string) {
  return /^image\//.test(mime) || mime === 'application/pdf';
}
function isStatement(name: string) {
  const ext = (name.split('.').pop() || '').toLowerCase();
  return ['csv', 'ofx', 'qif'].includes(ext);
}

export const handler: Handler = async (event, context) => {
  // Byte Speed Mode v2: Non-blocking background processing
  // Set callbackWaitsForEmptyEventLoop to false for async processing
  if (context && typeof context.callbackWaitsForEmptyEventLoop === 'boolean') {
    context.callbackWaitsForEmptyEventLoop = false;
  }
  
    try {
    if (event.httpMethod !== 'POST') return { statusCode: 405, body: 'Method Not Allowed' };

    // Identity comes only from the verified Supabase JWT; a body userId is never proof of identity.
    const authn = await authenticateUser(event);
    if (!authn.ok) return json(401, { ok: false, error: 'Unauthorized' });
    const userId = authn.principal.userId;

    const body = JSON.parse(event.body || '{}');
    const { docId, expectedSize, retry } = body;
    if (!claimedUserIdMatches(body.userId, userId)) return json(403, { ok: false, error: 'Forbidden' });
    const traceIdHeader = event.headers?.['x-trace-id'] || event.headers?.['X-Trace-Id'] || null;
    if (!docId) return { statusCode: 400, body: 'Missing docId' };

    const sb = admin();

    // Ownership gate before any storage access, status change or job dispatch.
    const owned = await verifyOwnership(sb as unknown as OwnershipClient, authn.principal, { documentId: String(docId) });
    if (!owned.ok) {
      return owned.status === 500 ? processingUnavailable() : json(403, { ok: false, error: 'Forbidden' });
    }

    const { data: doc, error } = await sb.from('user_documents').select('*').eq('id', docId).eq('user_id', userId).single();
    if (error || !doc) return { statusCode: 404, body: 'doc not found' };
    // F1 Stage 1: the stored path must sit inside the verified owner's folder before ANY storage call
    // (storage_path is customer-editable today). Fail closed: no list, download or remove.
    const storagePath = ownedStoragePath(doc.storage_path, userId, { site: 'smart-import-finalize', docId: String(docId) });
    if (!storagePath) return json(403, { ok: false, error: 'storage_path_not_owned' });
    // retry comes from this user-authenticated request (an explicit user action), never from a job.
    const explicitRetry = retry === true;

    // ⚡ UPLOAD COMPLETENESS CONTRACT: Verify file exists and size matches before processing
    
    // Step 1: Verify file exists in bucket (HEAD request)
    const { data: fileInfo, error: headError } = await sb.storage
      .from(BUCKET)
      .list(storagePath.split('/').slice(0, -1).join('/'), {
        limit: 1000,
        search: storagePath.split('/').pop(),
      });
    
    if (headError || !fileInfo || fileInfo.length === 0) {
      console.warn(`[smart-import-finalize] File not found in bucket: ${storagePath}`);
      return { 
        statusCode: 200, 
        body: JSON.stringify({ 
          pending: true, 
          status: 'PENDING_UPLOAD',
          message: 'File upload not yet complete. Please wait and retry.' 
        }) 
      };
    }
    
    const storedFile = fileInfo.find(f => f.name === storagePath.split('/').pop());
    if (!storedFile) {
      console.warn(`[smart-import-finalize] File not found in bucket listing: ${storagePath}`);
      return { 
        statusCode: 200, 
        body: JSON.stringify({ 
          pending: true, 
          status: 'PENDING_UPLOAD',
          message: 'File upload not yet complete. Please wait and retry.' 
        }) 
      };
    }
    
    // Step 2: Verify file size matches expected (if provided)
    if (expectedSize !== undefined && storedFile.metadata?.size) {
      const storedSize = parseInt(storedFile.metadata.size, 10);
      const sizeDiff = Math.abs(storedSize - expectedSize);
      const tolerance = 1024; // 1KB tolerance for metadata differences
      
      if (sizeDiff > tolerance) {
        console.warn(`[smart-import-finalize] File size mismatch: expected ${expectedSize}, got ${storedSize}`);
        return { 
          statusCode: 200, 
          body: JSON.stringify({ 
            pending: true, 
            status: 'PENDING_UPLOAD',
            message: 'File upload incomplete (size mismatch). Please wait and retry.' 
          }) 
        };
      }
    }

    // Step 3: Download file for processing (only after completeness verified)
    const { data: file, error: dErr } = await sb.storage.from(BUCKET).download(storagePath);
    if (dErr || !file) {
      console.warn(`[smart-import-finalize] Failed to download file after verification: ${storagePath}`);
      return { 
        statusCode: 200, 
        body: JSON.stringify({ 
          pending: true, 
          status: 'PENDING_UPLOAD',
          message: 'File upload not yet complete. Please wait and retry.' 
        })
      };
    }

    // Least privilege (Gate A / F1): the duplicate-upload fingerprint is computed HERE from the stored
    // bytes and saved server-side, so the browser no longer needs to UPDATE user_documents (its old
    // storeFileHash write). Same value the upload screen computes: SHA-256 hex of the file bytes.
    // It is set only when not already present; failure is non-fatal (it only affects duplicate checks).
    if (!doc.file_hash && typeof (file as Blob).arrayBuffer === 'function') {
      try {
        const fileHash = createHash('sha256').update(Buffer.from(await (file as Blob).arrayBuffer())).digest('hex');
        await sb.from('user_documents').update({ file_hash: fileHash }).eq('id', docId).eq('user_id', userId).is('file_hash', null);
      } catch (hashErr: unknown) {
        console.warn('[smart-import-finalize] file fingerprint not stored (non-fatal)', { docId, error: hashErr instanceof Error ? hashErr.message : String(hashErr) });
      }
    }

    // Attachments B1: a chat document is validated by its stored bytes (type by magic bytes,
    // declared-type match, 15 MB, 50 pages) and may only go to OCR - never to a statement parser.
    if (isChatDocumentRow(doc)) {
      if (!chatDocumentModeEnabled()) return json(403, { ok: false, error: 'chat_documents_disabled' });
      const check = await checkChatDocumentFile(Buffer.from(await file.arrayBuffer()), doc.mime_type);
      if (!check.ok) {
        console.warn('[smart-import-finalize] chat document rejected', { code: check.code });
        await markDocStatus(docId, 'rejected', `chat_document_${check.code.toLowerCase()}`);
        try {
          await sb.storage.from(BUCKET).remove([storagePath]);
        } catch {
          // best effort; the row is already rejected and the object stays private
        }
        return json(check.status, { ok: false, error: check.code });
      }
    }

    // Route 1: Images/PDFs -> OCR (guardrails run in OCR function)
    if (isImageOrPdf(doc.mime_type)) {
      const docStatus = String(doc?.status || '').toLowerCase();
      const docOcrStatus = String(doc?.ocr_status || '').toLowerCase();
      const alreadyFinalized =
        Boolean(doc?.ocr_completed_at) ||
        docStatus === 'ready' ||
        docStatus === 'needs_review' ||
        docStatus === 'rejected' ||
        docOcrStatus === 'ready' ||
        docOcrStatus === 'ready_cached' ||
        docOcrStatus === 'failed' ||
        docOcrStatus === 'timed_out';
      if (alreadyFinalized && !explicitRetry) {
        return {
          statusCode: 200,
          body: JSON.stringify({
            started: false,
            queued: false,
            skipped: true,
            reason: 'ocr_already_finalized',
            via: 'ocr',
            status: doc?.status || null,
            ocrStatus: doc?.ocr_status || null,
          }),
        };
      }
      // Authorise the background OCR job BEFORE changing state, so a dispatch failure leaves the
      // document untouched and the caller gets a clear retryable error.
      const job = prepareJob(owned.proof, 'ocr.run', 'smart-import-ocr-background', explicitRetry);
      if (!job) return processingUnavailable();
      if (isChatDocumentRow(doc)) {
        // Attachments E8: exactly one OCR job per chat document. Atomic compare-and-set
        // uploading → ocr_processing; a retried or replayed finalize finds nothing to claim.
        const { data: claimed } = await sb
          .from('user_documents')
          .update({ status: 'ocr_processing', updated_at: new Date().toISOString() })
          .eq('id', docId)
          .eq('user_id', userId)
          .eq('status', 'uploading')
          .select('id');
        if (!Array.isArray(claimed) || claimed.length === 0) {
          return json(200, { started: false, queued: false, skipped: true, reason: 'already_processing', via: 'ocr' });
        }
      } else {
        // Mark processing immediately to avoid stale "ready" reuse while OCR is being retriggered.
        await markDocStatus(docId, 'ocr_processing', 'ocr_retriggered');
      }
      // Trigger OCR processing after successful upload. Identity, document and retry travel only
      // in the signed job token; the body carries no userId or retry flags.
      fetch(job.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...jobTokenHeaders(job.token),
          ...(traceIdHeader ? { 'x-trace-id': String(traceIdHeader) } : {}),
        },
        body: JSON.stringify({
          docId: docId,
          importRunId: explicitRetry ? `retry-${docId}-${Date.now()}` : `finalize-${docId}-${Date.now()}`,
          traceId: traceIdHeader ? String(traceIdHeader) : `finalize-trace-${Date.now()}`,
          source: 'smart-import-finalize',
          caller: 'smart-import-finalize',
        })
      }).catch(err => {
        console.error('[smart-import-finalize] Failed to trigger OCR:', err);
        // Don't fail the upload if OCR trigger fails - it can be retried
      });
      // Return immediately - Byte can chat while OCR processes
      return { statusCode: 200, body: JSON.stringify({ started: true, queued: true, via: 'ocr' }) };
    }

    // A chat document never reaches the statement parser or the unstructured route.
    if (isChatDocumentRow(doc)) return json(415, { ok: false, error: 'UNSUPPORTED_FILE_TYPE' });

    // Route 2: CSV/OFX/QIF -> Parser with guardrails
    if (isStatement(doc.original_name)) {
      const rawText = await file.text();

      // ✅ Phase 2.2: Use unified guardrails API (includes config loading)
      // Owner D1 (2026-12-01): statement import flow (chat documents returned above) → PII masking only, no
      // OpenAI moderation (design §10c).
      const result = await runStatementIngestionGuardrails(rawText, userId);
      
      if (!result.ok) {
        await markDocStatus(docId, 'rejected', `Blocked: ${result.reasons?.join(', ')}`);
        return { statusCode: 200, body: JSON.stringify({ rejected: true, reasons: result.reasons }) };
      }

      // Byte Speed Mode v2: Return immediately, process in background
      const job = prepareJob(owned.proof, 'csv.parse', 'smart-import-parse-csv', false);
      if (!job) return processingUnavailable();

      // Fire and forget - don't wait for parsing to complete
      fetch(job.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...jobTokenHeaders(job.token) },
        body: JSON.stringify({ docId, csvText: result.text }),
      }).catch((error) => {
        console.error('[smart-import-finalize] Background Parse CSV call error:', error);
      });
      
      // Return immediately - Byte can chat while parsing processes
      return { statusCode: 200, body: JSON.stringify({ started: true, queued: true, via: 'statement-parse', pii_redacted: result.signals?.pii }) };
    }

    // Route 3: Accept all other file types without rejection.
    // These are stored and can be reviewed, even if not yet parser-supported.
    await markDocStatus(docId, 'needs_review', 'accepted_unstructured_file');
    return {
      statusCode: 200,
      body: JSON.stringify({
        started: true,
        queued: false,
        via: 'unsupported',
        accepted: true,
        reason: 'accepted_unstructured_file',
      }),
    };
  } catch (e: any) {
    console.error('[smart-import-finalize] unhandled error', e?.name || 'Error');
    return json(500, { ok: false, error: 'finalize_failed' });
  }
};
