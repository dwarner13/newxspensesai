/**
 * Byte intelligence Batch 1 (owner GO 2026-12-03): the interim figure guard is wired into chat.ts for BYTE only,
 * after the C-1 block and before the reply is saved, and reads this turn's registry-admitted evidence.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const src = fs.readFileSync(path.resolve(__dirname, '../chat.ts'), 'utf8');

describe('Byte Batch 1 — interim guard wiring in chat.ts', () => {
  const MARKER = 'Byte Batch 1 (owner GO 2026-12-03): interim "no unsupported figures" guard';
  const start = src.indexOf(MARKER);
  const block = src.slice(start, start + 2200);

  it('exists once, Byte-only, never for Prime', () => {
    expect(start).toBeGreaterThan(0);
    expect(src.indexOf(MARKER, start + MARKER.length)).toBe(-1);
    expect(src.match(/guardByteFigures\(/g)?.length).toBe(1);
    expect(block).toMatch(/if \(!isPrime && \(isByteConversationSlug\(finalEmployeeSlug\)\) && assistantContent\)/); // Batch 1b alias-aware
  });

  it('runs after the C-1 reply check and before the reply is persisted', () => {
    const c1 = src.indexOf('C-1 (owner GO 2026-11-27): TurnEvidenceLedger reply verifier');
    const persisted = src.indexOf('if (evidenceCheck) assistantMsgMetadata.evidenceCheck = evidenceCheck');
    expect(c1).toBeGreaterThan(0);
    expect(start).toBeGreaterThan(c1);
    expect(persisted).toBeGreaterThan(start);
  });

  it('AI Architecture HQ C1: Byte is forced onto the guarded non-streaming path, unconditionally and after routing', () => {
    const marker = src.indexOf('Byte Batch 1 (owner GO 2026-12-03; AI Architecture HQ C1)');
    const rule = src.slice(marker, marker + 700);
    expect(marker).toBeGreaterThan(0);
    expect(rule).toMatch(/if \(isByteConversationSlug\(finalEmployeeSlug\)\) \{\s*\n\s*stream = false;/); // Batch 1b alias-aware
    expect(rule.slice(rule.indexOf('if (finalEmployeeSlug'))).not.toMatch(/AGENTS_FORCE_NONSTREAM|process\.env/); // not env-revertible
    // after the final routed slug is settled, and before the first place `stream` is read
    expect(marker).toBeGreaterThan(src.indexOf("finalEmployeeSlug = 'prime-boss';"));
    expect(marker).toBeLessThan(src.indexOf("buildGuardrailsStatus(stream ? 'streaming' : 'json')"));
    expect(marker).toBeLessThan(src.indexOf('    if (stream) {'));
  });

  it("reads this turn's admitted evidence (engine, statement records, non-financial record counts) and logs no figures", () => {
    expect(block).toMatch(/engineFigures: turnToolFigures/);
    expect(block).toMatch(/recordFigures: turnRecordFigures/);
    expect(block).toMatch(/recordCounts: turnRecordCounts/);
    // counts enter only through the registry gate (admitToolEvidence → 'count_only'), never from raw data
    expect(src).toMatch(/else if \(ev\.admit === 'count_only'\) \{\s*\n\s*figuresFromToolResult\(ev\.payload, turnRecordCounts\)/);
    const log = block.slice(block.indexOf('[BYTE-GUARD]'), block.indexOf('[BYTE-GUARD]') + 200);
    expect(log).not.toMatch(/assistantContent|byteGuard\.text|masked/);
  });
});
