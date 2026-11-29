import { Handler } from "@netlify/functions";
import { createClient } from "@supabase/supabase-js";
import { createHash } from "crypto";
import Anthropic from "@anthropic-ai/sdk";
import * as XLSX from "xlsx";
import { authenticateUser, claimedUserIdMatches, verifyOwnership, type OwnershipClient } from "./_shared/internalJobAuth.js";
import { isChatDocumentRow } from "./_shared/documentPurpose.js";
import { ownedStoragePath } from "./_shared/ownedStorage.js";
import {
  authoritativeRunIs, pickEvidence, readRunBaseline, recordAuthoritativeRun, signDocumentEvidence, writeEvidenceSeal,
} from "./_shared/importReadiness.js";
import {
  evaluateSpreadsheetRules, findHeader, maskedSamples, safeHeadersForModel, vocabularyMap, type ColumnMap, type SheetInput, type SignConvention,
} from "./_shared/spreadsheetRules.js";

// ─── Clients ─────────────────────────────────────────────────────────────────

const supabase = createClient(
  process.env.SUPABASE_URL || "",
  process.env.SUPABASE_SERVICE_ROLE_KEY || ""
);

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY || "",
});

// ─── Types ───────────────────────────────────────────────────────────────────

interface ClassificationResult {
  document_type: "income_report" | "expense_report" | "bank_statement" | "unknown";
  issuer: string;
  currency: string;
  column_map: {
    date?: string;
    amount?: string;
    description?: string;
    client?: string;
    method?: string;
    category?: string;
    subcategory?: string;
  };
  confidence: number;
  notes: string;
}

// ─── AI Classification ──────────────────────────────────────────────────────

async function classifySpreadsheet(
  headers: string[],
  sampleRows: string[][],
  filename: string
): Promise<ClassificationResult> {
  const prompt = `You are Byte, the document intake AI for XspensesAI (a Canadian personal finance app for self-employed people).

Given a spreadsheet's filename, column headers, and first 5 rows (masked: only dates and amounts are shown), determine:

1. document_type - one of:
   - "income_report" (e.g. FreshBooks Payments Collected, invoice summaries, revenue reports)
   - "expense_report" (e.g. business expense spreadsheets, category breakdowns, receipt logs)
   - "bank_statement" (e.g. exported bank/credit card transactions)
   - "unknown"

2. column_map - map each relevant column header to its role:
   - date: which column has the transaction date
   - amount: which column has the dollar amount
   - description: which column has a description or memo
   - client: which column has client/payer name (income reports)
   - method: which column has payment method
   - category: which column has the primary/parent expense category (e.g. "Parent Category", "Category")
   - subcategory: which column has the subcategory or detailed category (e.g. "Subcategory", "Sub-Category")

3. issuer - detected source app or institution (e.g. "FreshBooks", "QuickBooks", "Wave", "Custom", "Unknown")
4. currency - detected or assumed currency (default "CAD")
5. confidence - 0-100 how confident you are in the classification
6. notes - any observations

Respond with ONLY valid JSON. No markdown, no backticks, no preamble.

---

Filename: ${filename}
Headers: ${JSON.stringify(headers)}
Sample rows (first 5, masked):
${JSON.stringify(sampleRows.slice(0, 5), null, 2)}`;

  const response = await anthropic.messages.create({
    model: "claude-sonnet-4-20250514",
    max_tokens: 1000,
    messages: [{ role: "user", content: prompt }],
  });

  const text = response.content
    .filter((block) => block.type === "text")
    .map((block) => (block as { type: "text"; text: string }).text)
    .join("");

  const cleaned = text.replace(/```json|```/g, "").trim();
  return JSON.parse(cleaned) as ClassificationResult;
}

// ─── Server-side reading (joint review 9.9: C1, C4) ─────────────────────────

const BUCKET = "docs";
const MAX_BYTES = 15 * 1024 * 1024;
const MASKED_SAMPLE_ROWS = 5;

