/**
 * Customer-local date/time formatting (Byte Batch 1, moved here in Batch 1b so the Byte context block and the
 * byte_import_status tool share ONE formatter). Server functions run in UTC; a customer's dates are always shown in
 * the customer's recorded time zone (profiles.metadata.timezone, else profiles.time_zone — the same order as chat.ts
 * getUserProfile / effectiveTimezone). Without a valid zone the date is labelled UTC, never a raw timestamp.
 */

const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** A valid IANA zone, or null. */
export function validTimeZone(zone: unknown): string | null {
  const z = text(zone);
  if (!z) return null;
  try { new Intl.DateTimeFormat('en-CA', { timeZone: z }).format(new Date(0)); return z; } catch { return null; }
}

/** "Dec 2, 2026, 7:28 p.m." in the customer's zone; "Dec 3, 2026, 2:28 a.m. UTC" when no zone is known. */
export function customerLocalDateTime(iso: unknown, timeZone: string | null): string {
  const s = text(iso);
  const d = s ? new Date(s) : null;
  if (!d || Number.isNaN(d.getTime())) return 'date not recorded';
  const zone = validTimeZone(timeZone);
  const out = new Intl.DateTimeFormat('en-CA', {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true,
    timeZone: zone ?? 'UTC',
  }).format(d);
  return zone ? out : `${out} UTC`;
}

/** Browser side (Byte Batch 2): this device's IANA zone, or null. Sent with chat requests for display only. */
export function browserTimeZone(): string | null {
  try { return validTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone); } catch { return null; }
}

/**
 * Server side (Byte Batch 2; AI Architecture HQ constraints): a client-reported zone is UNTRUSTED. Accept it only as a
 * real IANA zone of sane length; it is used for DISPLAY ONLY when the profile has no zone, never persisted and NEVER
 * used for period boundaries in financial scoping.
 */
export function untrustedClientTimeZone(v: unknown): string | null {
  if (typeof v !== 'string' || v.length === 0 || v.length > 64 || !/^[A-Za-z0-9_+\-/]+$/.test(v)) return null;
  return validTimeZone(v);
}

/** Display zone: the profile's zone first, else a validated client zone, else null (→ dates labelled UTC). */
export function displayTimeZone(profileZone: unknown, clientZone: unknown): string | null {
  return validTimeZone(profileZone) ?? untrustedClientTimeZone(clientZone);
}

/** The customer's zone from a profiles row (metadata.timezone first, then time_zone), validated. */
export function profileTimeZone(profile: { time_zone?: unknown; metadata?: unknown } | null | undefined): string | null {
  if (!profile) return null;
  const md = profile.metadata && typeof profile.metadata === 'object' ? (profile.metadata as Record<string, unknown>) : null;
  return validTimeZone(md?.timezone) ?? validTimeZone(profile.time_zone);
}
