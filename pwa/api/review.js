/*
 * POST /api/review  { day: 'YYYY-MM-DD', tz, trigger?: 'manual' | 'catchup' }
 * Auth: Supabase user JWT in Authorization: Bearer <token>.
 *
 * Reviews one local day of the signed-in user's meals with AI (see
 * _review.js), stores it in day_reviews and returns it. The nightly
 * schedule (nightly-review.js) does the same at 11 PM without a request.
 *
 * A manual review spends an AI credit. The app's automatic catch-up review
 * of yesterday is free, like the nightly one, but only while the user still
 * has credits and only when yesterday has no review yet.
 */
import { reviewDay } from './_review.js';
import { chargeCredit, noCredits, creditBalance, isUnlimited } from './_credits.js';
import {
  newRid, makeLogger, missingEnv, serviceClient, verifyUser,
  validTimeZone, localDate, isDayString,
} from './_shared.js';

export default async function handler(req, res) {
  const rid = newRid();
  const log = makeLogger(rid, 'review');
  const fail = (status, error, meta) => {
    log.error('request failed', { status, error, ...meta });
    return res.status(status).json({ error, requestId: rid });
  };

  if (req.method !== 'POST') return fail(405, 'Method not allowed');
  const missing = missingEnv();
  if (missing.length) return fail(500, 'Server not configured (missing env vars)', { missing });

  const supabase = serviceClient();
  const user = await verifyUser(supabase, req);
  if (!user) return fail(401, 'Invalid auth token');

  const meta = user.user_metadata || {};
  const tz = validTimeZone(req.body?.tz) ? req.body.tz : validTimeZone(meta.tz) ? meta.tz : 'UTC';
  const day = req.body?.day;
  if (!isDayString(day)) return fail(400, 'day must be YYYY-MM-DD');
  if (day > localDate(new Date(), tz)) return fail(400, 'That day has not happened yet');
  const trigger = req.body?.trigger === 'catchup' ? 'catchup' : 'manual';
  log.info('request', { user: user.id.slice(0, 8), day, tz, trigger });

  let credit = { ok: true, refund: async () => {} };
  try {
    const today = new Date(`${localDate(new Date(), tz)}T00:00:00Z`);
    const yesterday = new Date(today - 864e5).toISOString().slice(0, 10);
    if (trigger === 'catchup' && day === yesterday) {
      const { data: existing } = await supabase
        .from('day_reviews').select('day').eq('user_id', user.id).eq('day', day).maybeSingle();
      if (existing) return res.status(200).json({ skipped: 'already reviewed' });
      const balance = await creditBalance(supabase, user);
      if (!isUnlimited(user) && balance <= 0) return res.status(200).json({ skipped: 'no credits' });
    } else {
      credit = await chargeCredit(supabase, user, res, log);
      if (!credit.ok) return noCredits(res, rid);
    }
  } catch (err) {
    return fail(500, 'Could not check AI credits', { detail: err.message });
  }

  try {
    const review = await reviewDay(supabase, { userId: user.id, day, tz, metadata: meta, trigger, log });
    if (review.skipped) {
      await credit.refund(); // no meals: the AI was never called
      return res.status(200).json({ skipped: review.skipped });
    }
    return res.status(200).json(review);
  } catch (err) {
    await credit.refund();
    return fail(502, 'Could not review the day, try again', { detail: err.message });
  }
}
