/**
 * Owner GO "SHARED IMPORT APPROVAL", Step 0 (design §8.2 / §8.6): no server path and not the Upload Centre
 * pipeline commits or approves on the customer's behalf. Static guards so the automatic commit cannot quietly
 * come back. Server enforcement (commit-import requires the signed customer approval) is tested in
 * c1c-sync-commit.test.ts.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.resolve(__dirname, '../../..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const code = (rel: string) => read(rel).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('no automatic commit (Step 0)', () => {
  it.each([
    'netlify/functions/smart-import-sync.ts',
    'netlify/functions/fix-post-import.ts',
    'src/lib/smartImport/runSmartImportPipeline.ts',
  ])('%s never calls approve-import / approve-statement / commit-import and never writes approved_at or customerApproval', (rel) => {
    const src = code(rel);
    expect(src).not.toMatch(/functions\/(approve-import|approve-statement|commit-import)/);
    expect(src).not.toMatch(/approved_at\s*:/);
    expect(src).not.toMatch(/customerApproval\s*:/);
  });

  it('sync and the pipeline send autoCommit false', () => {
    expect(code('netlify/functions/smart-import-sync.ts')).toMatch(/const autoCommit: boolean = false;/);
    expect(code('src/lib/smartImport/runSmartImportPipeline.ts')).not.toMatch(/autoCommit:\s*true/);
  });

  it('only approve-statement creates a customerApproval, and only from a user JWT', () => {
    const fnDir = path.join(ROOT, 'netlify/functions');
    const writers = fs.readdirSync(fnDir).filter((f) => f.endsWith('.ts'))
      .filter((f) => /customerApproval:\s*approval/.test(fs.readFileSync(path.join(fnDir, f), 'utf8')));
    expect(writers).toEqual(['approve-statement.ts']);
    expect(read('netlify/functions/approve-statement.ts')).toMatch(/JOB_TOKEN_HEADER[\s\S]*401/);
  });
});
