import { useState, useRef, useCallback, useEffect } from "react";
import { createPortal } from "react-dom";
import { Pause, Play, XCircle, Camera } from "lucide-react";
import { StatementHistory } from '../../components/upload/StatementHistory';
import toast from "react-hot-toast";
import { useNavigate, useLocation } from "react-router-dom";
import { Reveal } from "../PrimeChatV2/Reveal";
import { useTypewriter } from "../PrimeChatV2/useTypewriter";
import { useAuth } from "@/contexts/AuthContext";
import { getSupabase } from "@/lib/supabase";
import { runSmartImportPipeline } from "@/lib/smartImport/runSmartImportPipeline";
import { AgentFloatingBubble } from "@/components/ui/AgentFloatingBubble";
import StatementProcessingOverlay, { StatementImportResult } from "@/components/upload/StatementProcessingOverlay";
import { PrimeWelcomeModal } from "@/components/onboarding/PrimeWelcomeModal";
import JSZip from "jszip";
import { UploadPrivacyNotice } from "./UploadPrivacyNotice";
import { ByteChatPanel, BYTE_TEAL } from "./ByteChatPanel";
import { ImportApprovalCard } from "@/components/upload/StatementApprovalCard";
import { listWaiting, type ReadinessItem } from "@/lib/importApproval";
import { countUploads, byteStatusLine, tagStatusLine, primeStatusLine, batchSummaryFrom, type BatchSummary, type CategorizationOutcome } from "./uploadStatus";
import { fetchFinancialSummary, allTimeRange } from "@/lib/financialSummary";
import { blocksReupload, liveImport, type ImportForDuplicateCheck } from "./duplicateRelease";

function buildStatementLabel(filename: string): string {
  const f = (filename || '').toLowerCase().replace(/[_\-]/g, ' ');
  const monthMap: Record<string, string> = {
    jan: 'January', feb: 'February', mar: 'March', apr: 'April',
    may: 'May', jun: 'June', jul: 'July', aug: 'August',
    sep: 'September', oct: 'October', nov: 'November', dec: 'December',
  };
  const m = f.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*\s*(\d{4})\b/);
  if (m) return `${monthMap[m[1]]} ${m[2]}`;
  const issuer = detectIssuer(filename);
  return issuer !== 'Unknown' ? `${issuer} Statement` : filename.replace(/\.[^.]+$/, '');
}

function detectIssuer(filename: string): string {
  const f = (filename || '').toLowerCase();
  if (f.includes('bmo')) return 'BMO';
  if (f.includes('rbc') || f.includes('avion')) return 'RBC Avion';
  if (f.includes('cibc')) return 'CIBC';
  if (f.includes('canadian tire') || f.includes('ctfs')) return 'Canadian Tire';
  if (f.includes('td ') || f.includes('td_') || f.startsWith('td')) return 'TD';
  if (f.includes('amex') || f.includes('american express')) return 'Amex';
  if (f.includes('scotiabank') || f.includes('scotia')) return 'Scotiabank';
  return 'Unknown';
}

async function computeFileHash(file: File): Promise<string> {
  const buffer = await file.arrayBuffer();
  const hashBuffer = await crypto.subtle.digest("SHA-256", buffer);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, "0")).join("");
}

type DuplicateCheckResult = {
  isDuplicate: false;
} | {
  isDuplicate: true;
  docId: string;
  status: string;
  hasImport: boolean;
  hasTransactions: boolean;
  isOrphaned: boolean;
  importId: string | null;
  importStatus: string | null;
};

async function checkDuplicateHash(hash: string, userId: string): Promise<DuplicateCheckResult> {
  const supabase = getSupabase();
  if (!supabase) return { isDuplicate: false };
  const { data } = await supabase
    .from("user_documents")
    .select("id, status")
    .eq("user_id", userId)
    .eq("file_hash", hash)
    .neq("status", "rejected") // skip prior failures so they don't block retries
    .neq("status", "discarded") // deleted uploads release dedupe fingerprint
    .limit(10);
  if (!data || data.length === 0) return { isDuplicate: false };

  // U-A: a document whose imports were ALL removed from History (soft-deleted) no longer blocks a
  // re-upload of the same file; one with a live import, or none yet, still does (see duplicateRelease).
  let matched: { id: string; status?: string | null } | null = null;
  let imports: ImportForDuplicateCheck[] = [];
  for (const doc of data) {
    const { data: docImports } = await supabase
      .from("imports")
      .select("id, status, deleted_at")
      .eq("document_id", doc.id)
      .eq("user_id", userId);
    if (blocksReupload(docImports as ImportForDuplicateCheck[] | null)) {
      matched = doc;
      imports = (docImports as ImportForDuplicateCheck[] | null) ?? [];
      break;
    }
  }
  if (!matched) return { isDuplicate: false };

  const live = liveImport(imports);
  const hasImport = live !== null;
  const importId = live?.id || null;
  const importStatus: string | null = live?.status || null;

  // Check for committed transactions
  const { count } = await supabase
    .from("transactions")
    .select("*", { count: "exact", head: true })
    .eq("document_id", matched.id)
    .eq("user_id", userId);
  const hasTransactions = (count || 0) > 0;

  return {
    isDuplicate: true,
    docId: matched.id,
    status: matched.status || "unknown",
    hasImport,
    hasTransactions,
    isOrphaned: !hasTransactions && importStatus !== 'committed',
    importId,
    importStatus,
  };
}

// file_hash is stored by the server (smart-import-finalize, owner-scoped SHA-256 of the stored bytes;
// Attachments HQ c51f4935). The browser no longer updates user_documents (least privilege).

const T = { bg: "#0b1220", surface: "#111a2e", border: "#1e2d4a", text: "#f0f4ff", muted: "#dde4f0", dim: "#b8c4d8", accent: "#c8a64e", green: "#34d399", cyan: "#22d3ee", red: "#f87171", amber: "#fbbf24" };
const ACCEPT = ".pdf,.csv,.jpg,.jpeg,.png,.webp,.xlsx,.xls,.zip,image/*";

const VALID_EXTENSIONS = new Set(['pdf', 'csv', 'jpg', 'jpeg', 'png', 'webp', 'xlsx', 'xls']);
const JUNK_PATTERNS = [/__macosx/i, /thumbs\.db$/i, /\.ds_store$/i, /desktop\.ini$/i];

async function extractZip(zipFile: File): Promise<File[]> {
  const zip = await JSZip.loadAsync(zipFile);
  const extracted: File[] = [];
  for (const [path, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue;
    if (JUNK_PATTERNS.some(p => p.test(path))) continue;
    const fileName = path.split('/').pop() || '';
    const ext = fileName.split('.').pop()?.toLowerCase() || '';
    if (!VALID_EXTENSIONS.has(ext)) continue;
    const blob = await entry.async('blob');
    const mimeMap: Record<string, string> = {
      pdf: 'application/pdf', csv: 'text/csv',
      jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
      xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      xls: 'application/vnd.ms-excel',
    };
    extracted.push(new File([blob], fileName, { type: mimeMap[ext] || '' }));
  }
  return extracted;
}

function isSpreadsheetFile(name: string): boolean {
  const ext = name.toLowerCase().split(".").pop() || "";
  return ["xlsx", "xls", "csv"].includes(ext);
}

async function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      // Strip "data:...;base64," prefix
      resolve(result.includes(",") ? result.split(",")[1] : result);
    };
    reader.onerror = () => reject(new Error("Failed to read file"));
    reader.readAsDataURL(file);
  });
}

async function handleSpreadsheetUpload(file: File, userId: string, authToken?: string, fileHash?: string): Promise<{ success: boolean; import_id?: string; byte_message?: string; transaction_count?: number; error?: string }> {
  const base64 = await fileToBase64(file);
  // process-spreadsheet verifies the Supabase JWT (P0-C2a); x-user-id is only a must-match hint.
  const response = await fetch("/.netlify/functions/process-spreadsheet", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-user-id": userId,
      ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
    },
    body: JSON.stringify({ file_base64: base64, filename: file.name, file_hash: fileHash }),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "Spreadsheet import failed");

  // Shared import approval (owner GO 2026-11-28): the browser never approves or commits. The
  // statement waits on its approval card like every other upload; commit-import then runs Tag.
  return data;
}

