/**
 * Owner "PRIVACY DISCLOSURE APPROVAL" 2026-11-27 (direct). The upload disclosure names the real
 * processors, says the full file is sent and may be processed outside Canada, and makes no provider
 * training / retention / region promises. Customer-reachable pages carry no unsupported privacy or
 * security claims (SOC 2, bank-level, never leaves, never shared, stays private, compliance claims).
 * Legal pages (privacy policy, terms, data processing) are excluded: they await legal review.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
  UPLOAD_PRIVACY_SUMMARY,
  UPLOAD_PRIVACY_DETAILS,
} from '../pages/UploadV2/UploadPrivacyNotice';

const root = path.resolve(__dirname, '../..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

const disclosure = [UPLOAD_PRIVACY_SUMMARY, ...UPLOAD_PRIVACY_DETAILS.map((d) => d.text)].join(' ');

describe('upload privacy disclosure', () => {
  it('names the processors by actual use', () => {
    expect(disclosure).toMatch(/Anthropic \(Claude\)/);
    expect(disclosure).toMatch(/Google Cloud Vision/);
    expect(disclosure).toMatch(/OpenAI/);
  });
  it('says the full file is sent and may be processed outside Canada', () => {
    expect(UPLOAD_PRIVACY_SUMMARY).toMatch(/full file/);
    expect(UPLOAD_PRIVACY_SUMMARY).toMatch(/outside Canada/);
  });
  it('makes no provider training, retention or region promises', () => {
    expect(disclosure).not.toMatch(/train|within 30 days|not stored|doesn't store|stores data in|global/i);
  });
  it('uses none of the banned words', () => {
    expect(disclosure).not.toMatch(/verified|redact|deleted after|never shar|never leaves|SOC ?2/i);
  });
});

describe('Upload page', () => {
  const up = read('src/pages/UploadV2/UploadPageV2.tsx');
  it('shows the privacy disclosure', () => {
    expect(up).toMatch(/import \{ UploadPrivacyNotice \} from "\.\/UploadPrivacyNotice";/);
    expect(up).toMatch(/<UploadPrivacyNotice \/>/);
  });
  it('has no SECURED badge', () => {
    expect(up).not.toMatch(/>SECURED</);
  });
  it('does not call the stuck-upload removal a deletion', () => {
    expect(up).not.toMatch(/Delete & Re-upload|Deleting old upload/);
    expect(up).toMatch(/Remove this upload and try again/);
  });
  it('explains what stays stored after removal (owner 2026-11-27)', () => {
    expect(up).toMatch(/Its extracted text stays stored for now, until full deletion is available\./);
  });
});

describe('Statement history removal wording', () => {
  // History "delete" hard-deletes transactions (snapshotted for Trash), soft-deletes the import and
  // leaves the original file and its text in place (Attachments HQ, 2026-11-27).
  const h = read('src/components/upload/StatementHistory.tsx');
  it('never says the statement is permanently deleted', () => {
    expect(h).not.toMatch(/permanently delete|Delete permanently|delete and re-upload|delete and try again/i);
  });
  it('says the original file is kept and Trash can restore', () => {
    expect(h).toMatch(/restore it later from Trash\. Your original statement file is kept for now\./);
    expect(h).toMatch(/Your original statement file is still kept for now\./);
  });
  it('the duplicate message gives no instruction that does not work', () => {
    expect(read('src/pages/UploadV2/UploadPageV2.tsx')).not.toMatch(/Delete the existing statement from History first/);
  });
});

describe('upload removal and Prime security messages', () => {
  const msgs = read('src/lib/primeSecurityMessages.ts');
  it('claims no cleared data, protection or blocked access', () => {
    expect(msgs).not.toMatch(/cleared extracted data|Sensitive details are protected|Nothing was saved|blocked access|temporary data was cleared/);
  });
  it('callers show the owner-approved line when the original file could not be removed', () => {
    const line = "This upload was removed from your account, but its original file couldn't be removed.";
    const unescape = (s: string) => s.replace(/\\'/g, "'");
    expect(unescape(msgs)).toContain(line);
    for (const p of ['src/pages/UploadV2/UploadPageV2.tsx', 'src/components/chat/ByteUploadPanel.tsx']) {
      const s = unescape(read(p));
      expect(s).toMatch(/original_file === 'removal_failed'/);
      expect(s).toContain(line);
      expect(s).not.toMatch(/queued for deletion/i);
      // No automatic retry exists, so nothing may imply one (AI Architecture HQ, 2026-11-27).
      expect(s).not.toMatch(/be removed yet|recorded it for removal/);
    }
    expect(unescape(msgs)).not.toMatch(/be removed yet|recorded it for removal/);
  });
  it('Byte panel discard does not claim extracted data is removed', () => {
    expect(read('src/components/chat/ByteUploadPanel.tsx')).not.toMatch(/and any extracted data/);
  });
});

const LIVE = [
  'index.html',
  'src/pages/AuthV2/LoginPageV2.tsx',
  'src/pages/SettingsV2/SettingsPageV2.tsx',
  'src/pages/AIEmployees.tsx',
  'src/pages/features/business-intelligence.tsx',
  'src/pages/features/financial-story.tsx',
  'src/pages/features/tax-assistant.tsx',
  'src/pages/features/wellness-studio.tsx',
  'src/pages/features/BusinessExpenseIntelligencePage.tsx',
  'src/components/prime/panels/PrimeTeamStatusPanel.tsx',
];
const BANNED = /SOC ?2|bank[- ]level|never leaves|never shar|stays private|GDPR and CCPA|256-bit|uptime SLA/i;

describe('no unsupported privacy claims on live pages', () => {
  it.each(LIVE)('%s', (p) => {
    expect(read(p)).not.toMatch(BANNED);
  });
});
