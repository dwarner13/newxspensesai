/**
 * config-health — admin-only configuration health report (owner CONFIGURATION CONSISTENCY,
 * 2026-11-28): "a safe configuration health report showing effective feature states without exposing
 * credentials or secrets."
 *
 * Returns, per boolean flag the code reads: name, side, sensitivity, effective on/off, the stored
 * value's plain meaning (on / off / unset / unrecognised) and whether code and value disagree.
 * It NEVER returns a value, and it lists only registered boolean flags — keys, URLs and other
 * secrets are not flags and are never read here. Requires is_admin, like admin-data.
 * Client (VITE_*) flags show the function environment's value; the deployed browser bundle reflects
 * the value at its last build.
 */
import type { Handler } from '@netlify/functions';
import { serverSupabase } from './_shared/supabase.js';
import { verifyAuth } from './_shared/verifyAuth.js';
import { configurationHealth } from '../../src/shared/env-flags';

const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const respond = (statusCode: number, body: unknown) => ({ statusCode, headers, body: JSON.stringify(body) });

export const handler: Handler = async (event) => {
  if (event.httpMethod !== 'GET' && event.httpMethod !== 'POST') return respond(405, { ok: false, error: 'Method not allowed' });

  const auth = await verifyAuth(event);
  if (!auth.userId) return respond(401, { ok: false, error: 'Unauthorized' });
  const supabase = serverSupabase();
  const { data: profile } = await supabase.from('profiles').select('is_admin').eq('id', auth.userId).single();
  if (!profile?.is_admin) return respond(403, { ok: false, error: 'Forbidden' });

  const flags = configurationHealth(process.env);
  return respond(200, {
    ok: true,
    deployContext: process.env.CONTEXT === 'production' || process.env.CONTEXT === 'deploy-preview' || process.env.CONTEXT === 'branch-deploy' ? process.env.CONTEXT : 'unknown',
    summary: {
      flags: flags.length,
      on: flags.filter(f => f.effective === 'on').length,
      mismatches: flags.filter(f => f.mismatch).map(f => f.name),
    },
    flags,
  });
};
