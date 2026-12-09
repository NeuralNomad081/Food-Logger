/*
 * Hevy API helpers (https://developers.hevy.com/docs). The leading
 * underscore keeps Vercel from deploying this file as a function.
 * summarizeWorkout is pure and tested in tests/hevy.test.mjs.
 */

import { localDate, validTimeZone } from './_shared.js';

const HEVY_BASE = 'https://api.hevyapp.com/v1';
const PAGE_SIZE = 10; // the API's maximum
const MAX_PAGES = 5;  // at most 50 workouts per request

// Hevy is wired to one account: the Supabase user whose email matches
// HEVY_ALLOWED_EMAIL. Everyone else gets { enabled: false }.
export function hevyAllowed(user) {
  const allowed = (process.env.HEVY_ALLOWED_EMAIL || '').trim().toLowerCase();
  const email = (user?.email || '').trim().toLowerCase();
  return Boolean(process.env.HEVY_API_KEY && allowed && email && email === allowed);
}

async function hevyGet(path, log) {
  const t = Date.now();
  const res = await fetch(`${HEVY_BASE}${path}`, {
    headers: { 'api-key': process.env.HEVY_API_KEY, 'accept': 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    log?.error('hevy error', { path, status: res.status, body: (await res.text()).slice(0, 300) });
    throw new Error(`Hevy API error (${res.status})`);
  }
  log?.info('hevy ok', { path, hevy_ms: Date.now() - t });
  return res.json();
}

// Workouts that started at or after `since` (a Date), newest first.
// Hevy lists newest first, so paging stops at the first older workout.
export async function workoutsSince(since, log) {
  const out = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const data = await hevyGet(`/workouts?page=${page}&pageSize=${PAGE_SIZE}`, log);
    const list = data.workouts || [];
    for (const w of list) {
      if (Date.parse(w.start_time) < since.getTime()) return out;
      out.push(w);
    }
    if (page >= (data.page_count || 0) || list.length < PAGE_SIZE) break;
  }
  return out;
}

const round1 = n => Math.round(n * 10) / 10;

// The heaviest working set, or for sets without weight the longest one.
function bestSet(sets) {
  const work = sets.filter(s => s.type !== 'warmup');
  const pool = work.length ? work : sets;
  let best = null;
  for (const s of pool) {
    const score = (s.weight_kg || 0) * 1000 + (s.reps || 0)
      + (s.duration_seconds || 0) / 1000 + (s.distance_meters || 0) / 1e6;
    if (!best || score > best.score) best = { s, score };
  }
  if (!best) return null;
  const s = best.s;
  if (s.weight_kg && s.reps) return `${round1(s.weight_kg)} kg × ${s.reps}`;
  if (s.reps) return `${s.reps} reps`;
  if (s.distance_meters) return `${round1(s.distance_meters / 1000)} km`;
  if (s.duration_seconds) return `${Math.round(s.duration_seconds / 60)} min`;
  return null;
}

const MET = { strength: 5.0, cardio: 7.0 };
const MAX_MINUTES = 180;
const DEFAULT_WEIGHT_KG = 70;

// Cardio when more than half the non-warmup sets have distance or duration
// and none has weight; everything else counts as strength.
export function workoutKind(w) {
  const sets = (w.exercises || []).flatMap(ex => ex.sets || []).filter(s => s.type !== 'warmup');
  if (!sets.length || sets.some(s => s.weight_kg)) return 'strength';
  const timed = sets.filter(s => s.distance_meters || s.duration_seconds).length;
  return timed > sets.length / 2 ? 'cardio' : 'strength';
}

// Net (above resting) kcal: (MET - 1) x kg x hours, minutes capped at 180.
export function estimateBurn(minutes, kind, weightKg) {
  const kg = Number.isFinite(weightKg) && weightKg >= 30 && weightKg <= 300 ? weightKg : DEFAULT_WEIGHT_KG;
  const met = MET[kind] ?? MET.strength;
  return Math.round((met - 1) * kg * Math.min(Math.max(minutes || 0, 0), MAX_MINUTES) / 60);
}

// 'YYYY-MM-DD' plus n days (UTC arithmetic, no timezone involved).
export function addDaysKey(key, n) {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

function minutesOf(w) {
  const start = Date.parse(w.start_time);
  const end = Date.parse(w.end_time);
  return Number.isFinite(start) && Number.isFinite(end) && end > start ? Math.round((end - start) / 60000) : 0;
}

// Raw Hevy workouts grouped by the local day they started.
export function groupByDay(rawWorkouts, tz, weightKg) {
  const days = new Map();
  for (const w of rawWorkouts) {
    const start = new Date(w.start_time);
    if (Number.isNaN(start.getTime())) continue;
    const day = localDate(start, tz);
    const minutes = minutesOf(w);
    const kind = workoutKind(w);
    const burn_kcal = estimateBurn(minutes, kind, weightKg);
    const g = days.get(day) || { workouts: [], minutes: 0, burn_kcal: 0 };
    g.workouts.push({ id: w.id, title: w.title || 'Workout', start_time: w.start_time, minutes, burn_kcal, kind });
    g.minutes += minutes;
    g.burn_kcal += burn_kcal;
    days.set(day, g);
  }
  return days;
}

// Replace this user's activity rows from fromDay on with the given workouts.
// Every query is scoped to user.id (the service role bypasses RLS).
export async function syncActivity(supabase, user, rawWorkouts, fromDay, log) {
  const tz = userTz(user);
  const groups = groupByDay(rawWorkouts, tz, userWeight(user));
  const rows = [...groups]
    .filter(([day]) => day >= fromDay)
    .map(([day, g]) => ({
      user_id: user.id, day, workouts: g.workouts, minutes: g.minutes, burn_kcal: g.burn_kcal,
      source: 'hevy', synced_at: new Date().toISOString(),
    }));
  const del = await supabase.from('activity_days').delete().eq('user_id', user.id).gte('day', fromDay);
  if (del.error) throw new Error(`activity delete: ${del.error.message}`);
  if (rows.length) {
    const up = await supabase.from('activity_days').upsert(rows, { onConflict: 'user_id,day' });
    if (up.error) throw new Error(`activity upsert: ${up.error.message}`);
  }
  log?.info('synced', { user: user.id.slice(0, 8), from: fromDay, rows: rows.length });
  return rows.length;
}

// First day to re-sync: the Monday of this week for a first sync, else the
// settle window (3 days back).
export async function syncFromDay(supabase, user, todayKey) {
  const { count, error } = await supabase
    .from('activity_days').select('day', { count: 'exact', head: true }).eq('user_id', user.id);
  if (error) throw new Error(`activity count: ${error.message}`);
  if (count) return addDaysKey(todayKey, -3);
  const [y, m, d] = todayKey.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0 = Sunday
  return addDaysKey(todayKey, -((dow + 6) % 7));
}

export function userTz(user) {
  const tz = user?.user_metadata?.tz;
  return validTimeZone(tz) ? tz : 'UTC';
}

export function userWeight(user) {
  const kg = Number(user?.user_metadata?.profile?.weight_kg);
  return Number.isFinite(kg) ? kg : undefined;
}

// The fields the app shows, from a Hevy workout.
export function summarizeWorkout(w, weightKg) {
  const start = Date.parse(w.start_time);
  const end = Date.parse(w.end_time);
  let volume = 0;
  let sets = 0;
  const exercises = (w.exercises || [])
    .slice()
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    .map(ex => {
      const exSets = ex.sets || [];
      for (const s of exSets) {
        if (s.type === 'warmup') continue;
        sets++;
        if (s.weight_kg && s.reps) volume += s.weight_kg * s.reps;
      }
      return { title: ex.title || 'Exercise', sets: exSets.length, best: bestSet(exSets) };
    });
  const kind = workoutKind(w);
  return {
    id: w.id,
    title: w.title || 'Workout',
    start_time: w.start_time,
    end_time: w.end_time,
    duration_min: Number.isFinite(start) && Number.isFinite(end) && end > start ? Math.round((end - start) / 60000) : null,
    kind,
    burn_kcal: estimateBurn(minutesOf(w), kind, weightKg),
    volume_kg: Math.round(volume),
    sets,
    exercises,
  };
}
