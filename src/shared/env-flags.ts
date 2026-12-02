/**
 * Central environment-flag registry and parser (owner "CONFIGURATION CONSISTENCY" +
 * "CONFIGURATION AND PRIVACY DECISIONS", 2026-11-28).
 *
 * Owner rules:
 *  - "GO for centralized configuration parsing, but preserve current effective behaviour."
 *  - "Do not activate extraction paths merely by changing boolean parsing." (e.g. keep direct PDF
 *    Vision effectively OFF where it is off today: OCR_ENABLE_DIRECT_PDF_VISION=true but the code
 *    has only ever accepted '1').
 *  - "Preserve security-sensitive defaults. Do not accidentally activate deletion, chat documents or
 *    other gated features."
 *
 * So each flag is read EXACTLY as its code read it before this module (the `accepts` / `rejects`
 * literals are an inventory of the code at 2026-11-28, pinned by an AR test that scans the code).
 * Unifying true/1 for a flag is a deliberate, per-flag owner decision recorded here — never a side
 * effect. The health report shows effective state and whether the stored value is a recognised
 * boolean, NEVER the value itself.
 */

export type FlagSide = 'server' | 'client';
export type FlagSensitivity = 'security' | 'extraction' | 'data' | 'feature' | 'debug' | 'runtime';

export type FlagMode =
  /** ON only when the raw value is exactly one of these (exact, case-sensitive — as the code did). */
  | { kind: 'on_when'; accepts: readonly string[] }
  /** ON unless the raw value is exactly one of these (default ON). */
  | { kind: 'on_unless'; rejects: readonly string[] };

export interface FlagSpec {
  name: string;
  side: FlagSide;
  sensitivity: FlagSensitivity;
  mode: FlagMode;
  /** Why the reading is what it is (owner decisions, known live mismatches). */
  note?: string;
  /**
   * The code path this flag controlled has been REMOVED; the variable may still be stored in an environment as an
   * inert leftover (removed later by a separate, owner-approved env tidy-up). It reads OFF for every value.
   */
  retired?: true;
}

const on = (name: string, side: FlagSide, sensitivity: FlagSensitivity, accepts: string[], note?: string): FlagSpec =>
  ({ name, side, sensitivity, mode: { kind: 'on_when', accepts }, note });
const unless0 = (name: string, sensitivity: FlagSensitivity, note?: string): FlagSpec =>
  ({ name, side: 'server', sensitivity, mode: { kind: 'on_unless', rejects: ['0'] }, note });

