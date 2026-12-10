/*
 * POST /api/admin — the user dashboard, for the admin (ADMIN_EMAIL) only.
 * Auth: Supabase user JWT in Authorization: Bearer <token>.
 *
 *   { action: 'list' }                         -> { users: [...] }
 *   { action: 'invite', email }                -> Supabase emails an invite link
 *   { action: 'add', email }                   -> creates a confirmed account; they
 *                                                 sign in with the usual email code
 *   { action: 'remove', userId }               -> deletes the account, its rows
 *                                                 (cascade) and its meal photos
 *   { action: 'setCredits', userId, balance }  -> sets the AI credit balance
 *   { action: 'decide', requestId, approve, amount? } -> answers a credit request
 *
 * Every write except 'list' returns the fresh { users } so the screen redraws
 * from one answer.
 */
import {
  isAdmin, isUnlimited, parseBalance, decideRequest, START_CREDITS,
} from './_credits.js';
import { newRid, makeLogger, serviceClient, verifyUser } from './_shared.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID_RE = /^[0-9a-f-]{36}$/i;

function origin(req) {
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const proto = req.headers['x-forwarded-proto'] || (String(host).startsWith('localhost') ? 'http' : 'https');
  return `${proto}://${host}`;
}

async function allUsers(supabase) {
  const users = [];
  for (let page = 1; ; page++) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw new Error(`listUsers: ${error.message}`);
    users.push(...data.users);
    if (data.users.length < 1000) break;
  }
  return users;
}

async function listUsers(supabase) {
  const [users, credits, requests] = await Promise.all([
    allUsers(supabase),
    supabase.from('ai_credits').select('user_id, balance'),
    supabase.from('credit_requests').select('id, user_id, note, created_at').eq('status', 'pending'),
  ]);
  if (credits.error) throw new Error(`ai_credits: ${credits.error.message}`);
  if (requests.error) throw new Error(`credit_requests: ${requests.error.message}`);
  const balance = new Map(credits.data.map(r => [r.user_id, r.balance]));
  const pending = new Map(requests.data.map(r => [r.user_id, r]));
  return users
    .map(u => {
      const unlimited = isUnlimited(u);
      const req = pending.get(u.id);
      return {
        id: u.id,
        email: u.email || '(no email)',
        createdAt: u.created_at,
        lastSignInAt: u.last_sign_in_at || null,
        invited: Boolean(u.invited_at && !u.last_sign_in_at),
        unlimited,
        balance: unlimited ? null : (balance.get(u.id) ?? START_CREDITS),
        request: req ? { id: req.id, note: req.note, createdAt: req.created_at } : null,
      };
    })
    .sort((a, b) => (b.request ? 1 : 0) - (a.request ? 1 : 0)
      || (a.unlimited ? -1 : 0) - (b.unlimited ? -1 : 0)
      || String(b.lastSignInAt || b.createdAt).localeCompare(String(a.lastSignInAt || a.createdAt)));
}

// Delete every photo under <userId>/ in the meals bucket.
async function removePhotos(supabase, userId) {
  const bucket = supabase.storage.from('meals');
  let removed = 0;
  for (let round = 0; round < 50; round++) {
    const { data, error } = await bucket.list(userId, { limit: 1000 });
    if (error) throw new Error(`storage list: ${error.message}`);
    if (!data?.length) return removed;
    const { error: e } = await bucket.remove(data.map(f => `${userId}/${f.name}`));
    if (e) throw new Error(`storage remove: ${e.message}`);
    removed += data.length;
    if (data.length < 1000) return removed;
  }
  throw new Error('storage remove: too many photos, try again');
}

export default async function handler(req, res) {
  const rid = newRid();
  const log = makeLogger(rid, 'admin');
  const fail = (status, error, meta) => {
    log.error('request failed', { status, error, ...meta });
    return res.status(status).json({ error, requestId: rid });
  };

  if (req.method !== 'POST') return fail(405, 'Method not allowed');
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return fail(500, 'Server not configured (missing env vars)');
  }
  const supabase = serviceClient();
  const me = await verifyUser(supabase, req);
  if (!me) return fail(401, 'Invalid auth token');
  if (!isAdmin(me)) return fail(403, 'Only the admin can manage users');

  const body = req.body || {};
  const action = body.action;
  log.info('request', { action });
  const done = async () => res.status(200).json({ users: await listUsers(supabase) });

  try {
    if (action === 'list') return await done();

    if (action === 'invite' || action === 'add') {
      const email = String(body.email || '').trim().toLowerCase();
      if (!EMAIL_RE.test(email) || email.length > 254) return fail(400, 'Enter a valid email address');
      const { error } = action === 'invite'
        ? await supabase.auth.admin.inviteUserByEmail(email, { redirectTo: origin(req) })
        : await supabase.auth.admin.createUser({ email, email_confirm: true });
      if (error) {
        const taken = /already|registered|exists/i.test(error.message);
        return fail(taken ? 409 : 502, taken ? 'That email already has an account' : `Could not ${action} the user: ${error.message}`);
      }
      log.info(action === 'invite' ? 'invited' : 'added', { domain: email.split('@')[1] });
      return await done();
    }

    const userId = body.userId;
    if ((action === 'remove' || action === 'setCredits') && !UUID_RE.test(String(userId || ''))) {
      return fail(400, 'userId required');
    }

    if (action === 'remove') {
      if (userId === me.id) return fail(400, "You can't remove your own account");
      const { data: target, error: ge } = await supabase.auth.admin.getUserById(userId);
      if (ge || !target?.user) return fail(404, 'User not found');
      if (isAdmin(target.user)) return fail(400, "The admin account can't be removed");
      const photos = await removePhotos(supabase, userId);
      const { error } = await supabase.auth.admin.deleteUser(userId);
      if (error) return fail(502, `Could not remove the user: ${error.message}`);
      log.info('removed', { user: userId.slice(0, 8), photos });
      return await done();
    }

    if (action === 'setCredits') {
      const balance = parseBalance(body.balance);
      if (balance === null) return fail(400, 'Credits must be a whole number from 0 to 1000');
      const { error } = await supabase.from('ai_credits')
        .upsert({ user_id: userId, balance, updated_at: new Date().toISOString() });
      if (error) return fail(502, `Could not save credits: ${error.message}`);
      log.info('credits set', { user: userId.slice(0, 8), balance });
      return await done();
    }

    if (action === 'decide') {
      if (!UUID_RE.test(String(body.requestId || ''))) return fail(400, 'requestId required');
      const { data: request } = await supabase.from('credit_requests')
        .select('id, user_id').eq('id', body.requestId).maybeSingle();
      if (!request) return fail(404, 'Request not found');
      const out = await decideRequest(supabase, request, body.approve === true, body.amount, log);
      if (!out.ok) return fail(400, out.error);
      return await done();
    }

    return fail(400, 'Unknown action');
  } catch (err) {
    return fail(500, 'Something went wrong, try again', { detail: err.message });
  }
}
