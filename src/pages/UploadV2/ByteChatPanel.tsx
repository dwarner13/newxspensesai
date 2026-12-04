/**
 * Byte's conversation as a contextual panel on the Upload Centre.
 *
 * Owner "BYTE CHAT DESIGN DECISIONS" + "BYTE CHAT DESIGN REVIEW" + "BYTE COORDINATION APPROVED"
 * (2026-11-28, direct): replace the Upload Centre's nonfunctional Byte drawer with Byte's genuine
 * conversation, built from Prime's shared chat pieces with Byte's teal identity. No second chat,
 * upload or memory system:
 * - conversation: the shared employee chat hook (useEmployeeChat, 'byte-docs'): the same /chat
 *   endpoint, Byte's existing persona and tools, Byte's saved conversations (restore, history,
 *   New conversation);
 * - header: the universal ChatIdentity + ConversationControls;
 * - thinking: Prime's ThinkingIndicator, only while a real request is in flight;
 * - composer: Prime's composer (PrimeChatInput) with Byte's wording and teal accent.
 * Not here yet, by decision: no attachment button (chat attachments await their own approval) and
 * no processing cards (they need the verification phrases, served per-statement totals and shared
 * hold sentences, queued with the import approval plan). Suggested questions: only the two that
 * Byte's live byte_import_status tool can answer.
 */
import { useEffect, useRef, useState } from "react";
import { useAuth } from "@/contexts/AuthContext";
import { useEmployeeChat } from "@/hooks/useEmployeeChat";
import { ConversationControls, UnsavedReplyNotice } from "@/components/chat/ConversationControls";
import { ChatIdentity } from "@/components/chat/ChatHeader";
import { ThinkingIndicator } from "@/components/chat/ThinkingIndicator";
import { isUnsavedReply } from "@/lib/employeeChat";
import { CHAT_VISUALS, chatTextSize } from "@/lib/chatVisualStandards";
import { PrimeChatInput } from "../PrimeChatV2/PrimeChatInput";
import { useNavigate } from "react-router-dom";
import { runSmartImportPipeline } from "@/lib/smartImport/runSmartImportPipeline";
import { ImportApprovalCard } from "@/components/upload/StatementApprovalCard";
import { UPLOAD_PRIVACY_SUMMARY } from "./UploadPrivacyNotice";

export const BYTE_TEAL = "#2dd4bf";
const T = { bg: "#080f1e", surface: "#0f1729", border: "#1c2a45", text: "#e8ecf4", muted: "#c8d0e0", dim: "#8fa0bd" };

