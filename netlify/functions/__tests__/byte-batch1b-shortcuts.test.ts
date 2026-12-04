/**
 * Byte Batch 1b (owner GO 2026-12-04; AI Architecture HQ-approved): Byte no longer takes the legacy deterministic
 * shortcut lanes. Live 2026-12-04: "upload_recall" (receipt fallback) and "statement_inventory" ("4 processed", UTC)
 * answered Byte BEFORE its context block, authoritative tools and the Batch 1 figure guard.
 */
import { describe, it, expect, vi, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { isByteConversationSlug, isPrimeConversationSlug } from '../../../src/shared/conversation-identity';

vi.hoisted(() => {
  process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'test-openai-key';
  process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
  process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || 'test-service-key';
});

const chat = fs.readFileSync(path.resolve(__dirname, '../chat.ts'), 'utf8');

type Detectors = {
  isStatementCountIntent: (m: string) => boolean;
  isLatestStatementDateIntent: (m: string) => boolean;
  isLastUploadRecallIntent: (m: string) => boolean;
  isLastUploadDetailIntent: (m: string) => boolean;
};
let d: Detectors;
beforeAll(async () => { d = (await import('../chat')) as unknown as Detectors; }, 120_000);

describe('the live failures: these questions DID trigger the legacy shortcut detectors', () => {
  // The exact live wording is not in the logs (by design); these carry the same intent the owner described.
  it.each([
    'What is my latest statement? Tell me the file name, the upload date and how many transactions were committed.',
    'Use my last statement — what did it import?',
    'Can you pull up my last upload?',
  ])('upload_recall would fire: %s', (q) => { expect(d.isLastUploadRecallIntent(q)).toBe(true); });

  it.each([
    'How many statements do I have?',
    'What number of uploads have I made?',
  ])('statement_inventory (count) would fire: %s', (q) => { expect(d.isStatementCountIntent(q)).toBe(true); });

  it.each([
    'When was my latest statement?',
    'What is the date of my most recent upload?',
  ])('statement_inventory (latest date) would fire: %s', (q) => { expect(d.isLatestStatementDateIntent(q)).toBe(true); });
});

describe('Batch 1b — Byte skips every legacy shortcut lane (alias-aware), like Prime since A7', () => {
  it.each([
    ['byte-docs', true], ['byte', true], ['Byte', true], ['BYTE-DOCS', true], [' byte-doc ', true],
    ['prime-boss', false], ['tag-ai', false], ['custodian', false], [null, false], ['', false],
  ])('%s → Byte: %s', (slug, want) => { expect(isByteConversationSlug(slug)).toBe(want); });

  it('the skip switch covers Prime OR Byte, on the resolved AND requested slug', () => {
    expect(chat).toContain('const isByteRequest = isByteConversationSlug(finalEmployeeSlug) || isByteConversationSlug(employeeSlug);');
    expect(chat).toContain('const skipPrimeFastLanes = isPrimeBossRequest || isByteRequest;');
    expect(chat).toContain('const isPrimeBossRequest = isPrimeConversationSlug(finalEmployeeSlug) || isPrimeConversationSlug(employeeSlug);'); // A7 unchanged
  });

  it('every legacy shortcut intent is gated by the switch (none can fire for Byte)', () => {
    const start = chat.indexOf('const skipPrimeFastLanes = isPrimeBossRequest || isByteRequest;');
    const end = chat.indexOf("if (primeDecision.lane === 'deterministic') {");
    const region = chat.slice(start, end);
    for (const gate of [
      'const pipelineReuseIntent = (isPrimeSummaryRequest || skipPrimeFastLanes) ? null',
      'const explicitSummaryRecallIntent = (isPrimeSummaryRequest || skipPrimeFastLanes) ? false',
      'const recallLastUploadIntent = (isPrimeSummaryRequest || skipPrimeFastLanes)',
      'const recallLastUploadDetailIntent = (isPrimeSummaryRequest || skipPrimeFastLanes) ? false',
      'const workspaceActivityIntent = (isPrimeSummaryRequest || skipPrimeFastLanes) ? false',
      'const statementBreakdownIntent = (!isPrimeSummaryRequest && !skipPrimeFastLanes)',
      'const merchantNeedleForTurn = (isPrimeSummaryRequest || skipPrimeFastLanes) ? null',
      'if (!forcedPrimeDecision && !isPrimeSummaryRequest && !skipPrimeFastLanes && isPayoffProjectionIntent(masked)',
    ]) expect(region).toContain(gate);
    for (const intent of ['statementCountIntent', 'latestStatementDateIntent', 'statementScopeSelectionIntent', 'statementQaIntent', 'merchantSpendIntent']) {
      const at = region.indexOf(`const ${intent} =`);
      expect(at, intent).toBeGreaterThan(0);
      expect(region.slice(at, at + 260), intent).toContain('!skipPrimeFastLanes');
    }
  });

  it('the Prime gap A7 missed: latestStatementDateIntent is now gated (no longer fires for Prime either)', () => {
    const at = chat.indexOf('const latestStatementDateIntent =');
    expect(chat.slice(at, at + 260)).toMatch(/!isPrimeSummaryRequest &&[\s\S]*!skipPrimeFastLanes &&[\s\S]*isLatestStatementDateIntent\(masked\)/);
  });

  it('other employees keep their lanes (O-7 unchanged)', () => {
    for (const s of ['tag-ai', 'custodian', 'crystal-analytics']) {
      expect(isPrimeConversationSlug(s) || isByteConversationSlug(s)).toBe(false);
    }
  });

  it('every Batch 1 Byte check uses the same alias-aware identity (no literal byte-docs || byte left)', () => {
    expect(chat).not.toMatch(/finalEmployeeSlug === 'byte-docs' \|\| finalEmployeeSlug === 'byte'/);
    expect(chat).toMatch(/if \(isByteConversationSlug\(finalEmployeeSlug\)\) \{\s*\n\s*stream = false;/);          // C1
    expect(chat).toContain("if (!isPrime && (isByteConversationSlug(finalEmployeeSlug)) && assistantContent) {");  // guard
  });
});
