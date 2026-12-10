/*
 * AI credits (see _credits.js).
 *
 * POST /api/credits  (Authorization: Bearer <user JWT>, JSON)
 *   { action: 'status' }           -> { unlimited, balance, pending }
 *   { action: 'request', note? }   -> asks the admin for more credits by
 *                                     email; same answer as 'status'.
 *
 * GET  /api/credits?id=<request id>&t=<token>
 *   The page the admin's email links to: shows the request with Approve and
 *   Decline buttons. GET changes nothing, because mail scanners open links.
 * POST /api/credits  (form: id, t, decision=approve|decline, amount)
 *   Records the decision and grants the credits.
 *
 * Env: ADMIN_EMAIL (unlimited, and receives requests), RESEND_API_KEY,
 * optional RESEND_FROM (default "Food Logger <onboarding@resend.dev>").
 */
import {
  isUnlimited, creditBalance, adminEmail, newToken, hashToken, tokenMatches,
  parseGrant, START_CREDITS,
} from './_credits.js';
import { newRid, makeLogger, serviceClient, verifyUser } from './_shared.js';

const esc = s => String(s ?? '').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function page(res, status, title, body) {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  return res.status(status).send(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(title)}</title><style>
body{font:16px/1.5 system-ui,sans-serif;max-width:28rem;margin:3rem auto;padding:0 1.25rem;color:#1d2a22}
h1{font-size:1.35rem}button{font:inherit;padding:.6rem 1.2rem;border-radius:.6rem;border:0;cursor:pointer;margin-right:.5rem}
.ok{background:#2f7a4a;color:#fff}.no{background:#e9e4dc;color:#1d2a22}input{font:inherit;width:4.5rem;padding:.4rem}
.muted{color:#66706a}</style></head><body><h1>${esc(title)}</h1>${body}</body></html>`);
}

function origin(req) {
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const proto = req.headers['x-forwarded-proto'] || (String(host).startsWith('localhost') ? 'http' : 'https');
  return `${proto}://${host}`;
}

async function sendEmail({ to, subject, html, log }) {
  const key = process.env.RESEND_API_KEY;
  if (!key) throw new Error('RESEND_API_KEY is not set');
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: process.env.RESEND_FROM || 'Food Logger <onboarding@resend.dev>',
      to: [to], subject, html,
    }),
  });
  if (!r.ok) {
    log.error('resend error', { status: r.status, body: (await r.text()).slice(0, 300) });
    throw new Error(`Email failed (${r.status})`);
  }
}

async function status(supabase, user) {
  if (isUnlimited(user)) return { unlimited: true, balance: null, pending: false };
  const [balance, { data: pending }] = await Promise.all([
    creditBalance(supabase, user),
    supabase.from('credit_requests').select('id').eq('user_id', user.id).eq('status', 'pending').maybeSingle(),
  ]);
  return { unlimited: false, balance, pending: Boolean(pending) };
}

async function loadRequest(supabase, id, token) {
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) return null;
  const { data } = await supabase.from('credit_requests').select('*').eq('id', id).maybeSingle();
  return data && tokenMatches(token, data.token_hash) ? data : null;
}

