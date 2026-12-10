/*
 * AI credits. Every account except the admin (ADMIN_EMAIL) has a balance in
 * public.ai_credits, 5 to start; each AI call spends one, and a call that
 * fails gets it back. The balance travels back to the app in the
 * X-AI-Credits response header ("unlimited" or a number).
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const START_CREDITS = 5;
export const MAX_GRANT = 100;

export function adminEmail(env = process.env) {
  return (env.ADMIN_EMAIL || '').trim().toLowerCase();
}

export function isUnlimited(user, env = process.env) {
  const admin = adminEmail(env);
  const email = (user?.email || '').trim().toLowerCase();
  return Boolean(admin && email && email === admin);
}

// Current balance (START_CREDITS before the first spend); null for the admin.
export async function creditBalance(supabase, user) {
  if (isUnlimited(user)) return null;
  const { data, error } = await supabase
    .from('ai_credits').select('balance').eq('user_id', user.id).maybeSingle();
  if (error) throw new Error(`ai_credits: ${error.message}`);
  return data ? data.balance : START_CREDITS;
}

function setHeader(res, balance) {
  res?.setHeader?.('X-AI-Credits', balance === null ? 'unlimited' : String(balance));
}

/*
 * Spend one credit for user before an AI call. Returns
 *   { ok: true, balance, refund }  — call refund() if the AI call fails
 *   { ok: false, balance: 0 }      — none left; answer with noCredits()
 * The admin always gets { ok: true, balance: null }.
 */
export async function chargeCredit(supabase, user, res, log) {
  if (isUnlimited(user)) {
    setHeader(res, null);
    return { ok: true, balance: null, refund: async () => {} };
  }
  const { data, error } = await supabase.rpc('spend_ai_credit', { p_user: user.id });
  if (error) throw new Error(`spend_ai_credit: ${error.message}`);
  if (data < 0) {
    setHeader(res, 0);
    log?.info('no credits', { user: user.id.slice(0, 8) });
    return { ok: false, balance: 0 };
  }
  setHeader(res, data);
  log?.info('credit spent', { balance: data });
  let refunded = false;
  return {
    ok: true,
    balance: data,
    refund: async () => {
      if (refunded) return;
      refunded = true;
      const { data: b, error: e } = await supabase.rpc('add_ai_credits', { p_user: user.id, p_n: 1 });
      if (e) { log?.error('refund failed', { detail: e.message }); return; }
      setHeader(res, b);
      log?.info('credit refunded', { balance: b });
    },
  };
}

export const NO_CREDITS_MESSAGE = 'You are out of AI credits. Request more from your profile.';

export function noCredits(res, rid) {
  return res.status(402).json({ error: NO_CREDITS_MESSAGE, code: 'no_credits', requestId: rid });
}

/* ---------- approval links ---------- */

export function newToken() {
  return randomBytes(24).toString('base64url');
}

export function hashToken(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

export function tokenMatches(token, hash) {
  if (typeof token !== 'string' || typeof hash !== 'string') return false;
  const a = Buffer.from(hashToken(token), 'hex');
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

// Credits to grant from the approval form: a whole number 1..MAX_GRANT, else null.
export function parseGrant(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= MAX_GRANT ? n : null;
}
