// @wiring:byte-docs
// @area:tools/get_document_by_id
// @purpose:Fetches a document record's metadata and parse status (never its stored text).

import { z } from 'zod';
import { Result, Ok, Err } from '../../../types/result';
import { getSupabaseServerClient } from '../../../server/db';

export const id = 'get_document_by_id';

export const inputSchema = z.object({
  documentId: z.string().uuid('documentId must be a valid UUID'),
});

export const outputSchema = z.object({
  document: z.object({
    id: z.string(),
    original_name: z.string().nullable(),
    mime_type: z.string().nullable(),
    status: z.string(),
    created_at: z.string(),
    ocr_completed_at: z.string().nullable(),
    pii_types: z.array(z.string()).nullable(),
    // Owner provider decision (2026-12-01; design §10c NF1): the stored document text is NEVER returned to the chat
    // model (it reached OpenAI through the chat). Byte Batch 1 (owner GO 2026-12-03): not even its length (a character
    // count means nothing to a customer and was repeated in replies). Whether text exists is enough.
    has_ocr_text: z.boolean(),
  }),
});

export type Input = z.infer<typeof inputSchema>;
export type Output = z.infer<typeof outputSchema>;

/**
 * Get a specific document's metadata and read status by ID (never its stored text).
 *
 * Use this when Byte needs to tell the customer about one of their documents: name, type, status, when it was read.
 * Only returns documents owned by the user (RLS-safe).
 */
export async function execute(input: Input, ctx: { userId: string }): Promise<Result<Output>> {
  try {
    const { userId } = ctx;
    const supabase = getSupabaseServerClient();

    const { data: document, error } = await supabase
      .from('user_documents')
      // Byte Batch 1: the stored text is never read here; recorded length/hash columns only say whether text exists.
      .select('id, original_name, mime_type, status, created_at, ocr_completed_at, pii_types, ocr_text_length, ocr_text_hash')
      .eq('id', input.documentId)
      .eq('user_id', userId) // RLS-safe: filter by user_id
      .maybeSingle();

    if (error) {
      console.error('[get_document_by_id] Database error:', {
        error: error.message,
        code: error.code,
        userId,
        documentId: input.documentId,
      });
      throw error;
    }

    if (!document) {
      return Err(new Error(`Document ${input.documentId} not found or not accessible`));
    }

    const hasOcrText = (typeof document.ocr_text_length === 'number' && document.ocr_text_length > 0)
      || (typeof document.ocr_text_hash === 'string' && document.ocr_text_hash.length > 0);

    // Dev mode: Log tool execution (no text, no length)
    if (process.env.NETLIFY_DEV === 'true') {
      console.log('[get_document_by_id] Tool executed:', {
        userId,
        documentId: input.documentId,
        status: document.status,
        has_ocr_text: hasOcrText,
      });
    }

    return Ok({
      document: {
        id: document.id,
        original_name: document.original_name,
        mime_type: document.mime_type,
        status: document.status,
        created_at: document.created_at,
        ocr_completed_at: document.ocr_completed_at,
        pii_types: document.pii_types || [],
        has_ocr_text: hasOcrText,
      },
    });
  } catch (error) {
    console.error('[get_document_by_id] Error:', error);
    return Err(error as Error);
  }
}