/** Every boolean flag the code reads, with its exact current reading. Keep alphabetical. */
export const FLAG_REGISTRY: readonly FlagSpec[] = Object.freeze([
  unless0('AGENTS_FORCE_NONSTREAM', 'runtime'),
  on('ALLOW_TEST_RESET', 'server', 'data', ['1'], 'Enables the test-data reset endpoint (deletes uploads) — must never be set in production; never enabled by parsing.'),
  on('ANOMALY_DETECTION', 'server', 'feature', ['true']),
  on('API_KEY_AUTH', 'server', 'security', ['true']),
  on('AUDIT_LOGGING', 'server', 'security', ['true']),
  on('CHAT_DOCUMENT_MODE_ENABLED', 'server', 'security', ['true'], 'Gated: needs owner Gate A/B + activation. Never enabled by parsing.'),
  on('COST_TRACKING', 'server', 'feature', ['true']),
  on('DEBUG_HTTP_BODY', 'server', 'debug', ['true'], 'Security-sensitive: logs request bodies when on.'),
  on('DEBUG_MEMORY_ENDPOINT', 'server', 'security', ['1'], 'Endpoint disabled unless exactly 1 (incident 2026-11).'),
  on('DISABLE_CRYSTAL', 'server', 'feature', ['1', 'true']),
  on('DISABLE_RECURRING', 'server', 'feature', ['1', 'true']),
  on('ENABLE_PDF_EMBEDDED_TEXT', 'server', 'extraction', ['1', 'true']),
  on('ENABLE_PRIME_KERNEL', 'server', 'feature', ['true']),
  on('FIELD_ENCRYPTION', 'server', 'security', ['true']),
  on('IMPORT_TEXT_CORRECTIONS_LIMITED', 'server', 'security', ['1'], 'E5 plan 10.8 Q3 (owner decision pending): when on, rows the customer corrected from the statement text may make a statement LIMITED instead of held. Default OFF; exact 1. Requires the signed decision record (Arch HQ); do not enable before the owner decides Q3.'),
  on('IMPORT_SAME_SOURCE_APPROVAL_TEST', 'server', 'security', ['1'], 'Owner 2026-11-28: same-source reconciliation is for CONTROLLED TESTING only until the production policy is approved. Default OFF; exact 1; never set in production or staging config. Since E4 is required (owner), same-source text can never reach ready, so this flag is effectively inert.'),
  on('KNOWLEDGE_PACKS', 'server', 'feature', ['true']),
  on('MAINTENANCE_MODE', 'server', 'runtime', ['true']),
  on('MFA_REQUIRED', 'server', 'security', ['true']),
  on('NETLIFY', 'server', 'runtime', ['true']),
  on('NETLIFY_DEV', 'server', 'runtime', ['true'], 'Local development only; never set on hosted sites.'),
  on('OCR_AUTO_PURGE_SOURCE', 'server', 'data', ['1'], 'Deletes source files when on — never enabled by parsing (owner: no automatic deletion).'),
  on('OCR_AUTO_PURGE_TEXT', 'server', 'data', ['1'], 'Deletes extracted text when on — never enabled by parsing (owner: no automatic deletion).'),
  on('OCR_DEBUG', 'server', 'debug', ['1', 'true']),
  { ...on('OCR_ENABLE_DIRECT_PDF_VISION', 'server', 'extraction', [], "RETIRED 2026-12-01 (design §9.4, AI Architecture HQ; owner approved): the Google raw-PDF fallback it enabled is removed, so no value turns anything on. Staging still stores 'true' (inert; env tidy-up later, separately approved)."), retired: true },
  on('OCR_ENABLE_SCANNED_PAGE_RETRY', 'server', 'extraction', ['1']),
  on('OCR_PREFER_AI_CREDIT_CARDS', 'server', 'extraction', ['1']),
  on('OCR_PREFER_AI_STATEMENTS', 'server', 'extraction', ['1', 'true']),
  on('OCR_PREFER_VISION_EXTRACTION', 'server', 'extraction', ['1'], "Accepting 'true' would switch providers (A' Claude Vision path) — owner decision, not a parser side effect."),
  on('PDF_EMBEDDED_TEXT_DISABLED', 'server', 'extraction', ['1', 'true']),
  on('PERFORMANCE_MONITORING', 'server', 'feature', ['true']),
  unless0('PRIME_FORCE_NONSTREAM', 'runtime'),
  unless0('PRIME_M1B_INHERIT', 'runtime'),
  on('PRIME_SUMMARY_ALLOW_LLM', 'server', 'feature', ['1']),
  on('QUIET_LOGS', 'server', 'debug', ['true']),
  on('RATE_LIMITING', 'server', 'security', ['true']),
  on('REDIS_ENABLED', 'server', 'runtime', ['true']),
  on('SMART_IMPORT_SYNC_DEBUG', 'server', 'debug', ['1']),
  on('TEAM_COLLABORATION', 'server', 'feature', ['true']),
  on('VITE_ALLOW_DEMO_FALLBACK', 'client', 'security', ['true'], 'Demo fallback: never enabled by parsing.'),
  on('VITE_CLEAR_CHAT_HISTORY_ON_OPEN', 'client', 'data', ['1', 'true']),
  on('VITE_DEBUG_ACTIVITY_FEED', 'client', 'debug', ['true']),
  on('VITE_DEBUG_CHAT', 'client', 'debug', ['1', 'true']),
  on('VITE_DEBUG_PRIME_STATE', 'client', 'debug', ['1', 'true']),
  on('VITE_DEBUG_SCROLL_DIAGNOSTICS', 'client', 'debug', ['true']),
  on('VITE_DEMO_MODE', 'client', 'security', ['true'], 'Demo mode: never enabled by parsing.'),
  on('VITE_DISABLE_AUTO_HANDOFFS', 'client', 'feature', ['true']),
  on('VITE_ENABLE_PRIME_KERNEL', 'client', 'feature', ['true']),
  on('VITE_FORCE_DEMO', 'client', 'security', ['true'], 'Demo mode: never enabled by parsing.'),
  on('VITE_MOBILE_DEBUG', 'client', 'debug', ['true']),
  on('VITE_OCR_DEBUG', 'server', 'debug', ['1', 'true']),
  on('VITE_PRIME_CHAT_REVAMP', 'client', 'feature', ['1']),
  on('VITE_PRIME_CHAT_UI_REFINEMENTS', 'client', 'feature', ['1']),
  on('VITE_PRIME_UPLOAD_IN_CHAT', 'client', 'feature', ['1'], "Owner reports production set to 'true', which this flag reads as OFF."),
  on('VITE_QUIET_MODE', 'server', 'debug', ['1', 'true']),
  on('VITE_SMART_IMPORT_DEMO', 'client', 'security', ['true'], 'Demo mode: never enabled by parsing.'),
  on('VITE_WHEEL_DIAGNOSTICS', 'client', 'debug', ['1']),
  on('VOICE_INTERFACE', 'server', 'feature', ['true']),
]);

