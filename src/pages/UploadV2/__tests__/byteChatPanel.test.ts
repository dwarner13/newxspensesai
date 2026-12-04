/**
 * Owner 2026-11-28 (direct): the Upload Centre's nonfunctional Byte drawer is replaced by Byte's
 * genuine conversation built from Prime's shared chat pieces, with Byte's teal identity. No second
 * chat, upload or memory system; no fake controls; no unsupported claims.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

// Two tests import the panel module (React and the shared chat graph). On a cold, busy runner that
// first import can exceed the default 5 s per-test timeout, so it is warmed once here with a 60 s
// budget (same pattern as dad8f670, Prime HQ review). The assertions are unchanged.
beforeAll(async () => { await import('../ByteChatPanel'); }, 60_000);

const root = path.resolve(__dirname, '../../../..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');
const panel = read('src/pages/UploadV2/ByteChatPanel.tsx');
const page = read('src/pages/UploadV2/UploadPageV2.tsx');
const composer = read('src/pages/PrimeChatV2/PrimeChatInput.tsx');

describe('Byte chat panel', () => {
  it('uses the shared employee chat hook for byte-docs (no new chat or memory system)', () => {
    expect(panel).toMatch(/useEmployeeChat\("byte-docs", \{ employeeSlug: "byte-docs" \}\)/);
    expect(panel).not.toMatch(/fetch\(/);
  });
  it('uses Prime\'s shared identity, conversation controls, thinking indicator and composer', () => {
    expect(panel).toMatch(/<ChatIdentity/);
    expect(panel).toMatch(/<ConversationControls/);
    expect(panel).toMatch(/<ThinkingIndicator color=\{BYTE_TEAL\} label="Byte is thinking…" \/>/);
    expect(panel).toMatch(/<PrimeChatInput/);
  });
  it('shows the thinking indicator only while a real request is in flight', () => {
    expect(panel).toMatch(/\{isStreaming && lastIsUser && \(/);
  });
  it('uses the shared 17 px desktop / 16 px mobile text, line height and message gap', () => {
    expect(panel).toMatch(/const textPx = chatTextSize\(isMobile\);/);
    expect(panel).not.toMatch(/BYTE_TEXT_PX/);
    expect(panel).toMatch(/lineHeight: CHAT_VISUALS\.lineHeight/);
    expect(panel).toMatch(/gap: CHAT_VISUALS\.messageGap/);
  });
  it('offers only the two questions Byte\'s live tools can answer, on a new conversation only', async () => {
    const { BYTE_STARTER_QUESTIONS } = await import('../ByteChatPanel');
    expect([...BYTE_STARTER_QUESTIONS]).toEqual(['What happened to my last upload?', 'Which statements are waiting for me?']);
    expect(panel).toMatch(/\{chatMsgs\.length === 0 && !isStreaming && \(/);
    expect(panel).toMatch(/onClick=\{\(\) => \{ void sendMessage\(q\); \}\}/);
  });
  it('attaching imports through the shared pipeline only; document discussion stays gated (owner 2026-11-28)', async () => {
    const { ATTACH_TEXT } = await import('../ByteChatPanel');
    expect(panel).toMatch(/showAttachment\s+onFileSelected=\{\(file\) => setPendingFile\(file\)\}/);
    expect(panel).toMatch(/await runSmartImportPipeline\(\{/);
    expect(panel).toMatch(/source: "chat"/);
    expect(panel).not.toMatch(/uploadChatDocument|chat_document/);
    expect(panel).toMatch(/<div aria-disabled="true"/);
    expect(ATTACH_TEXT.askTitle).toMatch(/not available yet/);
    expect(ATTACH_TEXT.importBody).toMatch(/Nothing is added to your account until you approve it\./);
    expect(panel).toMatch(/<ImportApprovalCard key=\{id\} importId=\{id\}/);
  });
  it('the full-screen workspace and the panel are one component and one conversation', () => {
    const ws = read('src/pages/dashboard/SmartImportChatPage.tsx');
    expect(ws).toMatch(/<ByteChatPanel mode="workspace" \/>/);
    expect(ws).not.toMatch(/useUnifiedChatLauncher|openChat\(/);
    expect((panel.match(/useEmployeeChat\("byte-docs"/g) || []).length).toBe(1);
  });
  it('makes no processing claims', () => {
    expect(panel).not.toMatch(/PII|Secured|SOC|encrypt|redact|guarantee/i);
  });
  it('is full screen on iPhone with safe areas', () => {
    expect(panel).toMatch(/height: isMobile \? "100dvh" : "100%"/);
    expect(panel).toMatch(/env\(safe-area-inset-top\)/);
    expect(panel).toMatch(/env\(safe-area-inset-bottom\)/);
  });
});

describe('Upload Centre', () => {
  it('opens Byte\'s genuine conversation; the console-only drawer composer is gone', () => {
    expect(page).toMatch(/\{bytePanelOpen && <ByteChatPanel onClose=\{\(\) => setBytePanelOpen\(false\)\} \/>\}/);
    expect(page).not.toMatch(/\[Byte input\]|Tell Byte something|byteInput/);
    expect(page).not.toMatch(/Import engine/);
  });
});

describe('Prime\'s composer, shared', () => {
  it('keeps Prime\'s defaults and makes no unsupported security claim', () => {
    expect(composer).toMatch(/placeholder = "Ask Prime anything\.\.\."/);
    expect(composer).toMatch(/showAttachment = true/);
    expect(composer).toMatch(/Chat guardrails active/);
    expect(composer).not.toMatch(/Secured &bull;|PII protection active/);
  });
});
