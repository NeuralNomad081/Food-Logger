/*
 * POST /api/hevy  { days?: 1–30 }
 * Auth: Supabase user JWT in Authorization: Bearer <token>.
 *
 * Recent workouts from Hevy, summarized (see _hevy.js). Only the user whose
 * email is HEVY_ALLOWED_EMAIL gets data; for anyone else, or when Hevy is
 * not configured, it answers { enabled: false } so the app hides the card.
 * HEVY_API_KEY is that one user's key and never leaves the server.
 */
import {
  newRid, makeLogger, serviceClient, verifyUser, localDate, dayBounds,
} from './_shared.js';
import {
  hevyAllowed, workoutsSince, summarizeWorkout, syncActivity, syncFromDay, userTz, userWeight,
} from './_hevy.js';

export default async function handler(req, res) {
  const rid = newRid();
  const log = makeLogger(rid, 'hevy');
  const fail = (status, error, meta) => {
    log.error('request failed', { status, error, ...meta });
    return res.status(status).json({ error, requestId: rid });
  };

  if (req.method !== 'POST') return fail(405, 'Method not allowed');
  const missing = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'].filter(k => !process.env[k]);
  if (missing.length) return fail(500, 'Server not configured (missing env vars)', { missing });

  const supabase = serviceClient();
  const user = await verifyUser(supabase, req);
  if (!user) return fail(401, 'Invalid auth token');
  if (!hevyAllowed(user)) return res.status(200).json({ enabled: false });

  const days = Math.min(30, Math.max(1, Math.floor(Number(req.body?.days) || 7)));
  const windowStart = new Date(Date.now() - days * 86_400_000);
  log.info('request', { user: user.id.slice(0, 8), days });

  const tz = userTz(user);
  const weightKg = userWeight(user);
  let fromDay = null;
  let since = windowStart;
  try {
    fromDay = await syncFromDay(supabase, user, localDate(new Date(), tz));
    const syncStart = new Date(dayBounds(fromDay, tz)[0]);
    if (syncStart < since) since = syncStart;
  } catch (err) {
    log.error('sync setup failed', { detail: err.message });
  }

  try {
    const raw = await workoutsSince(since, log);
    if (fromDay) {
      try {
        await syncActivity(supabase, user, raw, fromDay, log);
      } catch (err) {
        log.error('sync failed', { detail: err.message });
      }
    }
    const workouts = raw
      .filter(w => Date.parse(w.start_time) >= windowStart.getTime())
      .map(w => summarizeWorkout(w, weightKg));
    log.info('done', { workouts: workouts.length });
    return res.status(200).json({ enabled: true, workouts });
  } catch (err) {
    return fail(502, 'Could not load workouts from Hevy', { detail: err.message });
  }
}
