/**
 * GET /.netlify/functions/tag-correction-history?transactionId=<uuid>
 * The customer's correction history for one of THEIR transactions (owner "TAG APPROVAL
 * RECONCILIATION", 2026-11-27). Read-only; verified JWT; the transaction must belong to the caller.
 * Errors are errors (never an empty 200 that looks like "no history").
 */
import type { Handler } from '@netlify/functions';
import { serverSupabase } from './_shared/supabase.js';
import { verifyAuth } from './_shared/verifyAuth.js';
import { getTransactionCorrectionHistory } from './_shared/tagCorrectionHistory.js';

const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const handler: Handler = async (event) => {
  if (event.httpMethod !== 'GET') return { statusCode: 405, headers, body: JSON.stringify({ error: 'Method not allowed' }) };
  const auth = await verifyAuth(event);
  if (auth.error || !auth.userId) return { statusCode: 401, headers, body: JSON.stringify({ error: 'Unauthorized' }) };
  const transactionId = String(event.queryStringParameters?.transactionId ?? '').trim();
  if (!UUID.test(transactionId)) return { statusCode: 400, headers, body: JSON.stringify({ error: 'invalid_transaction_id' }) };
  const sb = serverSupabase();
  try {
    const { data: owned, error: ownErr } = await sb.from('transactions').select('id').eq('id', transactionId).eq('user_id', auth.userId).maybeSingle();
    if (ownErr) return { statusCode: 503, headers, body: JSON.stringify({ error: 'history_unavailable', retryable: true }) };
    if (!owned) return { statusCode: 404, headers, body: JSON.stringify({ error: 'Transaction not found' }) };
    const history = await getTransactionCorrectionHistory(sb as never, auth.userId, transactionId);
    if (!history.complete && history.entries.length === 0) {
      return { statusCode: 503, headers, body: JSON.stringify({ error: 'history_unavailable', retryable: true }) };
    }
    return { statusCode: 200, headers, body: JSON.stringify({ transactionId, ...history }) };
  } catch {
    return { statusCode: 503, headers, body: JSON.stringify({ error: 'history_unavailable', retryable: true }) };
  }
};
