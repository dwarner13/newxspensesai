/**
 * Central env-flag registry (owner CONFIGURATION CONSISTENCY / CONFIGURATION AND PRIVACY DECISIONS,
 * 2026-11-28): preserve current effective behaviour; never activate gated paths by parsing; a test
 * for every supported value; a health report that never exposes values.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import path from 'path';
import { FLAG_REGISTRY, readFlag, recognisedBoolean, configurationHealth, flagSpec } from '../../../../src/shared/env-flags';

const ROOT = path.join(__dirname, '../../../..');
const VALUES: Array<string | undefined> = [undefined, '', '1', 'true', 'TRUE', 'True', ' 1', '1 ', '0', 'false', 'FALSE', 'yes', 'on', 'no'];

describe('registry matches how the code reads every flag (drift guard)', () => {
  const out = execFileSync('git', ['-C', ROOT, 'grep', '-hoE',
    String.raw`(process\.env|import\.meta\.env|\benv)\.[A-Z0-9_]+\s*(===|!==)\s*['"][A-Za-z0-9]+['"]`,
    '--', 'netlify/functions', 'src', ':!**/__tests__/**', ':!**/*.test.ts'], { encoding: 'utf8' });
  const inCode = new Map<string, Set<string>>();
  for (const m of out.matchAll(/\.([A-Z0-9_]+)\s*(?:===|!==)\s*['"]([A-Za-z0-9]+)['"]/g)) {
    // not on/off flags: runtime-mode strings set by the platform
    if (m[1] === 'NODE_ENV' || m[1] === 'CONTEXT') continue;
    if (!inCode.has(m[1])) inCode.set(m[1], new Set());
    inCode.get(m[1])!.add(m[2]);
  }
  it('every flag compared in code is registered', () => {
    const missing = [...inCode.keys()].filter(k => !flagSpec(k)).sort();
    expect(missing).toEqual([]);
  });
  it('each flag accepts (or rejects) exactly the literals its code compares to', () => {
    for (const [name, lits] of inCode) {
      const spec = flagSpec(name);
      if (!spec) continue; // reported by the previous test

      const registered = spec.mode.kind === 'on_when' ? spec.mode.accepts : spec.mode.rejects;
      expect([...registered].sort(), name).toEqual([...lits].sort());
    }
  });
  // Flags read through the registry itself (readFlag('NAME')) count as used too.
  const viaReadFlag = new Set(
    [...execFileSync('git', ['-C', ROOT, 'grep', '-hoE', String.raw`readFlag\('[A-Z0-9_]+'`,
      '--', 'netlify/functions', 'src', ':!**/__tests__/**', ':!**/*.test.ts', ':!src/shared/env-flags.ts'], { encoding: 'utf8' })
      .matchAll(/readFlag\('([A-Z0-9_]+)'/g)].map((m) => m[1]),
  );
  it('no registered flag is unused (keeps the inventory honest)', () => {
    const unused = FLAG_REGISTRY.filter(f => !f.retired).map(f => f.name).filter(n => !inCode.has(n) && !viaReadFlag.has(n)).sort();
    expect(unused).toEqual([]);
  });
  it('a RETIRED flag is read nowhere in the code and reads OFF for every value (design §9.4)', () => {
    for (const f of FLAG_REGISTRY.filter(x => x.retired)) {
      expect(inCode.has(f.name) || viaReadFlag.has(f.name), f.name).toBe(false);
      for (const v of VALUES) expect(readFlag(f.name, v === undefined ? {} : { [f.name]: v }), `${f.name}=${JSON.stringify(v)}`).toBe(false);
    }
    expect(FLAG_REGISTRY.filter(x => x.retired).map(x => x.name)).toEqual(['OCR_ENABLE_DIRECT_PDF_VISION']);
  });
});

describe('every supported value reads exactly as before', () => {
  for (const spec of FLAG_REGISTRY) {
    it(spec.name, () => {
      for (const v of VALUES) {
        const env = v === undefined ? {} : { [spec.name]: v };
        const expected = spec.mode.kind === 'on_when'
          ? v !== undefined && spec.mode.accepts.includes(v)
          : !(v !== undefined && spec.mode.rejects.includes(v));
        expect(readFlag(spec.name, env), `${spec.name}=${JSON.stringify(v)}`).toBe(expected);
      }
    });
  }
  it('unknown flags are off', () => {
    expect(readFlag('SOMETHING_NEW', { SOMETHING_NEW: 'true' })).toBe(false);
  });
});

describe('owner safety rules', () => {
  it("direct PDF Vision stays OFF with staging's stored 'true' (and the mismatch is reported)", () => {
    expect(readFlag('OCR_ENABLE_DIRECT_PDF_VISION', { OCR_ENABLE_DIRECT_PDF_VISION: 'true' })).toBe(false);
    const h = configurationHealth({ OCR_ENABLE_DIRECT_PDF_VISION: 'true' }).find(x => x.name === 'OCR_ENABLE_DIRECT_PDF_VISION')!;
    expect(h).toMatchObject({ effective: 'off', stored: 'on', mismatch: true });
  });
  it("vision-extraction provider path is not switched by 'true'", () => {
    expect(readFlag('OCR_PREFER_VISION_EXTRACTION', { OCR_PREFER_VISION_EXTRACTION: 'true' })).toBe(false);
    expect(readFlag('OCR_PREFER_VISION_EXTRACTION', { OCR_PREFER_VISION_EXTRACTION: '1' })).toBe(true);
  });
  it('gated / deletion / demo features are never activated by an alternative spelling', () => {
    const gated = ['CHAT_DOCUMENT_MODE_ENABLED', 'OCR_AUTO_PURGE_SOURCE', 'OCR_AUTO_PURGE_TEXT', 'DEBUG_MEMORY_ENDPOINT', 'ALLOW_TEST_RESET',
      'VITE_ALLOW_DEMO_FALLBACK', 'VITE_DEMO_MODE', 'VITE_FORCE_DEMO', 'VITE_SMART_IMPORT_DEMO', 'DEBUG_HTTP_BODY'];
    for (const name of gated) {
      const spec = flagSpec(name)!;
      expect(spec, name).toBeDefined();
      for (const v of ['TRUE', 'True', ' 1', 'yes', 'on', 'enabled']) {
        expect(readFlag(name, { [name]: v }), `${name}=${v}`).toBe(false);
      }
      expect(readFlag(name, {}), `${name} unset`).toBe(false);
    }
  });
  it('recognisedBoolean: true/1 and false/0, any case and spacing', () => {
    expect(['1', 'true', ' TRUE '].map(recognisedBoolean)).toEqual(['on', 'on', 'on']);
    expect(['0', 'false', 'False'].map(recognisedBoolean)).toEqual(['off', 'off', 'off']);
    expect([undefined, ''].map(recognisedBoolean)).toEqual(['unset', 'unset']);
    expect(['yes', '| table |'].map(recognisedBoolean)).toEqual(['unrecognised', 'unrecognised']);
  });
});

describe('health report never exposes values', () => {
  it('contains only names, effective state and the stored value\'s meaning', () => {
    const secretish = 'AIzaSyFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE00';
    const env: Record<string, string> = Object.fromEntries(FLAG_REGISTRY.map(f => [f.name, secretish]));
    env.GOOGLE_VISION_API_KEY = secretish;
    const report = configurationHealth(env);
    const json = JSON.stringify(report);
    expect(json).not.toContain(secretish);
    expect(json).not.toContain('GOOGLE_VISION_API_KEY');
    expect(report.every(r => r.stored === 'unrecognised' && r.mismatch)).toBe(true);
    for (const r of report) expect(Object.keys(r).sort()).toEqual(['effective', 'mismatch', 'name', 'sensitivity', 'side', 'stored', ...(r.note ? ['note'] : [])].sort());
  });
});
