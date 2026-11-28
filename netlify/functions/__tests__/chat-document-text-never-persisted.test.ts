/**
 * Owner "CONFIGURATION AND PRIVACY DECISIONS" (2026-11-28): "Prevent raw document text from
 * persisting in memory, logs or embeddings." Static guards on the chat.ts side (Prime HQ):
 *  - the customer's saved message is the masked question only, never the appended document context;
 *  - no log statement prints the document context or the combined model message.
 * (Attachments HQ guards the chat-document modules and the 72-hour read limit.)
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const chat = fs.readFileSync(path.join(__dirname, '../chat.ts'), 'utf8');

describe('chat-document text never persisted or logged (chat.ts)', () => {
  it('document context is appended only to the in-memory model message', () => {
    expect(chat).toMatch(/userMessageContent = `\$\{masked\}\$\{attachmentContext\}`;/);
  });
  it('the saved user message is the masked question, never the combined message', () => {
    const inserts = [...chat.matchAll(/from\('chat_messages'\)\.insert\(\{[\s\S]{0,400}?\}\)/g)].map(m => m[0]);
    expect(inserts.length).toBeGreaterThan(0);
    for (const ins of inserts) {
      expect(ins).not.toMatch(/userMessageContent|attachmentContext/);
    }
  });
  it('no console statement prints the document context or the combined message', () => {
    const logs = [...chat.matchAll(/console\.(log|info|warn|error|debug)\(([^;]*)\);/g)].map(m => m[2]);
    for (const l of logs) {
      // allowed: presence and size only — Boolean(x), !!x, x.length, x ? x.length : 0
      const stripped = l
        .replace(/Boolean\((attachmentContext|userMessageContent)\)/g, '')
        .replace(/!!(attachmentContext|userMessageContent)/g, '')
        .replace(/(attachmentContext|userMessageContent)\s*\?\s*\1\.length\s*:\s*0/g, '')
        .replace(/(attachmentContext|userMessageContent)\.length/g, '');
      // a property NAME (e.g. `attachmentContext: Boolean(attachmentContext)`) is fine; a value is not
      expect(stripped, l.slice(0, 120)).not.toMatch(/\b(attachmentContext|userMessageContent)\b(?!\s*:)/);
    }
  });
});