/** Every sheet as a cell matrix (C4: all sheets are counted). */
function workbookSheets(buffer: Buffer, filename: string): SheetInput[] {
  const ext = filename.toLowerCase().split(".").pop();
  const wb = ext === "csv" ? XLSX.read(buffer, { type: "buffer", raw: true }) : XLSX.read(buffer, { type: "buffer" });
  return wb.SheetNames.map((name) => ({
    name,
    matrix: XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[name], { header: 1, defval: "", raw: true, blankrows: true }),
  }));
}

/** The canonical text the server read (signed into the document seal; the reader of record). */
function canonicalText(sheets: SheetInput[]): string {
  return sheets.map((sh) => [`#sheet ${sh.name}`, ...sh.matrix.map((r) => (Array.isArray(r) ? r : []).map((c) => String(c ?? "")).join("\t"))].join("\n")).join("\n");
}

/** A model-proposed column map from MASKED samples (only when the headers are not in the vocabulary). */
async function modelMapFor(sheet: SheetInput, filename: string): Promise<{ map: ColumnMap | null; convention: SignConvention | null }> {
  const hIdx = findHeader(sheet.matrix);
  if (hIdx < 0) return { map: null, convention: null };
  const header = (sheet.matrix[hIdx] || []).map((c) => String(c ?? ""));
  const masked = maskedSamples(sheet.matrix, hIdx, MASKED_SAMPLE_ROWS);
  // Arch HQ rule: only generic headings are sent; anything else is colN (never logged).
  const safe = safeHeadersForModel(header);
  console.log("[process-spreadsheet] headings sent to the model", { sent: safe.sent, masked: safe.masked });
  try {
    // Digits stripped from the filename (it can carry account numbers).
    const c = await classifySpreadsheet(safe.headers, masked.rows, filename.replace(/\d/g, "#"));
    if (!c || c.document_type === "unknown") return { map: null, convention: null };
    // The model answers with the SENT heading names (generic heading or colN): map them back to column indexes.
    const idx = (h?: string) => (h ? safe.headers.indexOf(h) : -1);
    const map: ColumnMap = {};
    const set = (role: keyof ColumnMap, h?: string) => { const i = idx(h); if (i >= 0) map[role] = i; };
    set("date", c.column_map.date); set("amount", c.column_map.amount);
    set("description", c.column_map.description ?? c.column_map.client);
    set("category", c.column_map.category); set("subcategory", c.column_map.subcategory);
    const ok = map.date !== undefined && map.amount !== undefined && map.description !== undefined;
    const convention: SignConvention | null = c.document_type === "income_report" ? "all_in" : c.document_type === "expense_report" ? "all_out" : null;
    return { map: ok ? map : null, convention };
  } catch {
    // A retired model id, a timeout or an unreadable answer: fail closed (sheet_unparsed / mapping_unconfirmed).
    return { map: null, convention: null };
  }
}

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
    // Idempotent: one import per document.
    const { data: existing } = await supabase.from("imports").select("id, status").eq("document_id", documentId).eq("user_id", userId).maybeSingle();
    if (existing?.id) return reply(200, { success: true, import_id: existing.id, reused: true });

    const storagePath = ownedStoragePath(doc.storage_path, userId, { site: "process-spreadsheet", docId: documentId });
    if (!storagePath) return reply(403, { error: "storage_path_not_owned" });
    const runBaseline = await readRunBaseline(supabase, documentId, userId);
    const { data: blob, error: dlErr } = await supabase.storage.from(BUCKET).download(storagePath);
    if (dlErr || !blob) return reply(404, { error: "original_missing" });
    const buffer = Buffer.from(await (blob as Blob).arrayBuffer());
    if (buffer.length === 0 || buffer.length > MAX_BYTES) return reply(413, { error: "file_too_large_or_empty" });
    const filename = String(doc.original_name || "spreadsheet");

    const sheets = workbookSheets(buffer, filename);
    if (!sheets.some((sh) => sh.matrix.some((r) => Array.isArray(r) && r.some((c) => String(c ?? "").trim())))) return reply(400, { error: "Spreadsheet is empty" });

    // S1: vocabulary first (no model call); the model only for sheets whose headers it does not cover.
    const modelMaps: Record<string, ColumnMap | null> = {};
    const conventions: Record<string, SignConvention | null> = {};
    for (const sh of sheets) {
      const hIdx = findHeader(sh.matrix);
      if (hIdx >= 0 && vocabularyMap(sh.matrix[hIdx] || [])) continue;
      if (!sh.matrix.some((r) => Array.isArray(r) && r.some((c) => String(c ?? "").trim()))) continue;
      const m = await modelMapFor(sh, filename);
      modelMaps[sh.name] = m.map;
      conventions[sh.name] = m.convention;
    }
    const { rows, evidence } = evaluateSpreadsheetRules({ sheets, modelMaps, conventions });

    // The import + staged rows (status parsed; never approved or committed here).
    const sbd = { spreadsheetEvidence: evidence, via: "spreadsheet-rules" };
    const { data: importRecord, error: importError } = await supabase.from("imports").insert({
      user_id: userId, status: "parsed", filename, document_id: documentId,
      file_url: `xlsx://${filename}`, file_type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      source: "spreadsheet", statement_breakdown_json: sbd, via: "xlsx-parse", created_at: new Date().toISOString(),
    }).select("id").single();
    if (importError || !importRecord) throw new Error("import_create_failed");
    const importId = String(importRecord.id);
    const staged = rows.map((t, index) => ({
      import_id: importId, user_id: userId,
      hash: createHash("sha256").update(`${importId}:${t.date}:${t.description}:${t.amount}:${index}`).digest("hex"),
      data_json: {
        date: t.date, posted_at: new Date(`${t.date}T00:00:00.000Z`).toISOString(), merchant: t.merchant, vendor: t.merchant,
        description: t.description, amount: t.amount, type: t.type, currency: t.currency, category: t.category,
        subcategory: t.subcategory, category_source: t.category ? "xlsx-spreadsheet" : null, documentId, importRunId: importId,
      },
    }));
    for (let i = 0; i < staged.length; i += 50) {
      const { error: stagingError } = await supabase.from("transactions_staging").insert(staged.slice(i, i + 50));
      if (stagingError) throw new Error("staging_insert_failed");
    }

    // The parser is the reader: sign what the SERVER read, record the run (CAS), then seal the evidence it computed.
    const coverage = { pagesTotal: 1, pagesRead: 1, truncated: false, earlyStopped: false, earlyStopReason: null, incomplete: false, reason: "all_pages_read", reader: "spreadsheet" };
    const docSeal = signDocumentEvidence(documentId, userId, canonicalText(sheets), coverage, `sheet:${importId}:${createHash("sha256").update(String(Date.now()) + Math.random()).digest("hex").slice(0, 16)}`, "spreadsheet_file");
    const run = await recordAuthoritativeRun(supabase, documentId, userId, docSeal, runBaseline);
    if (run === "superseded" || (run === "recorded" && !(await authoritativeRunIs(supabase, documentId, userId, docSeal?.runId)))) {
      return reply(409, { error: "superseded_by_newer_run" });
    }
    const { data: docRow } = await supabase.from("user_documents").select("extracted_data").eq("id", documentId).eq("user_id", userId).maybeSingle();
    const ed = (docRow?.extracted_data && typeof docRow.extracted_data === "object" ? docRow.extracted_data : {}) as Record<string, unknown>;
    await supabase.from("user_documents").update({ extracted_data: { ...ed, pageCoverage: coverage, docSeal } }).eq("id", documentId).eq("user_id", userId);
    const sealed = await writeEvidenceSeal(supabase, importId, userId, "process-spreadsheet", pickEvidence(sbd));
    if (sealed !== "sealed") console.warn("[process-spreadsheet] evidence not sealed", { result: sealed });

    return reply(200, {
      success: true,
      import_id: importId,
      transaction_count: rows.length,
      sheet_names: evidence.sheets.map((x) => x.name),
      holds: evidence.holds,
      byte_message: `Read ${rows.length} transaction${rows.length === 1 ? "" : "s"} from "${filename}". Please review them before adding them.`,
    });
  } catch (err: unknown) {
    console.error("[process-spreadsheet] Error:", err instanceof Error ? err.name : "Error");
    return reply(500, { error: "Internal server error" });
  }
};
