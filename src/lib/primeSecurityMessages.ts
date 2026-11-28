/**
 * Prime Security Messages Helper
 * 
 * Emits system security messages into Prime chat feed.
 * Messages are shown once per event and persisted to prevent spam.
 */

import { getSupabase } from './supabase';
import { updateProfileMetadata } from './profileMetadataHelpers';

export type SecurityMessageEvent =
  | 'upload_processing_started'
  | 'upload_failed_or_canceled'
  | 'upload_discard_success'
  | 'upload_discard_failed';

interface SecurityMessage {
  event: SecurityMessageEvent;
  message: string;
  uploadId?: string;
}

export interface SecurityMessageOptions {
  /** delete-upload reported original_file: 'removal_failed' (Attachments HQ 20f813ca). */
  originalFileKept?: boolean;
}

// Facts only (owner "PRIVACY DISCLOSURE APPROVAL" 2026-11-27): the full statement file goes to the
// AI services that read it; delete-upload keeps extracted data (extracted_data_retained); nothing
// is claimed as not imported or cleared without checking.
const MESSAGE_TEMPLATES: Record<SecurityMessageEvent, (uploadId?: string, opts?: SecurityMessageOptions) => string> = {
  upload_processing_started: () =>
    'Byte is reading this statement now. The full file is sent to the AI services that read it; the Upload page explains how your statement is handled.',

  upload_failed_or_canceled: () =>
    'That upload didn\'t complete. Check your statement history to see what was imported.',

  upload_discard_success: (_uploadId, opts) =>
    opts?.originalFileKept
      ? 'This upload was removed from your account, but its original file couldn\'t be removed.'
      : 'Done - I removed that upload from your account. Its extracted text is still stored for now.',

  upload_discard_failed: () =>
    'I couldn\'t remove that upload. Please try again or contact support.',
};

/**
 * Emit a security message to Prime chat
 * 
 * @param userId - User ID
 * @param event - Security message event type
 * @param uploadId - Optional upload ID for context
 * @returns Promise<boolean> - true if message was emitted, false otherwise
 */
export async function emitSecurityMessage(
  userId: string,
  event: SecurityMessageEvent,
  uploadId?: string,
  opts?: SecurityMessageOptions
): Promise<boolean> {
  try {
    const message = MESSAGE_TEMPLATES[event](uploadId, opts);

    // Dispatch custom event that UnifiedAssistantChat can listen to
    // This allows Prime chat to show the message without direct coupling
    window.dispatchEvent(new CustomEvent('prime:security-message', {
      detail: {
        event,
        message,
        uploadId,
        timestamp: new Date().toISOString(),
      },
    }));

    // Mark guardrails as acknowledged (once per user)
    await updateProfileMetadata(userId, {
      guardrails_acknowledged: true,
      guardrails_acknowledged_at: new Date().toISOString(),
    });

    // Log guardrail event
    const supabase = getSupabase();
    if (supabase) {
      // Supabase builders return { error } and have no .catch(); calling .catch() threw a TypeError
      // here, so emitSecurityMessage returned false AFTER the message had been emitted.
      // Logging is best-effort and never changes the result.
      const { error: logError } = await supabase.from('guardrail_events').insert({
        user_id: userId,
        event_type: event,
        severity: 'info',
        upload_id: uploadId || null,
        metadata: {
          message,
        },
        created_at: new Date().toISOString(),
      });
      if (logError) console.warn('[emitSecurityMessage] Failed to log event:', logError);
    }

    return true;
  } catch (error: any) {
    console.error('[emitSecurityMessage] Error:', error);
    return false;
  }
}

/**
 * Check if security message should be shown (prevents spam)
 * 
 * @param userId - User ID
 * @param event - Security message event type
 * @returns Promise<boolean> - true if message should be shown
 */
export async function shouldShowSecurityMessage(
  userId: string,
  event: SecurityMessageEvent
): Promise<boolean> {
  // For now, always show (can be enhanced to track per-event)
  // Future: Check guardrail_events table for recent events
  return true;
}










