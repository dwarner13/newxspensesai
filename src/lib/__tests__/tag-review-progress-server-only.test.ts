/**
 * Persistent review progress (owner "TAG APPROVAL RECONCILIATION", 2026-11-27): Tag's panel never
 * states progress from a count kept in one browser. Review progress comes from server counts only
 * (the shared review rule; tag-copilot's progress block / tag-inbox), so it is the same on every device.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const panel = readFileSync(resolve(__dirname, '../../components/transactions/TagCopilotPanel.tsx'), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

describe('Tag review progress is server-side only', () => {
  it('no browser-stored visit count / timestamp is read or written', () => {
    expect(panel).not.toMatch(/tag_last_visit_(ts|count)/);
  });
  it('no "N new transactions since …" claim is composed', () => {
    expect(panel).not.toMatch(/new transactions\*\* since/);
    expect(panel).toMatch(/const sinceVisitLine = "";/);
  });
});
