import { Handler } from "@netlify/functions";
import { createClient } from "@supabase/supabase-js";
import { authenticateUser, claimedUserIdMatches, verifyOwnership, type OwnershipClient } from "./_shared/internalJobAuth.js";
import { isChatDocumentRow } from "./_shared/documentPurpose.js";
import { ownedStoragePath } from "./_shared/ownedStorage.js";
import { importSpreadsheetDocument } from "./_shared/spreadsheetImport.js";

const BUCKET = "docs";

// ─── Clients ─────────────────────────────────────────────────────────────────

const supabase = createClient(
  process.env.SUPABASE_URL || "",
  process.env.SUPABASE_SERVICE_ROLE_KEY || ""
);


// ─── Main Handler ────────────────────────────────────────────────────────────

/**
 * POST { document_id }: the spreadsheet (CSV / Excel) already uploaded to storage (smart-import-init).
 * Joint review 9.9 (binding):
 *   - C1: the server reads the STORED original through the owned-path check and signs what IT read; request-body
 *     bytes (file_base64) are refused, never parsed or sealed;
 *   - C4: every sheet is counted; rules S1-S8 (spreadsheetRules) decide; a spreadsheet is never verified;
 *   - the parser is the reader: it signs the document (text channel 'spreadsheet_file'), records the
 *     authoritative run (compare-and-set) and seals the evidence it computed;
 *   - nothing is approved or committed here: the customer approves (customer_attested) and commit-import commits.
 */
export const handler: Handler = async (event) => {
  const headers = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, x-user-id",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
  };
  const reply = (statusCode: number, body: Record<string, unknown>) => ({ statusCode, headers, body: JSON.stringify(body) });

  if (event.httpMethod === "OPTIONS") return { statusCode: 204, headers, body: "" };
  if (event.httpMethod !== "POST") return reply(405, { error: "Method not allowed" });

  // P0-C2a: identity comes only from the verified Supabase JWT, checked before any read or paid AI call.
  const authn = await authenticateUser(event);
  if (!authn.ok) return reply(401, { error: "Unauthorized" });
  const userId = authn.principal.userId;

  try {
    const body = JSON.parse(event.body || "{}");
    const claimedHeaderUserId = event.headers["x-user-id"] || event.headers["X-User-Id"];
    if (!claimedUserIdMatches(claimedHeaderUserId, userId) || !claimedUserIdMatches(body?.userId, userId)) {
      console.warn("[process-spreadsheet] stage=auth_denied", { code: "identity_mismatch" });
      return reply(403, { error: "Forbidden" });
    }
    if (body?.file_base64) return reply(400, { error: "stored_original_required", message: "Upload the file first; the server reads the stored original." });
    const documentId = String(body?.document_id || "");
    if (!documentId) return reply(400, { error: "missing_document_id" });

    const owned = await verifyOwnership(supabase as unknown as OwnershipClient, authn.principal, { documentId });
    if (!owned.ok) {
      console.warn("[process-spreadsheet] stage=auth_denied", { code: owned.code });
      return owned.status === 500 ? reply(503, { error: "processing_unavailable", retryable: true }) : reply(403, { error: "Forbidden" });
    }
    const { data: doc } = await supabase.from("user_documents").select("*") /* purpose only when the column exists (AR-SCHEMA) */.eq("id", documentId).eq("user_id", userId).maybeSingle();
    if (!doc) return reply(404, { error: "not_found" });
    if (isChatDocumentRow(doc)) return reply(409, { error: "chat_document_not_importable" });
    const storagePath = ownedStoragePath(doc.storage_path, userId, { site: "process-spreadsheet", docId: documentId });
    if (!storagePath) return reply(403, { error: "storage_path_not_owned" });
    const { data: blob, error: dlErr } = await supabase.storage.from(BUCKET).download(storagePath);
    if (dlErr || !blob) return reply(404, { error: "original_missing" });
    const buffer = Buffer.from(await (blob as Blob).arrayBuffer());
    const filename = String(doc.original_name || "spreadsheet");

    const r = await importSpreadsheetDocument({ supabase, userId, documentId, filename, buffer, via: "xlsx-parse" });
    if (!r.ok) return reply(r.status, { error: r.error });
    if (r.reused) return reply(200, { success: true, import_id: r.importId, reused: true });
    return reply(200, {
      success: true,
      import_id: r.importId,
      transaction_count: r.transactionCount,
      sheet_names: r.sheetNames,
      holds: r.holds,
      byte_message: `Read ${r.transactionCount} transaction${r.transactionCount === 1 ? "" : "s"} from "${filename}". Please review them before adding them.`,
    });
  } catch (err: unknown) {
    console.error("[process-spreadsheet] Error:", err instanceof Error ? err.name : "Error");
    return reply(500, { error: "Internal server error" });
  }
};
