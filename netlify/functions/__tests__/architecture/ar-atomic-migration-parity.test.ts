/**
 * Architecture HQ R3 (2026-11-28): the atomic migration's database-owned protected list
 * (tch_protected_sources) must equal the app's PROTECTED_SOURCES, so a customer choice protected in the
 * app is protected in the database too. Also pins the migration's own correction sources.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PROTECTED_SOURCES } from '../../../../src/shared/tag-status';

const SQL = readFileSync(resolve(__dirname, '../../../../sql/migrations/20261128_tag_atomic_corrections.sql'), 'utf8');

function arrayOf(fn: string): string[] {
  const m = new RegExp(`function public\\.${fn}\\(\\)[\\s\\S]*?select array\\[([^\\]]*)\\]`).exec(SQL);
  if (!m) throw new Error(`${fn} not found`);
  return m[1].split(',').map(x => x.trim().replace(/^'|'$/g, '')).filter(Boolean);
}

describe('atomic migration ↔ app parity', () => {
  it('tch_protected_sources() equals PROTECTED_SOURCES exactly', () => {
    expect(new Set(arrayOf('tch_protected_sources'))).toEqual(new Set(PROTECTED_SOURCES));
  });
  it('the owner correction sources are exactly the migration change kinds (plus honest unattributed kinds)', () => {
    const m = /change_kind text not null check \(change_kind in \(([^)]*)\)\)/.exec(SQL);
    const kinds = m![1].split(',').map(x => x.trim().replace(/^'|'$/g, ''));
    expect(kinds.sort()).toEqual(['automatic_categorization', 'category_merge', 'customer_correction', 'direct_client', 'direction_correction', 'server_unattributed', 'system', 'tag_approved_proposal', 'undo']);
  });
  it('the caller list can only ADD to the database list (never replace it)', () => {
    expect(SQL).toMatch(/any\(public\.tch_protected_sources\(\) \|\| coalesce\(p_protected_sources, '\{\}'\)\)/);
  });
});
