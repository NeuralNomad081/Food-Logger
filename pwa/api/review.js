/*
 * POST /api/review  { day: 'YYYY-MM-DD', tz, trigger?: 'manual' | 'catchup' }
 * Auth: Supabase user JWT in Authorization: Bearer <token>.
 *
 * Reviews one local day of the signed-in user's meals with AI (see
 * _review.js), stores it in day_reviews and returns it. The nightly
 * schedule (nightly-review.js) does the same at 11 PM without a request.
 */
import { reviewDay } from './_review.js';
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

  try {
    const review = await reviewDay(supabase, { userId: user.id, day, tz, metadata: meta, trigger, log });
    if (review.skipped) return res.status(200).json({ skipped: review.skipped });
    return res.status(200).json(review);
  } catch (err) {
    return fail(502, 'Could not review the day, try again', { detail: err.message });
  }
}