const BY_NAME: ReadonlyMap<string, FlagSpec> = new Map(FLAG_REGISTRY.map(f => [f.name, f]));

export function flagSpec(name: string): FlagSpec | undefined {
  return BY_NAME.get(name);
}

/** Evaluate a flag exactly as its code always has. Unknown flags are OFF (fail closed). */
export function readFlag(name: string, env: Record<string, string | undefined> = process.env): boolean {
  const spec = BY_NAME.get(name);
  if (!spec) return false;
  const raw = env[name];
  return spec.mode.kind === 'on_when'
    ? raw !== undefined && spec.mode.accepts.includes(raw)
    : !(raw !== undefined && spec.mode.rejects.includes(raw));
}

/** What a stored value most plausibly MEANS as a boolean (true/1 → on, false/0 → off), ignoring case and spaces. */
export function recognisedBoolean(raw: string | undefined): 'on' | 'off' | 'unset' | 'unrecognised' {
  if (raw === undefined || raw === '') return 'unset';
  const v = raw.trim().toLowerCase();
  if (v === 'true' || v === '1') return 'on';
  if (v === 'false' || v === '0') return 'off';
  return 'unrecognised';
}

export interface FlagHealth {
  name: string;
  side: FlagSide;
  sensitivity: FlagSensitivity;
  /** What the code actually does with the current value. */
  effective: 'on' | 'off';
  /** The stored value's plain meaning — never the value itself. */
  stored: 'on' | 'off' | 'unset' | 'unrecognised';
  /** True when the stored value plainly means one thing but the code reads it as the other. */
  mismatch: boolean;
  note?: string;
}

/**
 * Safe configuration health report: effective state per flag. Contains NO values, so it can never
 * expose a credential (and only boolean flags are listed — keys, URLs and secrets are not flags).
 */
export function configurationHealth(env: Record<string, string | undefined> = process.env): FlagHealth[] {
  return FLAG_REGISTRY.map(spec => {
    const effective = readFlag(spec.name, env) ? 'on' : 'off';
    const stored = recognisedBoolean(env[spec.name]);
    const mismatch =
      (stored === 'on' && effective === 'off') ||
      (stored === 'off' && effective === 'on') ||
      (stored === 'unrecognised');
    return { name: spec.name, side: spec.side, sensitivity: spec.sensitivity, effective, stored, mismatch, ...(spec.note ? { note: spec.note } : {}) };
  });
}
