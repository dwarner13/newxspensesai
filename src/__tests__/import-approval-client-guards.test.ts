/**
 * Shared import approval, P2 acceptance (Prime HQ, 2026-11-28): no browser code approves or commits a
 * statement except through the shared client (src/lib/importApproval.ts), and the client's approve /
 * commit calls are reached only from explicit customer actions. A new automatic call anywhere in src/
 * fails this test.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

const SRC = path.resolve(__dirname, '..');
const rel = (f: string) => path.relative(SRC, f).split(path.sep).join('/');

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== '__tests__' && e.name !== 'node_modules') walk(f, out); }
    else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) out.push(f);
  }
  return out;
}
/** Code only: block and line comments removed (a commented-out call or import is not a call). */
const stripComments = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/[^\n]*/g, '$1');
const files = walk(SRC).map(f => ({ path: rel(f), text: stripComments(fs.readFileSync(f, 'utf8')) }));

/** Unrouted legacy files that still contain old calls. They must stay unreachable (C6, retire later). */
const UNREACHABLE_LEGACY = [
  'components/chat/_legacy/ByteDocumentChat.tsx',
  'components/smart-import/ImportList.tsx',
  'components/smart-import/SmartImportUploadStatusPanel.tsx',
  'pages/dashboard/SmartImportAI.tsx',
  // Unrouted test page (its route is commented out in App.tsx); it renders ByteDocumentChat.
  'pages/test/PrimeAITestPage.tsx',
];

describe('approve / commit calls in the browser', () => {
  it('only the shared client calls approve-statement or commit-import', () => {
    const callers = files
      .filter(f => /functions\/(approve-statement|approve-import|commit-import)|\$\{FN\}\/(approve-statement|commit-import)/.test(f.text))
      .map(f => f.path)
      .filter(p => !UNREACHABLE_LEGACY.includes(p));
    expect(callers).toEqual(['lib/importApproval.ts']);
  });

  it('only the shared client sends correction choices, and only the approval card uses it (E5)', () => {
    const endpoint = files.filter(f => /apply-reread-suggestion/.test(f.text)).map(f => f.path);
    expect(endpoint).toEqual(['lib/importApproval.ts']);
    const users = files.filter(f => /\bapplySuggestion\(/.test(f.text)).map(f => f.path).filter(p => p !== 'lib/importApproval.ts');
    expect(users).toEqual(['components/upload/StatementApprovalCard.tsx']);
  });

  it('the date basis is read only from sealed readiness evidence, never the staged-row copy', () => {
    const offenders = files.filter(f => /data_json\??\.dateBasis|\.data_json\[['"]dateBasis['"]\]/.test(f.text)).map(f => f.path);
    expect(offenders).toEqual([]);
  });

  it('nobody calls the legacy approve-import outside unreachable legacy files', () => {
    const callers = files.filter(f => /functions\/approve-import/.test(f.text)).map(f => f.path);
    for (const c of callers) expect(UNREACHABLE_LEGACY).toContain(c);
  });

  it('the unreachable legacy files are imported by no other file', () => {
    for (const legacy of UNREACHABLE_LEGACY) {
      const base = path.basename(legacy).replace(/\.tsx?$/, '');
      const importers = files.filter(f => f.path !== legacy && !UNREACHABLE_LEGACY.includes(f.path)
        && new RegExp(`from ['"][^'"]*/${base}['"]|import\\(['"][^'"]*/${base}['"]\\)`).test(f.text));
      expect(importers.map(f => f.path), legacy).toEqual([]);
    }
  });

  it('the client approve / commit are used only by the card, Review Statement and the customer-confirmed chat batch', () => {
    const users = files
      .filter(f => f.path !== 'lib/importApproval.ts' && /\b(approveStatement|commitApproved)\(/.test(f.text))
      .map(f => f.path).sort();
    expect(users).toEqual([
      'components/chat/UnifiedAssistantChat.tsx',
      'components/upload/StatementApprovalCard.tsx',
      'pages/dashboard/ReviewStatementPage.tsx',
    ]);
  });

  it('each of those runs only from a customer action', () => {
    const card = files.find(f => f.path === 'components/upload/StatementApprovalCard.tsx')!.text;
    expect(card).toMatch(/onClick=\{\(\) => \{ void approve\(\); \}\}/);
    expect(card).toMatch(/onClick=\{\(\) => \{ void commit\(\); \}\}/);
    const review = files.find(f => f.path === 'pages/dashboard/ReviewStatementPage.tsx')!.text;
    expect(review).toMatch(/const handleCommit = useCallback\(async \(\) => \{/);
    expect(review).toMatch(/onClick=\{handleCommit\}/);
    const chat = files.find(f => f.path === 'components/chat/UnifiedAssistantChat.tsx')!.text;
    expect((chat.match(/await approvePrimeBatchImport\(batchKey, importIds\);/g) || []).length).toBe(2);
  });

  it('no browser path auto-commits through sync', () => {
    const offenders = files.filter(f => /autoCommit:\s*true/.test(f.text)).map(f => f.path)
      .filter(p => !p.startsWith('lib/smartImport/') && !UNREACHABLE_LEGACY.includes(p));
    expect(offenders).toEqual([]);
  });
});