type QueueStatus = "queued" | "processing" | "categorizing" | "awaiting" | "complete" | "held" | "failed";
/** categorization: server outcome of the import-scoped category step (owner "UPLOAD CENTRE STATUS", uploadStatus.ts). */
/** Per statement of an item after its approval card: imported, how many rows, and how Tag finished. */
type Approval = { imported: boolean; count: number | null; tag?: 'finished' | 'continuing' };
interface QueueItem { id: string; file: File; status: QueueStatus; txCount?: number; error?: string; progress?: number; stepText?: string; importId?: string; categorization?: CategorizationOutcome;
  /** Every statement the pipeline produced for this file (multi-account files give several). */
  importIds?: string[]; approvals?: Record<string, Approval>; }

/** Tag's outcome for an item once all its statements are imported (plan §8.12). */
function categorizationFromApprovals(ids: readonly string[], a: Record<string, Approval>): CategorizationOutcome {
  if (ids.some(id => !a[id]?.tag)) return 'pending';
  if (ids.some(id => a[id]?.tag === 'continuing')) return 'continuing';
  return 'ran';
}

// Pipeline stage labels that advance during processing. Same five stages as the
// (now-demoted) StatementProcessingOverlay, shown inline on each queue row.
const PIPELINE_STEPS = [
  "Reading PDF pages\u2026",
  "Extracting transactions\u2026",
  "Running OCR normalizer\u2026",
  "Matching category rules\u2026",
  "Writing to database\u2026",
];

/** Longest wait for any delayed category pass before saying categorization can't be confirmed. */
const SECOND_PASS_WAIT_MS = 30000;

