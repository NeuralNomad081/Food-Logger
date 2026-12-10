/*
 * Nightly review — a private function run by a Vercel Schedule (see
 * vercel.json "schedules"), never reachable by URL.
 *
 * Runs at the top of every hour (UTC). For each user whose local time
 * (user_metadata.tz, set by the app) is in the 11 PM hour, reviews today's
 * meals with AI unless that day already has a review from tonight's run.
 * Hobby plans start a run up to 15 minutes late, so it lands 23:00-23:15.
 * The review is free, but skipped for users who have run out of AI credits.
 */
import { handleSchedule } from '@vercel/schedules';
import { reviewDay } from './_review.js';
import { creditBalance, isUnlimited } from './_credits.js';
import { hevyAllowed, workoutsSince, syncActivity, syncFromDay } from './_hevy.js';
import {
  newRid, makeLogger, missingEnv, serviceClient, validTimeZone, localDate, localHour, dayBounds,
} from './_shared.js';

const REVIEW_HOUR = 23;

export const POST = handleSchedule(async metadata => {
  const rid = newRid();
  const log = makeLogger(rid, 'nightly-review');
  const now = new Date();
  log.info('run', { executionId: metadata.executionId, scheduledAt: metadata.scheduledAt?.toISOString?.() });

  // After an outage every missed run is delivered; only the current hour matters.
  if (metadata.scheduledAt && now - metadata.scheduledAt > 45 * 60 * 1000) {
    log.warn('stale run skipped');
    return;
  }
  const missing = missingEnv();
  if (missing.length) {
    log.error('missing env vars', { missing });
    return;
  }

  const supabase = serviceClient();
  const due = [];
  for (let page = 1; ; page++) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw new Error(`listUsers: ${error.message}`);
    for (const u of data.users) {
      const tz = u.user_metadata?.tz;
      if (validTimeZone(tz) && localHour(now, tz) === REVIEW_HOUR) due.push({ user: u, tz });
    }
    if (data.users.length < 1000) break;
  }
  log.info('users due', { count: due.length });

  let reviewed = 0;
  for (const { user, tz } of due) {
    const day = localDate(now, tz);
    // Delivered twice, or reviewed earlier this hour: skip.
    const { data: existing } = await supabase
      .from('day_reviews').select('trigger').eq('user_id', user.id).eq('day', day).maybeSingle();
    if (existing?.trigger === 'nightly') continue;
    if (hevyAllowed(user)) {
      try {
        const fromDay = await syncFromDay(supabase, user, day);
        const raw = await workoutsSince(new Date(dayBounds(fromDay, tz)[0]), log);
        await syncActivity(supabase, user, raw, fromDay, log);
      } catch (err) {
        log.error('activity sync failed', { user: user.id.slice(0, 8), detail: err.message });
      }
    }
    try {
      if (!isUnlimited(user) && (await creditBalance(supabase, user)) <= 0) {
        log.info('skipped, no credits', { user: user.id.slice(0, 8) });
        continue;
      }
      const r = await reviewDay(supabase, {
        userId: user.id, day, tz, metadata: user.user_metadata, trigger: 'nightly', log,
      });
      if (!r.skipped) reviewed++;
    } catch (err) {
      log.error('review failed', { user: user.id.slice(0, 8), day, detail: err.message });
    }
  }
  log.info('done', { reviewed });
});
