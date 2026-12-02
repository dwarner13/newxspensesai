/**
 * Byte OCR Parse Netlify Function
 * 
 * Parses OCR text from imports and returns normalized transactions
 * Supports both direct OCR text input and importId-based lookup
 */

import type { Handler } from '@netlify/functions';
import { localDebugEnabled } from './_shared/isDev.js';
import { admin } from './_shared/supabase.js';
import { normalizeOcrResult } from './_shared/ocr_normalize.js';
import OpenAI from 'openai';
import { safeTextMetrics } from './_shared/textHash.js';
import { cleanupOcrText } from './lib/ocr/cleanupOcrText.js';
import { authenticateUser, claimedUserIdMatches } from './_shared/internalJobAuth.js';

/** Owner decision D2 (2026-12-01): retired. Typed boolean (not a literal) so the retained code still type-checks. */
const ENDPOINT_RETIRED: boolean = true;

export const handler: Handler = async (event, context) => {
  console.log("[FUNC=byte-ocr-parse] handler start");
  // CORS headers
  const headers = {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
  };

  // RETIRED (owner decision D2, 2026-12-01; design §10d): no callers in src/, netlify/ or scripts/, and it sent
  // import OCR text to OpenAI. Statements are parsed only by the smart-import pipeline (normalize-transactions).
  if (ENDPOINT_RETIRED) {
    return { statusCode: 410, headers, body: JSON.stringify({ ok: false, error: 'This endpoint is retired. Use the smart-import pipeline.' }) };
  }

  // Handle OPTIONS request
  if (event.httpMethod === 'OPTIONS') {
    return {
      statusCode: 200,
      headers,
      body: '',
    };
  }

  // Only allow POST
  if (event.httpMethod !== 'POST') {
    return {
      statusCode: 405,
      headers,
      body: JSON.stringify({
        ok: false,
        error: 'Method not allowed. Use POST.',
      }),
    };
  }

  // P0-C2b: identity comes only from the verified Supabase JWT, checked before any database read
  // or paid AI call. There is no 'default-user' fallback and no adopting an import's owner.
  const authn = await authenticateUser(event);
  if (!authn.ok) {
    return { statusCode: 401, headers, body: JSON.stringify({ ok: false, error: 'Unauthorized' }) };
  }
  const verifiedUserId = authn.principal.userId;

  try {
    // Parse request body
    const body = JSON.parse(event.body || '{}');
    if (!claimedUserIdMatches(body?.userId, verifiedUserId)) {
      console.warn('[byte-ocr-parse] stage=auth_denied', { code: 'identity_mismatch' });
      return { statusCode: 403, headers, body: JSON.stringify({ ok: false, error: 'Forbidden' }) };
    }
    const {
      importId,
      text,
      ocrText,
      filename
    } = body;
    const includeCleanedTextDebug =
      // Security hardening: local `netlify dev` + explicit env flag only; never a request field.
      localDebugEnabled('OCR_DEBUG_INCLUDE_CLEANED_TEXT');

    let ocrTextToParse: string | null = null;
    const effectiveUserId = verifiedUserId;
    const effectiveImportId = importId;
    let effectiveFilename = filename;

    // Option 1: Direct OCR text input
    if (text || ocrText) {
      ocrTextToParse = text || ocrText;
    }
    // Option 2: Load from importId
    else if (importId) {
      const supabase = admin();

      // Fetch import record to get OCR text
      // Try common field names for OCR text
      // Scoped to the verified user: another user's or an ownerless import is simply not found,
      // so no OCR text is read and no paid AI parsing runs.
      const { data: importRecord, error: fetchError } = await supabase
        .from('imports')
        .select('ocr_text, extracted_text, text_content, user_id, document_id')
        .eq('id', importId)
        .eq('user_id', verifiedUserId)
        .single();

      if (fetchError || !importRecord) {
        console.warn('[byte-ocr-parse] import not found or not owned');
        return {
          statusCode: 404,
          headers,
          body: JSON.stringify({
            ok: false,
            error: 'Import not found',
          }),
        };
      }

      // Get OCR text from the import record (try different field names)
      ocrTextToParse = importRecord.ocr_text || 
                      importRecord.extracted_text || 
                      importRecord.text_content ||
                      '';

      // Try to resolve original filename from user_documents (scoped to the verified user)
      if (importRecord.document_id) {
        const { data: docRecord } = await supabase
          .from('user_documents')
          .select('original_name')
          .eq('id', importRecord.document_id)
          .eq('user_id', verifiedUserId)
          .maybeSingle();
        if (docRecord?.original_name) {
          effectiveFilename = docRecord.original_name;
        }
      }
    } else {
      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({
          ok: false,
          error: 'Either importId, text, or ocrText is required',
        }),
      };
    }

    const cleanedText = cleanupOcrText(ocrTextToParse || '');
    if (!cleanedText) {
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          ok: true,
          source: 'byte-ocr-parse',
          importId: effectiveImportId,
          userId: effectiveUserId,
          summary: {
            totalTransactions: 0,
          },
          transactions: [],
          preview: [],
          previewCount: 0,
          message: 'No OCR text found',
        }),
      };
    }

    // Initialize OpenAI client for AI fallback parser (if API key is available)
    const openaiClient = process.env.OPENAI_API_KEY
      ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY })
      : null;

    // Normalize OCR text to transactions using shared parser
    // If primary parser returns 0 transactions, AI fallback will be used automatically
    const transactions = await normalizeOcrResult(cleanedText, effectiveUserId, openaiClient, {
      filename: effectiveFilename || '',
    });

    // Convert transactions to preview format expected by frontend
    const previewRows = transactions.map(tx => ({
      posted_at: tx.date || new Date().toISOString().split('T')[0],
      merchant: tx.merchant || 'Unknown',
      category: null, // Will be categorized later
      category_confidence: null,
      amount: tx.amount || 0,
    }));

    // Build response object
    const textMetrics = safeTextMetrics(cleanedText);
    const response = {
      ok: true,
      source: 'byte-ocr-parse',
      importId: effectiveImportId,
      userId: effectiveUserId,
      summary: {
        totalTransactions: transactions.length,
      },
      transactions: transactions,
      preview: previewRows,
      previewCount: previewRows.length,
      rawText: null, // Compatibility key: intentionally no OCR text leakage
      ['rawText' + 'Preview']: null, // Compatibility key: intentionally no OCR text leakage
      text_hash: textMetrics.hash || null,
      text_length: textMetrics.length || 0,
      metadata: {
        parser: transactions.length > 0 ? (transactions[0]?.source_type === 'ocr_ai_fallback' ? 'ai_fallback' : 'normalizeOcrResult') : 'none',
        // Owner 2026-11-28: the institution or format is never assumed (this used to say BMO for any parse).
        detectedFormat: 'unknown',
        timestamp: new Date().toISOString(),
        usedAiFallback: transactions.length > 0 && transactions.some(tx => (tx as any).source_type === 'ocr_ai_fallback'),
      },
      ...(includeCleanedTextDebug ? { cleanedText } : {}),
    };

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify(response),
    };

  } catch (error: any) {
    console.error('[byte-ocr-parse] Error:', error?.name || 'Error');
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({
        ok: false,
        error: 'Internal server error',
      }),
    };
  }
};
