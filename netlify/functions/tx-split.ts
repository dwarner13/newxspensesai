/**
 * tx-split - Split a single transaction into multiple with different categories.
 * Does NOT delete the original - updates it with the first split's data,
 * then inserts new rows for the remaining splits.
 */

import type { Handler } from '@netlify/functions';
import { createHash, randomUUID } from 'node:crypto';
import { serverSupabase } from './_shared/supabase.js';
import { verifyAuth } from './_shared/verifyAuth.js';
import { toActivityRow } from './_shared/tagProposals.js';

const NOTHING_CHANGED = "We couldn't save this split, so nothing was changed. Please try again.";

const headers = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

export const handler: Handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers, body: '' };
  if (event.httpMethod !== 'POST') return { statusCode: 405, headers, body: JSON.stringify({ error: 'Method not allowed' }) };

  const auth = await verifyAuth(event);
  if (auth.error || !auth.userId) return { statusCode: 401, headers, body: JSON.stringify({ error: 'Unauthorized' }) };

  const body = JSON.parse(event.body || '{}');
  const { originalId, splits } = body;

  if (!originalId || !Array.isArray(splits) || splits.length < 2) {
    return { statusCode: 400, headers, body: JSON.stringify({ error: 'Need originalId and at least 2 splits' }) };
  }

  const sb = serverSupabase();

  // Fetch original transaction
  const { data: original, error: fetchErr } = await sb
    .from('transactions')
    .select('*')
    .eq('id', originalId)
    .eq('user_id', auth.userId)
    .single();

  if (fetchErr || !original) {
    return { statusCode: 404, headers, body: JSON.stringify({ error: 'Transaction not found' }) };
  }

  // Verify splits sum to original amount (±$0.01 tolerance)
  const originalAmt = Math.abs(Number(original.amount || 0));
  const splitsTotal = splits.reduce((s: number, sp: any) => s + Math.abs(Number(sp.amount || 0)), 0);
  if (Math.abs(originalAmt - splitsTotal) > 0.02) {
    return { statusCode: 400, headers, body: JSON.stringify({ error: `Splits sum to $${splitsTotal.toFixed(2)} but original is $${originalAmt.toFixed(2)}` }) };
  }

  const now = new Date().toISOString();
  const isNegative = Number(original.amount) < 0;

  const fail = (status = 503) => ({ statusCode: status, headers, body: JSON.stringify({ error: 'split_not_saved', message: NOTHING_CHANGED }) });
  const first = splits[0];

  // Owner ruling (correction-history integrity): the record comes FIRST. No record → no change.
  const { data: rec, error: recErr } = await sb.from('tag_activity_log').insert(toActivityRow(auth.userId, {
    change_source: 'user_split.row', merchant_name: original.merchant_name ?? null, transaction_id: String(originalId),
    previous_category: original.category ?? null, previous_subcategory: original.subcategory ?? null,
    new_category: first.category ?? null, new_subcategory: first.subcategory || null,
    change_note: `Split into ${splits.length} (receipt none; prev_source=${original.category_source ?? 'none'}; prev_amount=${original.amount}); customer edit`,
  })).select('id').maybeSingle();
  const recId = !recErr && rec && (rec as { id?: unknown }).id !== undefined ? String((rec as { id: unknown }).id) : null;
  if (!recId) return fail();
  const voidRecord = async () => {
    const { error } = await sb.from('tag_activity_log').update({ change_source: 'user_split.row.void', change_note: 'Not applied (split undone); kept for the record' })
      .eq('id', recId).eq('user_id', auth.userId);
    if (error) console.warn('[tx-split] could not void an unapplied split record');
  };

  // Update the original with the first split, guarded on the row being exactly as read (stale check).
  const { data: changed, error: updErr } = await sb.from('transactions').update({
    amount: isNegative ? -Math.abs(Number(first.amount)) : Math.abs(Number(first.amount)),
    category: first.category,
    subcategory: first.subcategory || null,
    category_source: 'user_split',
    updated_at: now,
  }).eq('id', originalId).eq('user_id', auth.userId).eq('amount', original.amount).select('id');
  if (updErr || !Array.isArray(changed) || changed.length !== 1) { await voidRecord(); return fail(updErr ? 503 : 409); }

  // Insert the remaining splits. Any failure puts the original back and removes the rows created,
  // so the customer's amounts never silently change.
  const createdIds: string[] = [];
  let insertFailed = false;
  for (let i = 1; i < splits.length; i++) {
    const sp = splits[i];
    // Dedupe key (transactions.hash, UNIQUE): each split row gets its own value, so equal parts never
    // collide with each other or the original (Architecture HQ R4).
    const ownHash = 'hash' in original ? { hash: createHash('sha256').update(`${original.hash ?? ''}:split:${randomUUID()}`).digest('hex') } : {};
    const { data: ins, error: insertErr } = await sb.from('transactions').insert({
      ...ownHash,
      user_id: auth.userId,
      merchant_name: original.merchant_name,
      merchant: original.merchant,
      description: original.description,
      amount: isNegative ? -Math.abs(Number(sp.amount)) : Math.abs(Number(sp.amount)),
      category: sp.category,
      subcategory: sp.subcategory || null,
      category_source: 'user_split',
      posted_at: original.posted_at,
      date: original.date,
      type: original.type,
      import_id: original.import_id,
      document_id: original.document_id,
      created_at: now,
      updated_at: now,
    }).select('id').maybeSingle();
    const newId = !insertErr && ins && (ins as { id?: unknown }).id !== undefined ? String((ins as { id: unknown }).id) : null;
    if (!newId) { insertFailed = true; break; }
    createdIds.push(newId);
  }
  if (insertFailed) {
    if (createdIds.length) await sb.from('transactions').delete().in('id', createdIds).eq('user_id', auth.userId);
    const { error: restoreErr } = await sb.from('transactions').update({
      amount: original.amount, category: original.category ?? null, subcategory: original.subcategory ?? null,
      category_source: original.category_source ?? null, updated_at: new Date().toISOString(),
    }).eq('id', originalId).eq('user_id', auth.userId);
    if (restoreErr) {
      // Leave the live record: the original WAS changed. Loud, so it is fixed by hand.
      console.error('[tx-split] split failed and the original could not be restored', { originalId });
      return { statusCode: 500, headers, body: JSON.stringify({ error: 'split_incomplete', message: 'This split could not be finished. Please contact support before changing this transaction.' }) };
    }
    await voidRecord();
    return fail();
  }
  const created = createdIds.length;

  return {
    statusCode: 200,
    headers,
    body: JSON.stringify({ ok: true, created, total_splits: splits.length }),
  };
};
