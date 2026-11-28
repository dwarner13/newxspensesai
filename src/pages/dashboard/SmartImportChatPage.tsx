/**
 * /dashboard/smart-import-ai: Byte's full-screen workspace (owner "BYTE CHAT DESIGN DECISIONS",
 * "BYTE DESIGN V2 APPROVAL" and the 2026-11-28 clarification, direct to UI/UX: "Ensure the full-screen
 * Byte Chat matches our approved V2 mockup … Preserve the full-screen upload entry point.").
 *
 * It replaces the "Upload Through Prime" compatibility page. The same Byte conversation as the Upload
 * Centre panel (shared employee chat hook), at full width; its attach control imports a statement
 * through the same upload pipeline, ending at the approval card in the conversation. No second chat,
 * upload or memory system.
 */
import { DashboardPageShell } from '../../components/layout/DashboardPageShell';
import { useScrollToTop } from '../../hooks/useScrollToTop';
import { ByteChatPanel } from '../UploadV2/ByteChatPanel';

export function SmartImportChatPage() {
  useScrollToTop();
  return (
    <DashboardPageShell
      center={
        <div style={{ padding: 16 }}>
          <ByteChatPanel mode="workspace" />
        </div>
      }
    />
  );
}