export default function UploadPageV2() {
  const navigate = useNavigate();
  const location = useLocation();
  const { userId, session } = useAuth();
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [allDone, setAllDone] = useState(false);
  const [historyRefreshKey, setHistoryRefreshKey] = useState(0);
  const [sweepSuggestion, setSweepSuggestion] = useState<any>(null);
  const [bytePanelOpen, setBytePanelOpen] = useState(false);
  const [uploadMode, setUploadMode] = useState<'statement' | 'receipt'>('statement');
  const [byteReceiptMsg, setByteReceiptMsg] = useState<string | null>(null);
  const [recentReceipts, setRecentReceipts] = useState<any[]>([]);
  const [deletingReceiptId, setDeletingReceiptId] = useState<string | null>(null);

  // -- Orphaned upload recovery dialog ----------------------------------------
  const [recoveryDialog, setRecoveryDialog] = useState<{
    orphanedDocId: string;
    fileName: string;
    queueItemId: string;
    file: File;
    fileHash: string;
    importId: string | null;
    importStatus: string | null;
  } | null>(null);
  const [recoveryBusy, setRecoveryBusy] = useState(false);
  const [recoveryStep, setRecoveryStep] = useState<string | null>(null);

  // -- Statement processing overlay ------------------------------------------
  const [overlayOpen, setOverlayOpen] = useState(false);
  const [overlayStatementName, setOverlayStatementName] = useState('');
  const [overlayImportResult, setOverlayImportResult] = useState<StatementImportResult | null>(null);
  const [overlayImportId, setOverlayImportId] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const cameraRef = useRef<HTMLInputElement>(null);
  const receiptFileRef = useRef<HTMLInputElement>(null);
  const receiptCameraRef = useRef<HTMLInputElement>(null);
  const dragCount = useRef(0);
  const processingRef = useRef(false);
  // Each import's delayed second apply-category-rules pass, so the batch's review read waits for it
  // (Tag HQ 2026-11-27: the second pass can still change the statement after an earlier read).
  const secondPassRef = useRef(new Map<string, Promise<boolean>>());
  const pausedRef = useRef(false);
  const [isPaused, setIsPaused] = useState(false);
  const queueRef = useRef<QueueItem[]>([]);
  queueRef.current = queue;

  // Fetch recent receipts when receipt mode is active
  useEffect(() => {
    if (uploadMode !== 'receipt' || !userId) return;
    (async () => {
      const sb = getSupabase(); if (!sb) return;
      const { data } = await sb.from('receipts').select('id, merchant_name, amount, match_status, file_url, image_url, created_at').eq('user_id', userId).order('created_at', { ascending: false }).limit(5);
      setRecentReceipts(data || []);
    })();
  }, [uploadMode, userId]);

  // -- Ctrl+V paste to upload ---------------------------------------------
  // Supports three clipboard shapes:
  //   1. Copied file from OS file manager ? clipboardData.files (File[])
  //   2. Screenshot / copied image ? clipboardData.items (DataTransferItem[]) where kind==='file'
  //   3. Plain text ? ignored (don't hijack normal paste in text inputs)
  // Skips when focus is in an input/textarea/contenteditable so typing still works.
  useEffect(() => {
    if (uploadMode !== 'statement') return;
    const handlePaste = (e: ClipboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target) {
        const tag = target.tagName?.toLowerCase();
        if (tag === 'input' || tag === 'textarea' || target.isContentEditable) return;
      }
      const cd = e.clipboardData;
      if (!cd) return;

      const collected: File[] = [];

      // Path 1: direct files (from OS file manager copy)
      if (cd.files && cd.files.length > 0) {
        for (let i = 0; i < cd.files.length; i++) {
          const f = cd.files.item(i);
          if (f) collected.push(f);
        }
      }

      // Path 2: items (screenshots, pasted images) — only if files path yielded nothing,
      // to avoid double-counting on browsers that populate both
      if (collected.length === 0 && cd.items && cd.items.length > 0) {
        for (let i = 0; i < cd.items.length; i++) {
          const it = cd.items[i];
          if (it.kind === 'file') {
            const f = it.getAsFile();
            if (f) {
              // Screenshots often come in as image/png with a generic filename like
              // "image.png". Tag it with a timestamp so queue rows aren't all identical.
              if (!f.name || f.name === 'image.png' || f.name === 'image.jpeg') {
                const ext = f.type === 'image/png' ? 'png' : f.type === 'image/jpeg' ? 'jpg' : 'bin';
                const stamped = new File([f], `pasted-${Date.now()}.${ext}`, { type: f.type });
                collected.push(stamped);
              } else {
                collected.push(f);
              }
            }
          }
        }
      }

      if (collected.length === 0) return;
      e.preventDefault();
      toast.success(`Pasted ${collected.length} file${collected.length !== 1 ? 's' : ''}`);
      addFiles(collected);
    };

    document.addEventListener('paste', handlePaste);
    return () => document.removeEventListener('paste', handlePaste);
  }, [uploadMode]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleReceiptUpload = async (file: File) => {
    setByteReceiptMsg('Reading receipt...');
    try {
      const authToken = session?.access_token;
      if (!authToken || !userId) return;
      const reader = new FileReader();
      reader.onload = async () => {
        const base64 = (reader.result as string).split(',')[1];
        const res = await fetch('/.netlify/functions/receipt-upload', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${authToken}` },
          body: JSON.stringify({ image_base64: base64, mime_type: file.type, filename: file.name }),
        });
        const data = await res.json();
        setByteReceiptMsg(data.reply || 'Receipt processed.');
        const sb = getSupabase(); if (!sb) return;
        const { data: recent } = await sb.from('receipts').select('id, merchant_name, amount, match_status').eq('user_id', userId).order('created_at', { ascending: false }).limit(5);
        setRecentReceipts(recent || []);
      };
      reader.readAsDataURL(file);
    } catch { setByteReceiptMsg('Upload failed - try again.'); }
  };

  const introText = "Drop as many statements as you want. I'll work through them one at a time — extract transactions, hand each off to Tag for categorization, then Prime reviews.";
  const [typed, typeDone] = useTypewriter(introText, 14, 400);

  const addFiles = useCallback(async (files: FileList | File[]) => {
    const allFiles = Array.from(files);
    const regularFiles: File[] = [];
    const zipFiles: File[] = [];

    for (const f of allFiles) {
      if (f.name.toLowerCase().endsWith('.zip')) {
        zipFiles.push(f);
      } else {
        regularFiles.push(f);
      }
    }

    // Extract zip files in the browser
    for (const zf of zipFiles) {
      const toastId = toast.loading(`Extracting ${zf.name}...`);
      try {
        const extracted = await extractZip(zf);
        toast.dismiss(toastId);
        if (extracted.length > 0) {
          toast.success(`Found ${extracted.length} file${extracted.length !== 1 ? 's' : ''} in ${zf.name}`);
          regularFiles.push(...extracted);
        } else {
          toast.error(`No supported files found in ${zf.name}`);
        }
      } catch (err) {
        toast.dismiss(toastId);
        toast.error(`Failed to extract ${zf.name}`);
        console.error('[UploadV2] zip extraction failed:', err);
      }
    }

    if (regularFiles.length === 0) return;

    const items: QueueItem[] = regularFiles.map(f => ({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      file: f,
      status: "queued" as const,
    }));
    setQueue(prev => [...prev, ...items]);
    setAllDone(false);
  }, []);

  const updateItem = useCallback((id: string, patch: Partial<QueueItem>) => {
    setQueue(prev => {
      const next = prev.map(item => item.id === id ? { ...item, ...patch } : item);
      // [DIAG] log any update that touches importId OR happens to a row that already has one.
      // Catches concurrent-write / stale-closure overwrites that would explain state drift.
      const before = prev.find(i => i.id === id);
      const after = next.find(i => i.id === id);
      if ('importId' in patch || before?.importId || after?.importId) {
        console.log('[UploadV2] [DIAG] updateItem importId-touch:', {
          id,
          patchKeys: Object.keys(patch),
          patchImportId: 'importId' in patch ? patch.importId : '<not in patch>',
          beforeImportId: before?.importId,
          afterImportId: after?.importId,
          beforeStatus: before?.status,
          afterStatus: after?.status,
        });
      }
      // Keep ref in sync immediately so recursive processNextInQueue sees updated statuses
      queueRef.current = next;
      return next;
    });
  }, []);

  // The older single-item processNext path (unused; it called fix-post-import, which auto-commits)
  // is removed: every upload goes through processAll and ends at the approval card.

  // Auto-process: after each item completes, start next
  const processAll = useCallback(async () => {
    if (!userId) { toast.error("Not authenticated"); return; }
    console.log('[UploadV2] queue length on start:', queueRef.current.length, queueRef.current.map(q => `${q.file.name}:${q.status}`));
    const processNextInQueue = async (): Promise<void> => {
      const currentQueue = queueRef.current;
      const next = currentQueue.find(q => q.status === "queued");
      if (!next) { setAllDone(true); setHistoryRefreshKey(k => k + 1); return; }
      processingRef.current = true;
      updateItem(next.id, { status: "processing", progress: 0 });

      // Open the full-screen processing overlay only for single-file uploads.
      // Multi-file: the queue list UI shows per-file status; the overlay would
      // block the page and its "View Transactions" button kills the queue.
      setOverlayStatementName(buildStatementLabel(next.file.name));
      setOverlayImportResult(null);
      setOverlayImportId(null);
      // NOTE: Overlay is no longer auto-opened for single-file uploads either —
      // the inline queue row now shows the pipeline step, matching multi-file UX.
      // Overlay can still be triggered manually elsewhere if needed.

      updateItem(next.id, { stepText: PIPELINE_STEPS[0] });

      // Progress simulation - climbs to 85% during processing.
      // Pipeline step advances in lockstep: each 20% of progress = next stage label.
      const progressInterval = setInterval(() => {
        const currentItem = queueRef.current.find(q => q.id === next.id);
        if (!currentItem || currentItem.status !== 'processing') {
          clearInterval(progressInterval);
          return;
        }
        setQueue(prev => prev.map(item => {
          if (item.id !== next.id || item.status !== 'processing') return item;
          const currentProgress = item.progress || 0;
          if (currentProgress >= 85) return item;
          const nextProgress = Math.min(85, currentProgress + Math.random() * 12 + 3);
          // Map progress 0-85% across the first 4 pipeline steps (5th is "Writing" at 90%+)
          const stepIdx = Math.min(3, Math.floor(nextProgress / 21));
          return { ...item, progress: nextProgress, stepText: PIPELINE_STEPS[stepIdx] };
        }));
      }, 800);

      try {
        // ── Duplicate file check ──
        const fileHash = await computeFileHash(next.file);
        const dupeResult = await checkDuplicateHash(fileHash, userId);
        if (dupeResult.isDuplicate) {
          clearInterval(progressInterval);
          if (dupeResult.importId && (dupeResult.importStatus === 'parsed' || dupeResult.importStatus === 'parsed_unreconciled')) {
            // Already read and waiting for the customer: show its approval card instead of re-reading it.
            toast("This statement is already waiting for you below.");
            updateItem(next.id, { status: "awaiting", progress: 100, importId: dupeResult.importId, importIds: [dupeResult.importId], approvals: {} });
            processingRef.current = false;
            await processNextInQueue();
            return;
          }
          if (dupeResult.isOrphaned) {
            setRecoveryDialog({ orphanedDocId: dupeResult.docId, fileName: next.file.name, queueItemId: next.id, file: next.file, fileHash, importId: dupeResult.importId, importStatus: dupeResult.importStatus });
            updateItem(next.id, { status: "failed", error: "Incomplete upload found" });
            processingRef.current = false;
            return; // pause queue — user must resolve dialog before continuing
          }
          const msg = dupeResult.status === 'purged'
            ? `Source document was purged but transactions remain: ${next.file.name}`
            : `This file has already been uploaded: ${next.file.name}.`;
          toast.error(msg);
          updateItem(next.id, { status: "failed", error: "Duplicate file" });
          processingRef.current = false;
          await processNextInQueue();
          return;
        }

        let importIds: string[] = [];
        let pipelineError: unknown = null;

        if (isSpreadsheetFile(next.file.name)) {
          try {
            const xlResult = await handleSpreadsheetUpload(next.file, userId, session?.access_token, fileHash);
            if (xlResult.import_id) importIds = [String(xlResult.import_id)];
          } catch (err) {
            console.error('[UploadV2] spreadsheet pipeline threw:', err);
            pipelineError = err;
          }
        } else {
          try {
            const result = await runSmartImportPipeline({ userId, file: next.file, fileName: next.file.name, mimeType: next.file.type || "application/octet-stream", fileSize: next.file.size, source: "upload", authToken: session?.access_token });
            const r = result as { importId?: string; import_id?: string; importIds?: string[] };
            importIds = (Array.isArray(r.importIds) && r.importIds.length > 0 ? r.importIds : [r.importId || r.import_id || ''])
              .map(String).filter(Boolean);
          } catch (err) {
            console.error('[UploadV2] runSmartImportPipeline threw:', err);
            pipelineError = err;
          }
        }

        clearInterval(progressInterval);
        // Shared import approval (owner GO 2026-11-28; plan §8.5): processing ends here. Nothing is in the
        // ledger until the customer approves on the statement's card; commit-import then hands it to Tag.
        if (pipelineError) {
          updateItem(next.id, { status: "failed", error: pipelineError instanceof Error ? pipelineError.message : "Pipeline failed" });
        } else if (importIds.length === 0) {
          updateItem(next.id, { status: "failed", error: "No statement was found in this file" });
        } else {
          updateItem(next.id, { status: "awaiting", progress: 100, stepText: undefined, importId: importIds[0], importIds, approvals: {} });
        }
      } catch (err: unknown) {
        clearInterval(progressInterval);
        updateItem(next.id, { status: "failed", error: err instanceof Error ? err.message : "Failed" });
      }
      processingRef.current = false;
      await new Promise(r => setTimeout(r, 500));
      await processNextInQueue();
    };
    await processNextInQueue();
  }, [userId, session, updateItem]);

  const removeItem = (id: string) => setQueue(prev => prev.filter(q => q.id !== id));
  const retryItem = (id: string) => { updateItem(id, { status: "queued", error: undefined }); };
  const clearQueued = () => setQueue(prev => prev.filter(q => q.status !== "queued"));

  const handleResumeImport = useCallback(async () => {
    if (!recoveryDialog || !userId || recoveryBusy) return;

    // parsed_unreconciled → navigate to review page instead of re-running pipeline
    if (recoveryDialog.importStatus === 'parsed_unreconciled' && recoveryDialog.importId) {
      setRecoveryDialog(null);
      navigate(`/review-statement/${recoveryDialog.importId}`);
      return;
    }

    setRecoveryBusy(true);
    const { orphanedDocId, queueItemId } = recoveryDialog;
    try {
      updateItem(queueItemId, { status: "processing", error: undefined, progress: 10, stepText: "Resuming import\u2026" });
      const syncRes = await fetch('/.netlify/functions/smart-import-sync', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {}),
        },
        // Resume processes only; it never commits (shared import approval, plan §8.5 C3).
        body: JSON.stringify({ userId, docIds: [orphanedDocId], waitForOcrMs: 60000, pollForOcrMs: 500 }),
      });
      if (!syncRes.ok) throw new Error(`Sync failed: ${await syncRes.text()}`);
      const syncData = await syncRes.json();
      const ids: string[] = (Array.isArray(syncData?.importIds) && syncData.importIds.length > 0 ? syncData.importIds : [syncData?.importId || ''])
        .map(String).filter(Boolean);
      if (ids.length === 0) throw new Error("No statement was found in this file");
      updateItem(queueItemId, { status: "awaiting", progress: 100, stepText: undefined, importId: ids[0], importIds: ids, approvals: {} });
      toast("Byte finished reading it. It's waiting for you below.");
      setHistoryRefreshKey(k => k + 1);
    } catch (err: unknown) {
      updateItem(queueItemId, { status: "failed", error: err instanceof Error ? err.message : "Resume failed" });
      toast.error('Resume failed — try Remove this upload and try again');
    } finally {
      setRecoveryDialog(null);
      setRecoveryBusy(false);
      processingRef.current = false;
    }
  }, [recoveryDialog, userId, session, recoveryBusy, updateItem, navigate]);

  const handleDeleteAndReupload = useCallback(async () => {
    if (!recoveryDialog || !userId || recoveryBusy) return;
    setRecoveryBusy(true);
    setRecoveryStep('Removing this upload\u2026');
    const { orphanedDocId, queueItemId } = recoveryDialog;
    try {
      const authToken = session?.access_token;
      if (!authToken) throw new Error('Not authenticated');
      const delRes = await fetch('/.netlify/functions/delete-upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${authToken}` },
        body: JSON.stringify({ uploadId: orphanedDocId }),
      });
      if (!delRes.ok) throw new Error(`Couldn't remove this upload: ${await delRes.text()}`);
      // delete-upload reports original_file: 'removed' | 'removal_failed' | 'not_stored'
      // (Attachments HQ 20f813ca). Owner GO 2026-11-27: say so when the file couldn't be removed.
      const delBody = await delRes.json().catch(() => null) as { original_file?: string } | null;
      if (delBody?.original_file === 'removal_failed') {
        toast("This upload was removed from your account, but its original file couldn't be removed.");
      }
      setRecoveryStep('Starting fresh import\u2026');
      updateItem(queueItemId, { status: "queued", error: undefined });
      processingRef.current = false;
      // Let React flush the queued state update, then restart processing
      setTimeout(() => {
        processAll();
        setRecoveryDialog(null);
        setRecoveryBusy(false);
        setRecoveryStep(null);
      }, 100);
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "Couldn't remove this upload");
      setRecoveryBusy(false);
      setRecoveryStep(null);
    }
  }, [recoveryDialog, userId, session, recoveryBusy, updateItem, processAll]);

  // Owner "UPLOAD CENTRE STATUS" 2026-11-27: once the batch has finished, read financial-summary ONCE for
  // the batch's committed imports (Prime HQ: one read per batch after commit, never polled). Tag's
  // review count and Prime's readiness come from this server read only.
  const [batchSummary, setBatchSummary] = useState<BatchSummary>({ state: 'none' });

  // Approval card results for a queue item's statements (shared import approval).
  const onCardImported = useCallback((itemId: string, importId: string, count: number | null) => {
    setQueue(prev => prev.map(q => {
      if (q.id !== itemId) return q;
      const approvals = { ...(q.approvals || {}), [importId]: { ...(q.approvals?.[importId] || { imported: false, count: null }), imported: true, count } };
      const ids = q.importIds && q.importIds.length > 0 ? q.importIds : [importId];
      if (!ids.every(id => approvals[id]?.imported)) return { ...q, approvals };
      return { ...q, approvals, status: "complete", txCount: ids.reduce((n, id) => n + (approvals[id]?.count ?? 0), 0), categorization: categorizationFromApprovals(ids, approvals) };
    }));
    setHistoryRefreshKey(k => k + 1);
  }, []);
  const onCardTag = useCallback((itemId: string, importId: string, finished: boolean) => {
    setQueue(prev => prev.map(q => {
      if (q.id !== itemId) return q;
      const approvals = { ...(q.approvals || {}), [importId]: { ...(q.approvals?.[importId] || { imported: true, count: null }), tag: finished ? 'finished' as const : 'continuing' as const } };
      const ids = q.importIds && q.importIds.length > 0 ? q.importIds : [importId];
      return q.status === "complete" ? { ...q, approvals, categorization: categorizationFromApprovals(ids, approvals) } : { ...q, approvals };
    }));
  }, []);

  // Statements waiting for the customer from earlier visits (after a reload the queue is empty).
  const [waiting, setWaiting] = useState<ReadinessItem[]>([]);
  useEffect(() => {
    const token = session?.access_token;
    if (!token) return;
    let cancelled = false;
    void listWaiting(token).then(r => { if (!cancelled && r.kind === 'ok') setWaiting(r.items); });
    return () => { cancelled = true; };
  }, [session?.access_token, historyRefreshKey]);
  const queuedImportIds = new Set(queue.flatMap(q => q.importIds || (q.importId ? [q.importId] : [])));
  const earlierWaiting = waiting.filter(w => !queuedImportIds.has(w.importId));
  const batchKeyRef = useRef<string>('');
  const batchFinished = queue.length > 0
    && queue.every(q => q.status === "complete" || q.status === "held" || q.status === "failed")
    && queue.every(q => q.categorization !== 'pending');
  // Every committed statement with transactions in this batch (Prime's readiness is about its data).
  const batchImportKey = queue
    .filter(q => q.status === "complete" && (q.txCount ?? 0) > 0)
    .flatMap(q => q.importIds && q.importIds.length > 0 ? q.importIds : (q.importId ? [q.importId] : []))
    .sort().join(',');
  useEffect(() => {
    if (!batchFinished) { batchKeyRef.current = ''; setBatchSummary({ state: 'none' }); return; }
    if (!batchImportKey) { batchKeyRef.current = ''; setBatchSummary({ state: 'empty' }); return; }
    if (batchKeyRef.current === batchImportKey) return;
    batchKeyRef.current = batchImportKey;
    setBatchSummary({ state: 'loading' });
    let cancelled = false;
    const current = () => !cancelled && batchKeyRef.current === batchImportKey;
    const ids = batchImportKey.split(',');
    // Tag HQ: read only after every import's delayed second category pass settles; a failed second
    // pass makes that statement failed; never wait longer than SECOND_PASS_WAIT_MS.
    const ceiling = new Promise<'timeout'>(resolve => setTimeout(() => resolve('timeout'), SECOND_PASS_WAIT_MS));
    Promise.race([Promise.all(ids.map(id => secondPassRef.current.get(id) ?? Promise.resolve(true))), ceiling])
      .then(passes => {
        if (!current()) return null;
        if (passes === 'timeout') { setBatchSummary({ state: 'partial' }); return null; }
        const failedIds = ids.filter((_, i) => passes.at(i) === false);
        if (failedIds.length > 0) {
          setQueue(prev => prev.map(q => (q.importId && failedIds.includes(q.importId) ? { ...q, categorization: 'failed' as const } : q)));
        }
        return fetchFinancialSummary({ ...allTimeRange(), importIds: ids });
      })
      .then(result => { if (result && current()) setBatchSummary(batchSummaryFrom(result)); })
      .catch(() => { if (current()) setBatchSummary({ state: 'unavailable' }); });
    return () => { cancelled = true; };
  }, [batchFinished, batchImportKey]);

  const stats = {
    total: queue.length,
    complete: queue.filter(q => q.status === "complete").length,
    held: queue.filter(q => q.status === "held").length,
    processing: queue.filter(q => q.status === "processing" || q.status === "categorizing").length,
    queued: queue.filter(q => q.status === "queued").length,
    failed: queue.filter(q => q.status === "failed").length,
    totalTx: queue.reduce((s, q) => s + (q.txCount || 0), 0),
  };

  const hasHeld = stats.held > 0;
  // Owner live defect 2026-11-27: statuses come only from each item's actual result (uploadStatus.ts).
  const uploadCounts = countUploads(queue);
  const byteStatus = byteStatusLine(uploadCounts);
  const tagStatus = tagStatusLine(uploadCounts, batchSummary);
  const primeStatus = primeStatusLine(uploadCounts, batchSummary);

  return (
    <>
      <link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap" rel="stylesheet" />

      {/* First-time welcome — fires only if URL has ?welcome=1 and user hasn't seen it before */}
      <PrimeWelcomeModal userName={(session?.user?.user_metadata as any)?.display_name || (session?.user?.user_metadata as any)?.full_name?.split(' ')[0] || undefined} />

      {/* Orphaned upload recovery dialog */}
      {recoveryDialog && createPortal(
        <>
          <div onClick={() => { if (!recoveryBusy) { setRecoveryDialog(null); } }} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.6)', backdropFilter: 'blur(4px)', zIndex: 80 }} />
          <div style={{
            position: 'fixed', top: '50%', left: '50%', transform: 'translate(-50%, -50%)',
            width: 420, maxWidth: 'calc(100vw - 32px)', zIndex: 81,
            background: T.surface, border: `1px solid ${T.border}`, borderRadius: 20,
            padding: '28px 28px 24px', fontFamily: "'Plus Jakarta Sans', sans-serif",
            boxShadow: '0 24px 64px rgba(0,0,0,0.5)',
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16 }}>
              <div style={{ width: 32, height: 32, borderRadius: '50%', background: `${T.amber}18`, border: `1.5px solid ${T.amber}40`, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 14, fontWeight: 700, color: T.amber }}>B</div>
              <div style={{ fontSize: 16, fontWeight: 800, color: T.text }}>This statement didn't finish importing</div>
            </div>
            <p style={{ fontSize: 13, color: T.muted, lineHeight: 1.6, margin: '0 0 8px' }}>
              We found an earlier upload of <strong style={{ color: T.text }}>{recoveryDialog.fileName}</strong> that never finished processing.
            </p>
            <p style={{ fontSize: 12, color: T.dim, lineHeight: 1.5, margin: '0 0 8px' }}>
              No transactions were imported from it. You can resume where it left off or start fresh.
            </p>
            <p style={{ fontSize: 12, color: T.dim, lineHeight: 1.5, margin: '0 0 20px' }}>
              Starting fresh removes the earlier upload from your account. Its extracted text stays stored for now, until full deletion is available.
            </p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {recoveryDialog.importStatus !== 'failed' && recoveryDialog.importStatus !== 'error' && (
              <button
                onClick={handleResumeImport}
                disabled={recoveryBusy}
                style={{
                  padding: '12px 20px', borderRadius: 12, fontSize: 13, fontWeight: 700,
                  background: recoveryBusy ? T.dim : `linear-gradient(135deg, ${T.accent}, #a08030)`,
                  border: 'none', color: recoveryBusy ? T.muted : T.bg, cursor: recoveryBusy ? 'not-allowed' : 'pointer',
                  boxShadow: recoveryBusy ? 'none' : `0 4px 16px ${T.accent}35`,
                }}
              >
                {recoveryBusy ? 'Processing\u2026' : recoveryDialog.importStatus === 'parsed_unreconciled' ? 'Review Statement' : recoveryDialog.importStatus === 'parsed' ? 'Commit Now' : 'Resume Import'}
              </button>
              )}
              <button
                onClick={handleDeleteAndReupload}
                disabled={recoveryBusy}
                style={{
                  padding: '12px 20px', borderRadius: 12, fontSize: 13, fontWeight: 600,
                  background: T.bg, border: `1px solid ${T.border}`, color: recoveryStep ? T.text : T.muted,
                  cursor: recoveryBusy ? 'not-allowed' : 'pointer', opacity: recoveryBusy && !recoveryStep ? 0.5 : 1,
                }}
              >
                {recoveryStep || 'Remove this upload and try again'}
              </button>
              <button
                onClick={() => { if (!recoveryBusy) setRecoveryDialog(null); }}
                disabled={recoveryBusy}
                style={{
                  padding: '8px 20px', borderRadius: 12, fontSize: 12, fontWeight: 500,
                  background: 'transparent', border: 'none', color: T.dim,
                  cursor: recoveryBusy ? 'not-allowed' : 'pointer',
                }}
              >
                Keep Existing
              </button>
            </div>
          </div>
        </>,
        document.body
      )}

      {/* Statement processing overlay — full screen, cinematic */}
      <StatementProcessingOverlay
        isOpen={overlayOpen}
        statementName={overlayStatementName}
        importResult={overlayImportResult}
        importId={overlayImportId}
        onClose={() => {
          setOverlayOpen(false);
          setOverlayImportResult(null);
        }}
      />
      <div style={{ fontFamily: "'Plus Jakarta Sans'", color: T.text, padding: "28px 36px", paddingBottom: "calc(100px + env(safe-area-inset-bottom, 0px))", maxWidth: 900, margin: "0 auto" }}>
        {/* Header */}
        <Reveal delay={0}>
          <h1 style={{ fontSize: 28, fontWeight: 800, letterSpacing: -0.5, margin: 0, color: "white" }}>Upload</h1>
          <p style={{ fontSize: 13, color: T.muted, marginTop: 4, marginBottom: 16 }}>Byte processes statements and receipts automatically.</p>
          <div style={{ display: 'flex', gap: 8, marginBottom: 20 }}>
            {[{ id: 'statement' as const, label: '\uD83D\uDCC4 Statements', desc: 'Bank & credit card statements' }, { id: 'receipt' as const, label: '\uD83E\uDDFE Receipts', desc: 'Proof of purchase documents' }].map(tab => (
              <button key={tab.id} onClick={() => setUploadMode(tab.id)} style={{ flex: 1, padding: '12px 16px', borderRadius: 12, cursor: 'pointer', textAlign: 'left' as const, background: uploadMode === tab.id ? `${T.accent}12` : T.surface, border: `1px solid ${uploadMode === tab.id ? T.accent : T.border}`, color: uploadMode === tab.id ? T.accent : T.muted, fontSize: 13, fontWeight: 700, fontFamily: 'inherit' }}>
                <div>{tab.label}</div>
                <div style={{ fontSize: 11, fontWeight: 400, marginTop: 2, color: uploadMode === tab.id ? T.accent : T.dim }}>{tab.desc}</div>
              </button>
            ))}
          </div>
        </Reveal>

        {uploadMode === 'statement' && (<>
        {/* Byte intro */}
        <Reveal delay={100}>
          <div style={{ display: "flex", gap: 10, padding: "14px 18px", borderRadius: 14, background: `${T.green}06`, border: `1px solid ${T.green}15`, marginBottom: 24 }}>
            <div style={{ width: 28, height: 28, borderRadius: "50%", flexShrink: 0, background: `${T.green}20`, border: `1.5px solid ${T.green}44`, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 11, fontWeight: 700, color: T.green }}>B</div>
            <div style={{ flex: 1, fontSize: 12.5, color: T.muted, lineHeight: 1.5 }}>
              {typed}<span style={{ opacity: !typeDone ? 1 : 0, color: T.green }}>{"\u2588"}</span>
            </div>
          </div>
        </Reveal>

        {/* Drop zone */}
        <Reveal delay={200}>
          <div
            onClick={() => fileRef.current?.click()}
            onDragEnter={(e) => { e.preventDefault(); dragCount.current++; setDragOver(true); }}
            onDragLeave={(e) => { e.preventDefault(); dragCount.current--; if (dragCount.current <= 0) { dragCount.current = 0; setDragOver(false); } }}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => { e.preventDefault(); dragCount.current = 0; setDragOver(false); addFiles(e.dataTransfer.files); }}
            style={{
              border: `2px dashed ${dragOver ? T.green : "rgba(52,211,153,0.3)"}`,
              borderRadius: 20, padding: "48px 24px", textAlign: "center", cursor: "pointer",
              background: dragOver ? "rgba(52,211,153,0.08)" : "rgba(52,211,153,0.04)",
              transition: "all 0.2s", marginBottom: 24,
              boxShadow: dragOver ? `0 8px 32px ${T.green}10` : "none",
            }}
          >
            <div style={{ fontSize: 36, marginBottom: 12 }}>{"\uD83D\uDCC4"}</div>
            <div style={{ fontSize: 18, fontWeight: 700, color: T.text, marginBottom: 6 }}>Drop statements here</div>
            <div style={{ fontSize: 13, color: T.muted, marginBottom: 8 }}>or click to browse</div>
            <div style={{ fontSize: 11, color: T.dim }}>PDF, CSV, JPG, PNG — add as many as you want</div>
            <div style={{ fontSize: 10.5, color: T.dim, marginTop: 8, opacity: 0.8 }}>
              Tip: <kbd style={{ padding: "1px 6px", borderRadius: 4, background: T.surface, border: `1px solid ${T.border}`, fontFamily: "inherit", fontSize: 10 }}>Ctrl+V</kbd> to paste a screenshot or copied file
            </div>
          </div>
          <UploadPrivacyNotice />
          <input ref={fileRef} type="file" accept={ACCEPT} multiple style={{ display: "none" }}
            onChange={(e) => { if (e.target.files) addFiles(e.target.files); e.target.value = ""; }} />
          <input ref={cameraRef} type="file" accept="image/*" capture="environment" style={{ display: "none" }}
            onChange={(e) => { if (e.target.files) addFiles(e.target.files); e.target.value = ""; }} />
          <button onClick={() => cameraRef.current?.click()} style={{
            padding: "12px 24px", borderRadius: 12, fontSize: 13, fontWeight: 600,
            background: T.surface, border: `1px solid ${T.border}`, color: T.muted,
            cursor: "pointer", display: "flex", alignItems: "center", gap: 8,
            minHeight: 44, margin: "20px auto 0",
          }}><Camera style={{ width: 16, height: 16 }} aria-hidden="true" /> Take photo of receipt</button>
        </Reveal>

        {/* Queue controls - RECEIPT-SPACING: its own section, clearly below the upload area */}
        {queue.length > 0 && (
          <Reveal delay={0}>
            <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 12, marginTop: 28, paddingTop: 20, borderTop: `1px solid ${T.border}`, marginBottom: 16 }}>
              <div style={{ fontSize: 12, color: T.dim }}>
                {stats.total} file{stats.total !== 1 ? "s" : ""} {"\u2022"} {stats.complete} complete {"\u2022"} {stats.processing} processing {"\u2022"} {stats.queued} queued
                {stats.held > 0 && <span style={{ color: T.amber }}> {"\u2022"} {stats.held} held</span>}
                {stats.failed > 0 && <span style={{ color: T.red }}> {"\u2022"} {stats.failed} failed</span>}
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                <button onClick={clearQueued} style={{ padding: "7px 14px", borderRadius: 8, fontSize: 11, fontWeight: 600, background: T.surface, border: `1px solid ${T.border}`, color: T.dim, cursor: "pointer" }}>Clear Queue</button>
                <button onClick={() => fileRef.current?.click()} style={{ padding: "7px 14px", borderRadius: 8, fontSize: 11, fontWeight: 600, background: T.surface, border: `1px solid ${T.border}`, color: T.muted, cursor: "pointer" }}>Add More</button>
                {stats.processing > 0 && !isPaused && (
                  <button onClick={() => { pausedRef.current = true; setIsPaused(true); }} style={{ padding: "7px 14px", borderRadius: 8, fontSize: 11, fontWeight: 700, background: `${T.amber}18`, border: `1px solid ${T.amber}40`, color: T.amber, cursor: "pointer", display: "inline-flex", alignItems: "center", gap: 6, minHeight: 36 }}><Pause style={{ width: 14, height: 14 }} aria-hidden="true" />Pause</button>
                )}
                {isPaused && (
                  <button onClick={() => { pausedRef.current = false; setIsPaused(false); processAll(); }} style={{ padding: "7px 14px", borderRadius: 8, fontSize: 11, fontWeight: 700, background: `${T.green}18`, border: `1px solid ${T.green}40`, color: T.green, cursor: "pointer", display: "inline-flex", alignItems: "center", gap: 6, minHeight: 36 }}><Play style={{ width: 14, height: 14 }} aria-hidden="true" />Resume</button>
                )}
                {stats.processing > 0 && (
                  <button onClick={() => { pausedRef.current = true; setIsPaused(false); setQueue(prev => prev.filter(q => q.status !== "queued")); }} style={{ padding: "7px 14px", borderRadius: 8, fontSize: 11, fontWeight: 700, background: `${T.red}18`, border: `1px solid ${T.red}40`, color: T.red, cursor: "pointer", display: "inline-flex", alignItems: "center", gap: 6, minHeight: 36 }}><XCircle style={{ width: 14, height: 14 }} aria-hidden="true" />Cancel queued</button>
                )}
                {stats.queued > 0 && !isPaused && (
                  <button onClick={processAll} style={{ padding: "7px 18px", borderRadius: 8, fontSize: 12, fontWeight: 700, background: `linear-gradient(135deg, ${T.accent}, #a08030)`, border: "none", color: T.bg, cursor: "pointer", boxShadow: `0 4px 16px ${T.accent}35` }}>Process All {"\u2192"}</button>
                )}
              </div>
            </div>
          </Reveal>
        )}

        {/* Tag sweep suggestion */}
        {sweepSuggestion && sweepSuggestion.confident_count > 0 && (
          <div style={{ margin: '16px 0', padding: 16, borderRadius: 14, background: 'rgba(34,211,238,0.06)', border: '1px solid rgba(34,211,238,0.2)' }}>
            <div style={{ display: 'flex', gap: 10, marginBottom: 12 }}>
              <div style={{ width: 28, height: 28, borderRadius: '50%', background: 'rgba(34,211,238,0.15)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 11, fontWeight: 800, color: '#22d3ee', flexShrink: 0 }}>T</div>
              <div>
                <div style={{ fontSize: 13, fontWeight: 700, color: '#f1f5f9', marginBottom: 4 }}>I scanned your import:</div>
                <div style={{ fontSize: 12, color: '#94a3b8', lineHeight: 1.6 }}>
                  {sweepSuggestion.confident_groups.slice(0, 4).map((g: any) => (
                    <div key={g.merchant_name}>{"\u2713"} {g.merchant_name} x{g.count} {"\u2192"} {g.category}</div>
                  ))}
                  {sweepSuggestion.confident_groups.length > 4 && <div style={{ color: '#475569' }}>+ {sweepSuggestion.confident_groups.length - 4} more</div>}
                  {sweepSuggestion.unsure_count > 0 && <div style={{ marginTop: 4, color: '#64748b' }}>{"\u26A0"} {sweepSuggestion.unsure_count} merchants need your input</div>}
                </div>
              </div>
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <button onClick={async () => {
                try {
                  const token = session?.access_token;
                  if (!token) return;
                  await fetch('/.netlify/functions/tag-action', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
                    body: JSON.stringify({ intent: 'bulk_apply', groups: sweepSuggestion.confident_groups }),
                  });
                  toast.success(`Applied ${sweepSuggestion.confident_count} categorizations`);
                  setSweepSuggestion(null);
                } catch { toast.error('Could not apply'); }
              }} style={{ padding: '8px 18px', borderRadius: 20, fontSize: 12, fontWeight: 700, background: 'rgba(34,211,238,0.15)', border: '1px solid rgba(34,211,238,0.3)', color: '#22d3ee', cursor: 'pointer' }}>
                Apply all {sweepSuggestion.confident_count} {"\u2192"}
              </button>
              <button onClick={() => setSweepSuggestion(null)} style={{ padding: '8px 18px', borderRadius: 20, fontSize: 12, fontWeight: 600, background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.07)', color: '#475569', cursor: 'pointer' }}>Skip</button>
            </div>
          </div>
        )}

        {/* Queue list */}
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {queue.map((item, idx) => (
            <div key={item.id} style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{
              background: T.surface, border: `1px solid ${T.border}`, borderRadius: 14,
              padding: "14px 18px", display: "flex", alignItems: "center", gap: 14,
              transition: "all 0.2s",
              boxShadow: item.status === "processing" ? `0 0 20px ${T.green}10` : item.status === "categorizing" ? `0 0 20px ${T.cyan}10` : "none",
            }}>
              {/* Status icon */}
              <div style={{ width: 36, height: 36, borderRadius: 10, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 14, fontWeight: 700, flexShrink: 0,
                background: item.status === "held" ? `${T.amber}15` : item.status === "complete" ? `${T.green}15` : item.status === "failed" ? `${T.red}15` : item.status === "processing" ? `${T.green}20` : item.status === "categorizing" ? `${T.cyan}20` : `${T.dim}15`,
                color: item.status === "held" ? T.amber : item.status === "complete" ? T.green : item.status === "failed" ? T.red : item.status === "processing" ? T.green : item.status === "categorizing" ? T.cyan : T.dim,
                border: `1.5px solid ${item.status === "held" ? T.amber + "33" : item.status === "complete" ? T.green + "33" : item.status === "failed" ? T.red + "33" : item.status === "processing" ? T.green + "44" : item.status === "categorizing" ? T.cyan + "44" : T.dim + "22"}`,
                ...(item.status === "processing" || item.status === "categorizing" ? { animation: "uploadPulse 1.5s ease-in-out infinite" } : {}),
              }}>
                {item.status === "held" ? "\u26A0" : item.status === "complete" ? "\u2713" : item.status === "failed" ? "\u2717" : item.status === "processing" ? "B" : item.status === "categorizing" ? "T" : `#${idx + 1}`}
              </div>

              {/* File info */}
              <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 4 }}>
                <div style={{ fontSize: 13, fontWeight: 600, color: T.text, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", marginBottom: 2 }}>{item.file.name}</div>
                <div style={{ fontSize: 11, color: T.dim }}>
                  {(item.file.size / 1024).toFixed(0)} KB
                  {item.status === "queued" && ` \u2022 #${queue.filter(q => q.status === "queued").indexOf(item) + 1} in queue`}
                  {item.status === "held" && <span style={{ color: T.amber }}>{` \u2022 \u26A0 Needs review \u2014 doesn\u2019t match bank totals`}</span>}
                  {item.status === "awaiting" && ` \u2022 Waiting for you`}
                  {item.status === "complete" && ` \u2022 ${item.txCount || 0} transactions added`}
                  {item.status === "failed" && ` \u2022 ${item.error || "Failed"}`}
                </div>
                {item.status === "processing" && (
                  <div style={{ fontSize: 11, color: T.dim, marginTop: 2, display: "flex", alignItems: "center", gap: 6 }}>
                    <span style={{ color: T.green, fontWeight: 600 }}>Byte</span>
                    <span>{"\u2192"}</span>
                    <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {item.stepText || "Processing\u2026"}
                    </span>
                    <span style={{ flexShrink: 0, fontVariantNumeric: "tabular-nums" }}>{Math.round(item.progress || 0)}%</span>
                  </div>
                )}
                {item.status === "categorizing" && (
                  <div style={{ fontSize: 11, color: T.dim, marginTop: 2, display: "flex", alignItems: "center", gap: 6 }}>
                    <span style={{ color: T.cyan, fontWeight: 600 }}>Tag</span>
                    <span>{"\u2192"}</span>
                    <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {item.stepText || "Categorizing\u2026"}
                    </span>
                  </div>
                )}
                {(item.status === "processing" || item.status === "categorizing") && (
                  <div style={{ width: "100%", height: 3, borderRadius: 2, background: `${T.dim}22`, marginTop: 6, overflow: "hidden" }}>
                    <div style={{ height: "100%", borderRadius: 2, background: item.status === "categorizing" ? T.cyan : T.green, width: `${Math.round(item.progress || 0)}%`, transition: "width 0.5s ease" }} />
                  </div>
                )}
              </div>

              {/* Actions */}
              {item.status === "queued" && <button onClick={() => removeItem(item.id)} style={{ fontSize: 11, color: T.dim, background: "none", border: "none", cursor: "pointer" }}>Remove</button>}
              {item.status === "held" && <button onClick={() => {
                if (item.importId) navigate(`/dashboard/review?import_id=${item.importId}`);
              }} style={{ fontSize: 11, fontWeight: 600, color: T.amber, background: "none", border: "none", cursor: "pointer" }}>Review {"\u2192"}</button>}
              {item.status === "complete" && <button onClick={() => {
                // Prefer specific import_id scoping + auto-open Tag. Falls back to
                // issuer-wide filter if import_id wasn't captured (e.g. pipeline returned
                // empty importId and backend poll also missed it).
                console.log('[UploadV2] [DIAG] View button clicked (per-row):', { itemId: item.id, importId: item.importId, hasImportId: !!item.importId, status: item.status, fileName: item.file.name });
                if (item.importId) {
                  const url = `/dashboard/transactions?import_id=${item.importId}&openTag=1`;
                  console.log('[UploadV2] [DIAG] navigate target:', url);
                  navigate(url);
                } else {
                  const iss = detectIssuer(item.file.name);
                  const url = iss !== 'Unknown' ? `/dashboard/transactions?from=upload&issuer=${encodeURIComponent(iss)}` : "/dashboard/transactions?from=upload";
                  console.log('[UploadV2] [DIAG] navigate target (fallback):', url);
                  navigate(url);
                }
              }} style={{ fontSize: 11, fontWeight: 600, color: T.green, background: "none", border: "none", cursor: "pointer" }}>View {"\u2192"}</button>}
              {item.status === "failed" && <button onClick={() => retryItem(item.id)} style={{ fontSize: 11, fontWeight: 600, color: T.accent, background: "none", border: "none", cursor: "pointer" }}>Retry</button>}
            </div>
            {(item.status === "awaiting" || item.status === "complete") && (item.importIds || []).map(importId => (
              <ImportApprovalCard
                key={importId}
                importId={importId}
                title={item.file.name}
                reviewHref={`/dashboard/review?import_id=${importId}`}
                onUploadAgain={() => fileRef.current?.click()}
                onImported={(id, count) => onCardImported(item.id, id, count)}
                onTagSettled={(id, finished) => onCardTag(item.id, id, finished)}
              />
            ))}
            </div>
          ))}
        </div>

        {/* Agent status strip */}
        {queue.length > 0 && (
          <div style={{ display: "flex", gap: 12, marginTop: 24, padding: "14px 18px", borderRadius: 14, background: T.surface, border: `1px solid ${T.border}` }}>
            {[
              { letter: "B", name: "Byte", color: T.green, status: byteStatus },
              { letter: "T", name: "Tag", color: T.cyan, status: tagStatus },
              { letter: "\u2655", name: "Prime", color: T.accent, status: primeStatus },
            ].map(a => (
              <div key={a.name} style={{ flex: 1, display: "flex", alignItems: "center", gap: 8 }}>
                <div style={{ width: 24, height: 24, borderRadius: "50%", background: `${a.color}20`, border: `1.5px solid ${a.color}33`, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 10, fontWeight: 700, color: a.color }}>{a.letter}</div>
                <div>
                  <div style={{ fontSize: 11, fontWeight: 700, color: a.color }}>{a.name}</div>
                  <div style={{ fontSize: 10, color: T.dim }}>{a.status}</div>
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Completion summary */}
        {allDone && queue.every(q => q.status !== "awaiting") && (stats.complete > 0 || stats.held > 0) && (
          <Reveal delay={0}>
            <div style={{ marginTop: 24, padding: "24px", borderRadius: 18, background: hasHeld ? `${T.amber}06` : `${T.green}06`, border: `1px solid ${hasHeld ? T.amber : T.green}18` }}>
              <div style={{ fontSize: 16, fontWeight: 800, color: hasHeld ? T.amber : T.green, marginBottom: 8 }}>{hasHeld ? `\u26A0 ${stats.held} statement${stats.held !== 1 ? "s" : ""} need${stats.held === 1 ? "s" : ""} review` : "\u2705 All Done!"}</div>
              <div style={{ fontSize: 13, color: T.muted, marginBottom: 16 }}>
                {stats.complete > 0 && <>{stats.complete} file{stats.complete !== 1 ? "s" : ""} processed {"\u2022"} {stats.totalTx} total transactions extracted</>}
                {stats.held > 0 && <span style={{ color: T.amber }}>{stats.complete > 0 ? " \u2022 " : ""}{stats.held} held for review</span>}
                {stats.failed > 0 && <span style={{ color: T.red }}> {"\u2022"} {stats.failed} failed</span>}
              </div>
              <div style={{ display: "flex", gap: 10 }}>
                <button onClick={() => {
                  // Single file: scope Tag to that specific import for a focused briefing.
                  // Multi-file batch: land on all-transactions but still auto-open Tag so
                  // they see the global category picture without needing to click the bubble.
                  const completed = queue.filter(q => q.status === 'complete');
                  console.log('[UploadV2] [DIAG] View Transactions clicked (banner):', { completedCount: completed.length, firstCompleted: completed[0] ? { id: completed[0].id, importId: completed[0].importId, hasImportId: !!completed[0].importId, fileName: completed[0].file.name } : null });
                  if (completed.length === 1 && completed[0].importId) {
                    navigate(`/dashboard/transactions?import_id=${completed[0].importId}&openTag=1`);
                  } else if (completed.length === 1) {
                    // Fallback: we know the file but not the importId
                    const iss = detectIssuer(completed[0].file.name);
                    navigate(iss !== 'Unknown'
                      ? `/dashboard/transactions?from=upload&issuer=${encodeURIComponent(iss)}&openTag=1`
                      : `/dashboard/transactions?from=upload&openTag=1`);
                  } else {
                    navigate(`/dashboard/transactions?from=upload&openTag=1`);
                  }
                }} style={{ padding: "10px 20px", borderRadius: 10, fontSize: 12.5, fontWeight: 700, background: `linear-gradient(135deg, ${T.accent}, #a08030)`, border: "none", color: T.bg, cursor: "pointer", boxShadow: `0 4px 16px ${T.accent}35` }}>View Transactions</button>
                <button onClick={() => navigate("/dashboard/categories")} style={{ padding: "10px 20px", borderRadius: 10, fontSize: 12.5, fontWeight: 600, background: T.surface, border: `1px solid ${T.border}`, color: T.muted, cursor: "pointer" }}>Review Categories</button>
                <button onClick={() => { setQueue([]); setAllDone(false); }} style={{ padding: "10px 20px", borderRadius: 10, fontSize: 12.5, fontWeight: 600, background: T.surface, border: `1px solid ${T.border}`, color: T.muted, cursor: "pointer" }}>Start New Batch</button>
              </div>
            </div>
          </Reveal>
        )}
      {/* Statements waiting for the customer from earlier visits (shared import approval). */}
      {earlierWaiting.length > 0 && (
        <section aria-label="Waiting for your approval" style={{ marginTop: 28, display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ fontSize: 13, fontWeight: 700, color: T.text }}>Waiting for your approval</div>
          {earlierWaiting.map(w => (
            <ImportApprovalCard
              key={w.importId}
              importId={w.importId}
              title="Uploaded statement"
              reviewHref={`/dashboard/review?import_id=${w.importId}`}
              onUploadAgain={() => fileRef.current?.click()}
              onImported={() => setHistoryRefreshKey(k => k + 1)}
            />
          ))}
        </section>
      )}
      {/* Statement History */}
      <StatementHistory key={historyRefreshKey} />
      </>)}

      {/* ── RECEIPT MODE ── */}
      {uploadMode === 'receipt' && (
        <div>
          <input ref={receiptCameraRef} type="file" accept="image/*" capture="environment" style={{ display: 'none' }} onChange={async e => { if (e.target.files?.[0]) await handleReceiptUpload(e.target.files[0]); e.target.value = ''; }} />
          <input ref={receiptFileRef} type="file" accept="image/*,.pdf" style={{ display: 'none' }} onChange={async e => { if (e.target.files?.[0]) await handleReceiptUpload(e.target.files[0]); e.target.value = ''; }} />
          <div onClick={() => receiptFileRef.current?.click()} style={{ border: `2px dashed ${T.green}44`, borderRadius: 20, padding: '48px 24px', textAlign: 'center' as const, cursor: 'pointer', background: `${T.green}04`, marginBottom: 24 }}>
            <div style={{ fontSize: 36, marginBottom: 12 }}>{'\uD83E\uDDFE'}</div>
            <div style={{ fontSize: 18, fontWeight: 700, color: T.text, marginBottom: 6 }}>Drop receipts here</div>
            <div style={{ fontSize: 13, color: T.muted }}>Photos, PDFs, screenshots - Byte will read them</div>
          </div>
          <button onClick={() => receiptCameraRef.current?.click()} style={{ padding: '12px 24px', borderRadius: 12, fontSize: 13, fontWeight: 600, background: T.surface, border: `1px solid ${T.border}`, color: T.muted, cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 8, margin: '0 auto 24px' }}>{'\uD83D\uDCF7'} Take Photo</button>
          {byteReceiptMsg && (
            <div style={{ display: 'flex', gap: 10, padding: '14px 18px', borderRadius: 14, background: `${T.green}06`, border: `1px solid ${T.green}18`, marginBottom: 20 }}>
              <div style={{ width: 28, height: 28, borderRadius: '50%', background: `${T.green}20`, border: `1px solid ${T.green}30`, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 11, fontWeight: 800, color: T.green, flexShrink: 0 }}>B</div>
              <div style={{ flex: 1, fontSize: 14, color: T.muted, lineHeight: 1.6 }}>
                {byteReceiptMsg.split('**').map((part: string, j: number) => j % 2 === 1 ? <strong key={j} style={{ color: T.green }}>{part}</strong> : <span key={j}>{part}</span>)}
              </div>
            </div>
          )}
          {recentReceipts.length > 0 && (
            <div>
              <div style={{ fontSize: 11, fontWeight: 700, color: T.dim, textTransform: 'uppercase' as const, letterSpacing: '0.1em', marginBottom: 12 }}>Recent Receipts</div>
              {recentReceipts.map(r => (
                <div key={r.id} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '12px 14px', borderRadius: 10, background: T.surface, border: `1px solid ${T.border}`, marginBottom: 6 }}>
                  <span style={{ fontSize: 20 }}>{'\uD83E\uDDFE'}</span>
                  <div style={{ flex: 1 }}>
                    <div style={{ fontSize: 13, fontWeight: 600, color: T.text }}>{r.merchant_name || 'Unknown merchant'}</div>
                    <div style={{ fontSize: 11, color: T.dim }}>{r.amount ? `$${Number(r.amount).toFixed(2)}` : ''}</div>
                  </div>
                  <span style={{ fontSize: 10, fontWeight: 700, padding: '2px 8px', borderRadius: 6, background: r.match_status === 'matched' ? `${T.green}12` : `${T.amber}12`, color: r.match_status === 'matched' ? T.green : T.amber }}>{r.match_status === 'matched' ? '\u2713 Matched' : '\u23F3 Pending'}</span>
                </div>
              ))}
              <button onClick={() => navigate('/dashboard/receipts')} style={{ fontSize: 12, color: T.accent, background: 'none', border: 'none', cursor: 'pointer', marginTop: 8 }}>View all receipts {'\u2192'}</button>
            </div>
          )}
        </div>
      )}

      </div>
      <style>{`@keyframes uploadPulse { 0%,100% { transform: scale(1); } 50% { transform: scale(1.08); } }`}</style>

      {/* Byte floating bubble */}
      {!bytePanelOpen && location.pathname.includes('/upload') && createPortal(
        <AgentFloatingBubble
          letter="B"
          color={BYTE_TEAL}
          label="Ask Byte"
          pulse={stats.processing > 0}
          onClick={() => setBytePanelOpen(true)}
        />,
        document.body
      )}

      {/* Byte's genuine conversation (owner 2026-11-28): replaces the status drawer whose composer only
          logged text to the console. Shared employee chat hook, Prime's chat pieces, Byte's teal. */}
      {bytePanelOpen && <ByteChatPanel onClose={() => setBytePanelOpen(false)} />}
    </>
  );
}