/** Byte's mark: a statement page with a check, in teal. */
export function ByteMark({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
      <path d="M9 4h10l6 6v16a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z" fill="none" stroke={BYTE_TEAL} strokeWidth="2" />
      <path d="M19 4v6h6" fill="none" stroke={BYTE_TEAL} strokeWidth="2" />
      <path d="M11 16h10M11 20h10M11 24h6" stroke={BYTE_TEAL} strokeWidth="2" strokeLinecap="round" />
      <circle cx="23.5" cy="23.5" r="4.5" fill={T.bg} stroke={BYTE_TEAL} strokeWidth="2" />
      <path d="M21.6 23.6l1.4 1.4 2.6-2.8" fill="none" stroke={BYTE_TEAL} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function ByteLogo({ size }: { size: number }) {
  return (
    <span style={{
      width: size, height: size, borderRadius: Math.round(size * 0.3), flexShrink: 0,
      background: `linear-gradient(145deg, ${BYTE_TEAL}52, ${BYTE_TEAL}10)`, border: `1.5px solid ${BYTE_TEAL}99`,
      boxShadow: `0 0 0 3px ${BYTE_TEAL}14, 0 4px 14px ${BYTE_TEAL}2e`,
      display: "flex", alignItems: "center", justifyContent: "center",
    }}>
      <ByteMark size={Math.round(size * 0.72)} />
    </span>
  );
}

/**
 * Suggested questions for a new conversation: only what Byte's live tools can answer from recorded
 * server evidence (Prime HQ c4d59083: byte_import_status + statement_coverage on Byte's live chat).
 * More appear only when their evidence exists (owner: "Keep suggested questions contextual").
 */
export const BYTE_STARTER_QUESTIONS = [
  "What happened to my last upload?",
  "Which statements are waiting for me?",
] as const;

/** Approved Byte Chat V2 attach chooser (mockup): importing and document discussion are separate. */
export const ATTACH_TEXT = {
  title: "What should Byte do with this file?",
  importTitle: "Import this statement",
  importBody: "Byte reads it and prepares the transactions. Nothing is added to your account until you approve it.",
  askTitle: "Just ask about this document · not available yet",
  askBody: "Asking about a document without importing it comes later. Its transactions will never be imported.",
  continue: "Continue",
  cancel: "Cancel",
  reading: "Byte is reading this statement…",
  failed: "Byte couldn't read this file. Try again, or upload it from the Upload page.",
  openWorkspace: "Open full workspace",
} as const;

type ChatStatement = { key: string; fileName: string; status: "reading" | "ready" | "failed"; importIds?: string[] };

interface Props {
  /** Panel: closes it. Workspace: not used (the page stays). */
  onClose?: () => void;
  /** 'panel' (Upload Centre side panel) or 'workspace' (full-screen Byte page); one shared conversation. */
  mode?: "panel" | "workspace";
}

export function ByteChatPanel({ onClose, mode = "panel" }: Props) {
  const workspace = mode === "workspace";
  const navigate = useNavigate();
  const { userId, session } = useAuth();
  // Approved V2: a statement attached in Byte chat goes through the SAME upload pipeline as the Upload
  // Centre and ends at its approval card here. Document discussion stays gated (not offered).
  const [pendingFile, setPendingFile] = useState<File | null>(null);
  const [statements, setStatements] = useState<ChatStatement[]>([]);
  const importFile = async (file: File) => {
    setPendingFile(null);
    if (!userId) return;
    const key = `${Date.now()}-${file.name}`;
    setStatements(prev => [...prev, { key, fileName: file.name, status: "reading" }]);
    try {
      const result = await runSmartImportPipeline({
        userId, file, fileName: file.name, mimeType: file.type || "application/octet-stream", fileSize: file.size,
        source: "chat", authToken: session?.access_token,
      });
      const r = result as { importId?: string; import_id?: string; importIds?: string[] };
      const ids = (Array.isArray(r.importIds) && r.importIds.length > 0 ? r.importIds : [r.importId || r.import_id || ""]).map(String).filter(Boolean);
      setStatements(prev => prev.map(st => st.key === key ? (ids.length > 0 ? { ...st, status: "ready", importIds: ids } : { ...st, status: "failed" }) : st));
    } catch {
      setStatements(prev => prev.map(st => st.key === key ? { ...st, status: "failed" } : st));
    }
  };
  const { messages, sendMessage, isStreaming, sessionId, history, openConversation, startNewConversation } =
    useEmployeeChat("byte-docs", { employeeSlug: "byte-docs" });
  const [open, setOpen] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [isMobile, setIsMobile] = useState(typeof window !== "undefined" && window.innerWidth < 768);

  useEffect(() => { requestAnimationFrame(() => setOpen(true)); }, []);
  useEffect(() => {
    const h = () => setIsMobile(window.innerWidth < 768);
    window.addEventListener("resize", h);
    return () => window.removeEventListener("resize", h);
  }, []);
  useEffect(() => { if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight; }, [messages.length, isStreaming, statements.length, pendingFile]);
  const handleClose = () => { setOpen(false); setTimeout(() => onClose?.(), 300); };
  // Owner "BYTE DESIGN V2 APPROVAL" 2026-11-28: the shared standard for every AI employee,
  // 17 px desktop / 16 px mobile (16 also avoids iOS zoom).
  const textPx = chatTextSize(isMobile);

  const chatMsgs = messages.filter(m => m.role === "user" || (m.role === "assistant" && !m.meta?.isGreeting));
  const lastIsUser = chatMsgs.length > 0 && chatMsgs[chatMsgs.length - 1].role === "user";
  // B4.8: the chat hook adds an empty assistant placeholder as soon as the request starts. While
  // it is still empty and streaming, it shows the thinking indicator (as Prime's chat does), never a
  // blank bubble; the first token replaces the indicator with the reply.
  const lastMsgId = chatMsgs.length > 0 ? chatMsgs[chatMsgs.length - 1].id : null;

  return (
    <>
      {!isMobile && !workspace && (
        <div onClick={handleClose} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.4)", opacity: open ? 1 : 0, transition: "opacity 0.3s", zIndex: 998, backdropFilter: "blur(4px)" }} />
      )}
      <div
        role={workspace ? "region" : "dialog"}
        aria-label="Byte"
        style={workspace ? {
          // Full-screen workspace: the page's main area; full screen on iPhone (dvh follows the keyboard).
          position: "relative", width: "100%", maxWidth: isMobile ? "100%" : 900, margin: "0 auto",
          height: isMobile ? "100dvh" : "calc(100dvh - 120px)", minHeight: 480,
          paddingTop: isMobile ? "env(safe-area-inset-top)" : 0,
          border: isMobile ? "none" : `1px solid ${BYTE_TEAL}33`, borderRadius: isMobile ? 0 : 18,
          background: T.bg, display: "flex", flexDirection: "column", overflow: "hidden",
          fontFamily: "'Plus Jakarta Sans',-apple-system,sans-serif",
        } : {
          position: "fixed", top: 0, bottom: 0, right: 0, left: isMobile ? 0 : "auto",
          width: isMobile ? "100%" : 520,
          // iPhone: full screen; dvh follows the keyboard, safe areas clear the notch and home bar.
          height: isMobile ? "100dvh" : "100%",
          paddingTop: isMobile ? "env(safe-area-inset-top)" : 0,
          borderLeft: isMobile ? "none" : `1px solid ${BYTE_TEAL}33`,
          background: T.bg,
          transform: open ? "translateX(0)" : "translateX(100%)",
          transition: "transform 0.35s cubic-bezier(0.16,1,0.3,1)",
          zIndex: 999, display: "flex", flexDirection: "column", overflow: "hidden",
          fontFamily: "'Plus Jakarta Sans',-apple-system,sans-serif",
        }}
      >
        <div style={{ padding: isMobile ? "10px 8px 10px 14px" : "12px 16px 12px 20px", borderBottom: `1px solid ${T.border}`, display: "flex", alignItems: "center", gap: 10, background: `radial-gradient(120% 140% at 0 0, ${BYTE_TEAL}1f, transparent 55%)` }}>
          <ChatIdentity
            isMobile={isMobile}
            renderLogo={(px) => <ByteLogo size={px} />}
            name="Byte"
            subtitle={isMobile ? undefined : "Statements and documents"}
          />
          {!workspace && !isMobile && (
            <button
              type="button"
              title={ATTACH_TEXT.openWorkspace}
              aria-label={ATTACH_TEXT.openWorkspace}
              onClick={() => { onClose?.(); navigate("/dashboard/smart-import-ai"); }}
              style={{ width: 38, height: 38, borderRadius: 10, border: `1px solid ${T.border}`, background: "transparent", color: T.dim, cursor: "pointer", flexShrink: 0, fontSize: 15 }}
            >⤢</button>
          )}
          <ConversationControls
            employeeName="Byte" accent={BYTE_TEAL} isMobile={isMobile}
            items={history.items} loading={history.loading} currentId={sessionId}
            onLoad={history.load} onOpen={openConversation} onNew={startNewConversation}
            onClose={workspace ? undefined : handleClose}
          />
        </div>

        <div ref={scrollRef} style={{ flex: 1, overflowY: "auto", padding: isMobile ? "16px 12px" : "20px 20px", display: "flex", flexDirection: "column", gap: CHAT_VISUALS.messageGap }}>
          {chatMsgs.length === 0 && (
            <div style={{ display: "flex", gap: 10, alignItems: "flex-start" }}>
              <ByteLogo size={CHAT_VISUALS.messageAvatar} />
              <div style={{ fontSize: textPx, lineHeight: CHAT_VISUALS.lineHeight, color: T.muted, padding: "11px 15px", borderRadius: "14px 14px 14px 4px", background: "rgba(255,255,255,0.04)", border: "1px solid rgba(255,255,255,0.06)" }}>
                Hi, I&apos;m Byte. Ask me about the statements you&apos;ve uploaded.
              </div>
            </div>
          )}
          {chatMsgs.length === 0 && !isStreaming && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, paddingLeft: CHAT_VISUALS.messageAvatar + 10 }}>
              {BYTE_STARTER_QUESTIONS.map(q => (
                <button
                  key={q}
                  type="button"
                  onClick={() => { void sendMessage(q); }}
                  style={{
                    fontSize: Math.min(textPx, 15), padding: "8px 14px", minHeight: CHAT_VISUALS.touchTarget,
                    borderRadius: 999, border: `1px solid ${BYTE_TEAL}59`, background: "transparent",
                    color: BYTE_TEAL, cursor: "pointer", fontFamily: "inherit",
                  }}
                >{q}</button>
              ))}
            </div>
          )}
          {chatMsgs.map(m => {
            const isThinking = isStreaming && m.role === "assistant" && m.id === lastMsgId && (m.content || "").trim() === "";
            return (
            <div key={m.id} style={{ display: "flex", gap: 10, alignItems: "flex-start", justifyContent: m.role === "user" ? "flex-end" : "flex-start" }}>
              {m.role === "assistant" && <ByteLogo size={CHAT_VISUALS.messageAvatar} />}
              <div style={{ maxWidth: "85%" }}>
                {isThinking ? (
                  <div style={{ paddingTop: 8 }}>
                    <ThinkingIndicator color={BYTE_TEAL} label="Byte is thinking…" />
                  </div>
                ) : (
                <div style={{
                  padding: "11px 15px", fontSize: textPx, lineHeight: CHAT_VISUALS.lineHeight, color: T.text,
                  whiteSpace: "pre-wrap", overflowWrap: "break-word",
                  borderRadius: m.role === "user" ? "14px 14px 4px 14px" : "14px 14px 14px 4px",
                  background: m.role === "user" ? `${BYTE_TEAL}26` : "rgba(255,255,255,0.04)",
                  border: `1px solid ${m.role === "user" ? `${BYTE_TEAL}47` : "rgba(255,255,255,0.06)"}`,
                }}>{m.content}</div>
                )}
                {!isThinking && isUnsavedReply(m) && <UnsavedReplyNotice />}
              </div>
            </div>
            );
          })}
          {statements.map(st => (
            <div key={st.key} style={{ display: "flex", flexDirection: "column", gap: 8, paddingLeft: isMobile ? 0 : CHAT_VISUALS.messageAvatar + 10 }}>
              {st.status === "reading" && <ThinkingIndicator color={BYTE_TEAL} label={ATTACH_TEXT.reading} />}
              {st.status === "failed" && <div role="alert" style={{ fontSize: 14, color: "#fbbf24" }}>{st.fileName}: {ATTACH_TEXT.failed}</div>}
              {st.status === "ready" && (st.importIds || []).map(id => (
                <ImportApprovalCard key={id} importId={id} title={st.fileName} reviewHref={`/dashboard/review?import_id=${id}`} />
              ))}
            </div>
          ))}
          {isStreaming && lastIsUser && (
            <div style={{ paddingLeft: CHAT_VISUALS.messageAvatar + 10 }}>
              <ThinkingIndicator color={BYTE_TEAL} label="Byte is thinking…" />
            </div>
          )}
        </div>

        {pendingFile && (
          <div role="dialog" aria-label={ATTACH_TEXT.title} style={{ borderTop: `1px solid ${T.border}`, padding: "14px 16px", background: T.surface }}>
            <div style={{ fontSize: 15, fontWeight: 700, color: T.text }}>{ATTACH_TEXT.title}</div>
            <div style={{ fontSize: 12.5, color: T.dim, marginTop: 2 }}>{pendingFile.name}</div>
            <div style={{ border: `1px solid ${BYTE_TEAL}`, background: `${BYTE_TEAL}1f`, borderRadius: 12, padding: 12, marginTop: 10 }}>
              <div style={{ fontSize: 14.5, fontWeight: 700, color: T.text }}>{ATTACH_TEXT.importTitle}</div>
              <div style={{ fontSize: 13, color: T.muted }}>{ATTACH_TEXT.importBody}</div>
            </div>
            <div aria-disabled="true" style={{ border: `1px solid ${T.border}`, borderRadius: 12, padding: 12, marginTop: 8, opacity: 0.55 }}>
              <div style={{ fontSize: 14.5, fontWeight: 700, color: T.text }}>{ATTACH_TEXT.askTitle}</div>
              <div style={{ fontSize: 13, color: T.muted }}>{ATTACH_TEXT.askBody}</div>
            </div>
            <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
              <button type="button" onClick={() => { void importFile(pendingFile); }} style={{ fontSize: 14, fontWeight: 700, padding: "9px 16px", minHeight: 44, borderRadius: 10, border: "none", background: BYTE_TEAL, color: "#04201c", cursor: "pointer", fontFamily: "inherit" }}>{ATTACH_TEXT.continue}</button>
              <button type="button" onClick={() => setPendingFile(null)} style={{ fontSize: 14, fontWeight: 700, padding: "9px 16px", minHeight: 44, borderRadius: 10, border: `1px solid ${T.border}`, background: "transparent", color: T.text, cursor: "pointer", fontFamily: "inherit" }}>{ATTACH_TEXT.cancel}</button>
            </div>
            <div style={{ fontSize: 12, color: T.dim, marginTop: 10, lineHeight: 1.5 }}>{UPLOAD_PRIVACY_SUMMARY}</div>
          </div>
        )}

        <div style={{ padding: isMobile ? "8px 10px" : "10px 16px 14px", paddingBottom: isMobile ? "calc(8px + env(safe-area-inset-bottom))" : 14, borderTop: `1px solid ${T.border}`, flexShrink: 0 }}>
          <PrimeChatInput
            onSend={(text) => { void sendMessage(text); }}
            userId={userId}
            sessionId={sessionId}
            placeholder="Ask Byte about your statements…"
            ariaLabel="Message Byte"
            accent={[BYTE_TEAL, "#0d9488"]}
            showAttachment
            onFileSelected={(file) => setPendingFile(file)}
          />
        </div>
      </div>
    </>
  );
}

export default ByteChatPanel;