export default async function handler(req, res) {
  const rid = newRid();
  const log = makeLogger(rid, 'credits');
  const fail = (status, error, meta) => {
    log.error('request failed', { status, error, ...meta });
    return res.status(status).json({ error, requestId: rid });
  };
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return fail(500, 'Server not configured (missing env vars)');
  }
  const supabase = serviceClient();
  const isForm = /application\/x-www-form-urlencoded/i.test(req.headers['content-type'] || '');

  /* ---- admin: the page behind the email link ---- */
  if (req.method === 'GET') {
    const r = await loadRequest(supabase, req.query?.id, req.query?.t);
    if (!r) return page(res, 404, 'Link not valid', '<p>This request link is not valid.</p>');
    if (r.status !== 'pending') {
      return page(res, 200, 'Already decided',
        `<p>The request from ${esc(r.email)} was already ${esc(r.status)}${r.status === 'approved' ? ` (${r.granted} credits)` : ''}.</p>`);
    }
    return page(res, 200, 'AI credit request', `
<p><b>${esc(r.email)}</b> is out of AI credits and asked for more.</p>
${r.note ? `<p class="muted">“${esc(r.note)}”</p>` : ''}
<form method="post" action="/api/credits">
<input type="hidden" name="id" value="${esc(r.id)}"><input type="hidden" name="t" value="${esc(req.query.t)}">
<p><label>Credits to add <input type="number" name="amount" min="1" max="100" value="${START_CREDITS}"></label></p>
<button class="ok" name="decision" value="approve">Approve</button>
<button class="no" name="decision" value="decline">Decline</button>
</form>`);
  }

  if (req.method === 'POST' && isForm) {
    const { id, t, decision, amount } = req.body || {};
    const r = await loadRequest(supabase, id, t);
    if (!r) return page(res, 404, 'Link not valid', '<p>This request link is not valid.</p>');
    if (r.status !== 'pending') return page(res, 200, 'Already decided', `<p>This request was already ${esc(r.status)}.</p>`);
    const approve = decision === 'approve';
    const granted = approve ? parseGrant(amount) : 0;
    if (approve && !granted) return page(res, 400, 'Check the amount', '<p>Credits must be a whole number from 1 to 100. Go back and try again.</p>');
    // Claim the row first so a double submit can't grant twice.
    const { data: claimed, error } = await supabase.from('credit_requests')
      .update({ status: approve ? 'approved' : 'declined', granted, decided_at: new Date().toISOString() })
      .eq('id', r.id).eq('status', 'pending').select('id');
    if (error) return page(res, 500, 'Something went wrong', `<p>${esc(error.message)}</p>`);
    if (!claimed?.length) return page(res, 200, 'Already decided', '<p>This request was already decided.</p>');
    if (approve) {
      const { data: balance, error: e } = await supabase.rpc('add_ai_credits', { p_user: r.user_id, p_n: granted });
      if (e) {
        await supabase.from('credit_requests').update({ status: 'pending', granted: 0, decided_at: null }).eq('id', r.id);
        return page(res, 500, 'Something went wrong', `<p>Credits were not added: ${esc(e.message)}</p>`);
      }
      log.info('approved', { request: r.id, granted, balance });
      return page(res, 200, 'Approved', `<p>Added ${granted} credits for ${esc(r.email)}. They now have ${balance}.</p>`);
    }
    log.info('declined', { request: r.id });
    return page(res, 200, 'Declined', `<p>The request from ${esc(r.email)} was declined.</p>`);
  }

  /* ---- the app ---- */
  if (req.method !== 'POST') return fail(405, 'Method not allowed');
  const user = await verifyUser(supabase, req);
  if (!user) return fail(401, 'Invalid auth token');
  const action = req.body?.action;

  try {
    if (action === 'status') return res.status(200).json(await status(supabase, user));
    if (action !== 'request') return fail(400, "action must be 'status' or 'request'");

    const now = await status(supabase, user);
    if (now.unlimited || now.pending) return res.status(200).json(now);
    const admin = adminEmail();
    if (!admin) return fail(500, 'Credit requests are not set up yet');

    const token = newToken();
    const note = String(req.body?.note ?? '').trim().slice(0, 300);
    const { data: row, error } = await supabase.from('credit_requests')
      .insert({ user_id: user.id, email: user.email || '(no email)', note, token_hash: hashToken(token) })
      .select('id').single();
    if (error) {
      if (error.code === '23505') return res.status(200).json({ ...now, pending: true }); // raced another tap
      return fail(500, 'Could not save the request', { detail: error.message });
    }
    const link = `${origin(req)}/api/credits?id=${row.id}&t=${token}`;
    try {
      await sendEmail({
        to: admin,
        subject: `Food Logger: ${user.email} wants more AI credits`,
        html: `<p><b>${esc(user.email)}</b> has used their AI credits (balance ${now.balance}) and asked for more.</p>`
          + (note ? `<p>“${esc(note)}”</p>` : '')
          + `<p><a href="${esc(link)}">Review the request</a> to approve or decline it.</p>`,
        log,
      });
    } catch (err) {
      await supabase.from('credit_requests').delete().eq('id', row.id);
      return fail(502, 'Could not send the request, try again later', { detail: err.message });
    }
    log.info('requested', { user: user.id.slice(0, 8), request: row.id });
    return res.status(200).json({ ...now, pending: true });
  } catch (err) {
    return fail(500, 'Could not load AI credits', { detail: err.message });
  }
}
