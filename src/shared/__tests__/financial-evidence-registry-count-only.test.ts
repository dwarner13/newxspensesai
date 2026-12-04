/**
 * Byte Batch 1 (owner GO 2026-12-03): non-financial record tools are admitted as 'count_only' — they may support
 * counts in a Byte reply and are never money evidence (every money path reads only 'engine' / 'single_value').
 */
import { describe, it, expect } from 'vitest';
import { admitToolEvidence } from '../financial-evidence-registry';

describe("registry admission kind 'count_only'", () => {
  it('byte_import_status and statement_coverage → count_only with their payload', () => {
    const data = { imports: [{ transactionsCommitted: 12 }] };
    expect(admitToolEvidence('byte_import_status', data)).toEqual({ admit: 'count_only', payload: data, reason: 'admitted' });
    expect(admitToolEvidence('statement_coverage', { accounts: 1 }).admit).toBe('count_only');
  });

  it('other classes are unchanged (engine / single_value / review / unknown)', () => {
    expect(admitToolEvidence('tag_status', { status: 'ok', needsReviewCount: 12 }).admit).toBeNull(); // review
    expect(admitToolEvidence('no_such_tool', { a: 1 }).admit).toBeNull();
    expect(admitToolEvidence('byte_import_status', null).admit).toBeNull(); // no payload
  });
});
