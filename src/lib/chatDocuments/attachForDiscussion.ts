/**
 * Attachments Phase C2 — the Prime paperclip's "attach for discussion" decision.
 *
 * - Chat documents enabled on the server → upload as a chat document (never imported).
 * - Server reports chat documents disabled (runtime gate off) or did not record a chat document
 *   (older deploy, before any bytes are uploaded) → 'unavailable'. The paperclip NEVER falls back
 *   to a statement import. Owner decision 2026-11-27 ("Honest message"): until Gate A, the caller
 *   shows PAPERCLIP_UNAVAILABLE_MESSAGE. The old 'fallback_import' silently imported attached files
 *   as statements.
 * - Any other failure → a plain-language label agreed with UI/UX Studio (never raw codes).
 */
import { uploadChatDocument, type ChatDocumentFailure, type ChatDocumentStage, type UploadableFile, type UploadChatDocumentResult } from './uploadChatDocument';

/** UI/UX Studio's final chip text (2026-11-23). null = no chip (user cancelled). */
export const CHAT_DOCUMENT_FAILURE_LABELS: Record<ChatDocumentFailure, string | null> = {
  too_large: 'File is too large',
  too_many_pages: 'Too many pages',
  unsupported: 'File type not supported',
  unreadable: "Couldn't read this file",
  timeout: 'Still reading — check back shortly',
  disabled: 'Attachments are turned off',
  unauthorized: 'Please sign in again',
  upload_failed: "Upload didn't finish — try again",
  failed: "Upload didn't finish — try again",
  server_mismatch: "Upload didn't finish — try again",
  rate_limited: 'Upload limit reached — try again later',
  aborted: null,
};

/** Failures where retrying with the same in-memory File can help. */
export const RETRYABLE_CHAT_DOCUMENT_FAILURES: readonly ChatDocumentFailure[] = ['upload_failed', 'failed', 'server_mismatch'];

/** Owner-chosen text (via Prime HQ, 2026-11-27); UI/UX Studio owns the final wording. */
export const PAPERCLIP_UNAVAILABLE_MESSAGE = "Attaching files to chat isn't available yet. To import a statement, use Upload.";

export type AttachForDiscussionResult =
  | { kind: 'attached'; documentId: string; pages: number | null }
  | { kind: 'unavailable' }
  | { kind: 'failed'; reason: ChatDocumentFailure; label: string | null; documentId: string | null };

export async function attachForDiscussion(args: {
  file: UploadableFile;
  authToken: string | undefined;
  onStage?: (stage: ChatDocumentStage) => void;
  signal?: AbortSignal;
  uploader?: (input: Parameters<typeof uploadChatDocument>[0]) => Promise<UploadChatDocumentResult>;
}): Promise<AttachForDiscussionResult> {
  const upload = args.uploader ?? uploadChatDocument;
  const r = await upload({ file: args.file, authToken: args.authToken || '', onStage: args.onStage, signal: args.signal });
  if (r.ok) return { kind: 'attached', documentId: r.documentId, pages: r.pages };
  if (r.reason === 'disabled' || r.reason === 'server_mismatch') return { kind: 'unavailable' };
  return { kind: 'failed', reason: r.reason, label: CHAT_DOCUMENT_FAILURE_LABELS[r.reason], documentId: r.documentId };
}
