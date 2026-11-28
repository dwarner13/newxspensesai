/**
 * Upload privacy disclosure (owner-approved 2026-11-27, "OWNER - PRIVACY DISCLOSURE APPROVAL").
 * Facts: Attachments HQ, PRIVACY_DISCLOSURE_FACTS_FOR_UIUX.md (release line 1cc55958).
 *
 * Rules for this wording:
 * - Name Anthropic, Google Cloud Vision and OpenAI by actual use; full-file processing; possibly
 *   outside Canada.
 * - No provider training, retention or region promises until agreements and settings are verified.
 * - Independent of the production extraction setting (no PDF-versus-image detail until production
 *   is verified).
 * - Never: verified, redaction, deleted after 72 hours, never shared, never leaves, SOC 2.
 */

export const UPLOAD_PRIVACY_SUMMARY =
  'Byte sends your statement to outside AI services to read it: Anthropic (Claude), Google Cloud Vision and, in some cases, OpenAI. The full file goes as uploaded, including your name and account numbers. They may process it outside Canada.';

export const UPLOAD_PRIVACY_LINK = 'How your statement is handled';

export const UPLOAD_PRIVACY_DETAILS: ReadonlyArray<{ label: string; text: string }> = [
  {
    label: 'Who reads it',
    text: 'Byte uses Anthropic (Claude) and Google Cloud Vision to read your statements. OpenAI is used in some cases, for example as a backup reader or when you share an image with Byte in chat.',
  },
  {
    label: 'What they receive',
    text: 'The whole file as you uploaded it, including names, account numbers, addresses and every transaction. Masking applies to chat messages, not to the statement file.',
  },
  {
    label: 'Where',
    text: 'These services may process your statement outside Canada, including in the United States, where it may be accessible to foreign authorities under local laws.',
  },
  {
    label: 'What XspensesAI keeps',
    text: "We currently keep your original statement and its extracted text. Automatic deletion isn't switched on yet, and you can't delete them from Settings yet.",
  },
];

const C = { text: '#f0f4ff', body: '#dde4f0', dim: '#b8c4d8', border: '#1e2d4a', surface: '#111a2e', green: '#34d399' };

export function UploadPrivacyNotice() {
  return (
    <section
      aria-label="How your statement is processed"
      style={{
        border: `1px solid ${C.border}`, borderRadius: 14, background: C.surface,
        padding: '12px 16px', marginBottom: 24, textAlign: 'left',
      }}
    >
      <p style={{ fontSize: 13, lineHeight: 1.5, color: C.body, margin: 0 }}>{UPLOAD_PRIVACY_SUMMARY}</p>
      <details style={{ marginTop: 8 }}>
        <summary style={{ fontSize: 13, fontWeight: 600, color: C.green, cursor: 'pointer' }}>{UPLOAD_PRIVACY_LINK}</summary>
        <dl style={{ margin: '10px 0 0' }}>
          {UPLOAD_PRIVACY_DETAILS.map((d) => (
            <div key={d.label} style={{ marginBottom: 8 }}>
              <dt style={{ fontSize: 12, fontWeight: 700, color: C.text }}>{d.label}</dt>
              <dd style={{ fontSize: 12, lineHeight: 1.5, color: C.dim, margin: '2px 0 0' }}>{d.text}</dd>
            </div>
          ))}
        </dl>
      </details>
    </section>
  );
}

export default UploadPrivacyNotice;
