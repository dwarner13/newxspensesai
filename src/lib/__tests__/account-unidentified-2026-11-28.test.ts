/**
 * Owner 2026-11-28: "Unknown must remain unknown until verified." An account whose bank was not
 * identified is labelled as unidentified, never with a guessed bank name or "Unknown Chequing".
 */
import { describe, it, expect } from 'vitest';
import { groupImportsIntoAccounts } from '../accountGroups';

describe('unidentified account labels', () => {
  it('labels an unknown bank as unidentified, by account type', () => {
    const groups = groupImportsIntoAccounts([
      { id: 'a', status: 'committed', issuer: 'Unknown', file_name: 'statement.pdf' },
      { id: 'b', status: 'committed', issuer: 'Unknown', file_name: 'visa statement.pdf' },
    ] as never);
    const names = groups.map(g => g.name).sort();
    expect(names).toEqual(['Unidentified chequing account', 'Unidentified credit card']);
    expect(names.join(' ')).not.toMatch(/Unknown/);
  });
  it('keeps identified banks unchanged', () => {
    const groups = groupImportsIntoAccounts([{ id: 'c', status: 'committed', issuer: 'RBC', file_name: 'rbc.pdf' }] as never);
    expect(groups.at(0)?.name).toBe('RBC Chequing');
  });
});
