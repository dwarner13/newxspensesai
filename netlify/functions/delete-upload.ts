/**
 * Delete Upload Endpoint
 * 
 * Removes an upload (used by "Remove this upload and try again"):
 * - Deletes related DB rows (imports, transactions_staging, transactions)
 * - Tries to delete the original file (and OCR sidecars) from Supabase Storage; a failed removal is
 *   REPORTED (original_file: 'removal_failed') and tracked in metadata.pending_storage_removal
 * - Marks user_documents 'discarded' and clears storage_path, ocr_text and the hashes
 * - Does NOT clear raw_text, normalized_json or extracted_data (extracted_data_retained: true),
 *   so this is not "deleting the statement"
 * - Logs guardrail event
 * 
 * Auth: Requires Supabase JWT in Authorization header
 * Security: Ensures upload belongs to requesting user
 */

import { Handler } from '@netlify/functions';
import { admin } from './_shared/upload.js';
import { ownedStoragePath } from './_shared/ownedStorage.js';

const BUCKET = 'docs';

export const handler: Handler = async (event) => {
  const headers = {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
  };

  // Handle CORS preflight
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers, body: '' };
  }

  if (event.httpMethod !== 'POST') {
    return {
      statusCode: 405,
      headers,
      body: JSON.stringify({ error: 'Method Not Allowed' }),
    };
  }

  try {
    // Extract auth token
    const authHeader = event.headers.authorization || event.headers.Authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return {
        statusCode: 401,
        headers,
        body: JSON.stringify({ error: 'Unauthorized: Missing or invalid Authorization header' }),
      };
    }

    const token = authHeader.replace('Bearer ', '');
    const sb = admin();

    // Verify token and get user
    const { data: { user }, error: authError } = await sb.auth.getUser(token);
    if (authError || !user) {
      return {
        statusCode: 401,
        headers,
        body: JSON.stringify({ error: 'Unauthorized: Invalid token' }),
      };
    }

    const userId = user.id;

    // Parse request body
    const { uploadId } = JSON.parse(event.body || '{}');
    if (!uploadId) {
      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({ error: 'Missing uploadId' }),
      };
    }

    // Fetch upload record and verify ownership
    const { data: upload, error: fetchError } = await sb
      .from('user_documents')
      .select('*')
      .eq('id', uploadId)
      .eq('user_id', userId)
      .maybeSingle();

    if (fetchError) {
      console.error('[delete-upload] Error fetching upload:', fetchError);
      return {
        statusCode: 500,
        headers,
        body: JSON.stringify({ error: 'Database error', details: fetchError.message }),
      };
    }

    if (!upload) {
      return {
        statusCode: 404,
        headers,
        body: JSON.stringify({ error: 'Upload not found or access denied' }),
      };
    }

    // F1 Stage 1: storage_path is customer-editable today. A path outside this customer's own folder
    // must never be removed (it could be another customer's original). Refuse BEFORE changing anything.
    if (upload.storage_path && !ownedStoragePath(upload.storage_path, userId, { site: 'delete-upload', docId: upload.id })) {
      return {
        statusCode: 403,
        headers,
        body: JSON.stringify({ error: 'storage_path_not_owned' }),
      };
    }

    // Track what we're deleting for the response
    const deletionSummary = {
      documentId: upload.id,
      storagePath: upload.storage_path,
      bucket: BUCKET,
      deletedRows: {
        imports: 0,
        transactionsStaging: 0,
        transactions: 0,
      },
    };

    // 1. Find related imports
    const { data: imports, error: importsError } = await sb
      .from('imports')
      .select('id')
      .eq('document_id', uploadId)
      .eq('user_id', userId);

    if (importsError) {
      console.error('[delete-upload] Error fetching imports:', importsError);
    }

    const importIds = (imports || []).map(imp => imp.id);
    deletionSummary.deletedRows.imports = importIds.length;

    // 2. Delete transactions_staging rows (by import_id)
    if (importIds.length > 0) {
      const { data: deletedStaging, error: stagingError } = await sb
        .from('transactions_staging')
        .delete()
        .in('import_id', importIds)
        .eq('user_id', userId)
        .select('id');

      if (stagingError) {
        console.error('[delete-upload] Error deleting transactions_staging:', stagingError);
      } else {
        deletionSummary.deletedRows.transactionsStaging = Array.isArray(deletedStaging) ? deletedStaging.length : 0;
      }
    }

    // 3. Delete transactions rows (by document_id and import_id)
    // Use .select('id') on each delete to return deleted rows, then dedup
    // via Set since some transactions match both document_id and import_id.
    const deletedTransactionIds = new Set<string>();

    if (uploadId) {
      const { data: deletedByDoc, error: txDocError } = await sb
        .from('transactions')
        .delete()
        .eq('document_id', uploadId)
        .eq('user_id', userId)
        .select('id');

      if (txDocError) {
        console.error('[delete-upload] Error deleting transactions by document_id:', txDocError);
      }
      for (const row of deletedByDoc || []) {
        if (row?.id) deletedTransactionIds.add(String(row.id));
      }
    }

    if (importIds.length > 0) {
      const { data: deletedByImport, error: txImportError } = await sb
        .from('transactions')
        .delete()
        .in('import_id', importIds)
        .eq('user_id', userId)
        .select('id');

      if (txImportError) {
        console.error('[delete-upload] Error deleting transactions by import_id:', txImportError);
      }
      for (const row of deletedByImport || []) {
        if (row?.id) deletedTransactionIds.add(String(row.id));
      }
    }

    deletionSummary.deletedRows.transactions = deletedTransactionIds.size;

    // 4. Delete imports rows
    if (importIds.length > 0) {
      const { error: deleteImportsError } = await sb
        .from('imports')
        .delete()
        .in('id', importIds)
        .eq('user_id', userId);

      if (deleteImportsError) {
        console.error('[delete-upload] Error deleting imports:', deleteImportsError);
        return {
          statusCode: 500,
          headers,
          body: JSON.stringify({ error: 'Failed to delete imports', details: deleteImportsError.message }),
        };
      }
    }

    // 5. Delete file from Storage
    let storageDeleted = false;
    // U-A (honest states): a failed removal is reported, never presented as a clean success, and the
    // leftover file stays TRACKED (metadata.pending_storage_removal) instead of being orphaned when
    // storage_path is cleared below. storage_path is still cleared, so no tool can read a removed upload.
    let storageRemovalFailed = false;
    // OCR sidecar files hold extracted text (temporary data). Owner: never report a removal as successful
    // when storage or temporary-data removal fails. Supabase reports failures in `error`, not by
    // throwing, so the old `.catch()` never saw one. A missing sidecar is not an error (remove → empty).
    let sidecarRemovalFailed = false;
    const leftoverPaths: string[] = [];
    const hadStoredFile = Boolean(upload.storage_path);
    if (upload.storage_path) {
      const sidecars = [`${upload.storage_path}.ocr.json`, `${upload.storage_path}.txt`];
      try {
        const { error: storageError } = await sb.storage
          .from(BUCKET)
          .remove([upload.storage_path]);

        if (storageError) {
          console.error('[delete-upload] Error deleting storage file:', storageError?.message || storageError);
          storageRemovalFailed = true;
          leftoverPaths.push(upload.storage_path);
        } else {
          storageDeleted = true;
        }
      } catch (storageErr: any) {
        console.error('[delete-upload] Storage deletion error:', storageErr?.message || storageErr);
        if (!storageDeleted) {
          storageRemovalFailed = true;
          leftoverPaths.push(upload.storage_path);
        }
      }
      try {
        const { error: sidecarError } = await sb.storage.from(BUCKET).remove(sidecars);
        if (sidecarError) {
          console.error('[delete-upload] Error deleting OCR sidecar files:', sidecarError?.message || sidecarError);
          sidecarRemovalFailed = true;
          leftoverPaths.push(...sidecars);
        }
      } catch (sidecarErr: unknown) {
        console.error('[delete-upload] OCR sidecar deletion error:', sidecarErr instanceof Error ? sidecarErr.message : String(sidecarErr));
        sidecarRemovalFailed = true;
        leftoverPaths.push(...sidecars);
      }
    }

    // 6. Mark user_documents status as 'discarded'
    const discardUpdate: Record<string, unknown> = {
      status: 'discarded',
      upload_hash: null,
      file_hash: null,
      content_hash: null,
      ocr_text: null,
      storage_path: null,
      updated_at: new Date().toISOString(),
    };
    if (leftoverPaths.length > 0) {
      const priorMetadata = upload.metadata && typeof upload.metadata === 'object' ? upload.metadata : {};
      // Tracked for the owner-approved retry job (retry-pending-storage-removal), never orphaned.
      discardUpdate.metadata = {
        ...priorMetadata,
        pending_storage_removal: { bucket: BUCKET, paths: leftoverPaths, failedAt: new Date().toISOString(), attempts: 0 },
      };
    }
    const { error: updateError } = await sb
      .from('user_documents')
      .update(discardUpdate)
      .eq('id', uploadId)
      .eq('user_id', userId);

    if (updateError) {
      console.error('[delete-upload] Error updating user_documents status:', updateError);
      return {
        statusCode: 500,
        headers,
        body: JSON.stringify({ error: 'Failed to update document status', details: updateError.message }),
      };
    }

    // 7. Log guardrail event
    try {
      await sb.from('guardrail_events').insert({
        user_id: userId,
        event_type: 'upload_discarded',
        severity: 'info',
        upload_id: uploadId,
        import_id: importIds.length > 0 ? importIds[0] : null,
        metadata: {
          storage_deleted: storageDeleted,
          bucket: BUCKET,
          storage_path: upload.storage_path,
          deleted_counts: deletionSummary.deletedRows,
        },
        created_at: new Date().toISOString(),
      });
    } catch (logError: any) {
      // Don't fail if logging fails
      console.error('[delete-upload] Error logging guardrail event:', logError);
    }

    // The upload's import, staged rows and transactions are removed; the original file's state is
    // reported as it is. Extracted text and data on the document row (raw_text, normalized_json,
    // extracted_data) are NOT cleared here, so callers must not describe this as deleting the statement.
    const originalFile = storageDeleted ? 'removed' : storageRemovalFailed ? 'removal_failed' : 'not_stored';
    const ocrFiles = !hadStoredFile ? 'not_stored' : sidecarRemovalFailed ? 'removal_failed' : 'removed';
    // No promise of later removal in the wording (matches UI/UX 0f4444d0).
    const message = storageRemovalFailed
      ? "This upload was removed from your account, but its original file couldn't be removed."
      : sidecarRemovalFailed
        ? "This upload was removed from your account, but some of its extracted text files couldn't be removed."
        : 'Upload removed.';
    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({
        success: true,
        message,
        deleted: deletionSummary,
        storage_deleted: storageDeleted,
        original_file: originalFile,
        ocr_files: ocrFiles,
        extracted_data_retained: true,
      }),
    };
  } catch (error: any) {
    console.error('[delete-upload] Unexpected error:', error);
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({
        error: 'Internal server error',
        message: error.message,
      }),
    };
  }
};










