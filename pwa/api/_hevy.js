/*
 * Hevy API helpers (https://developers.hevy.com/docs). The leading
 * underscore keeps Vercel from deploying this file as a function.
 * summarizeWorkout is pure and tested in tests/hevy.test.mjs.
 */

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

// The fields the app shows, from a Hevy workout.
export function summarizeWorkout(w) {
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
  return {
    id: w.id,
    title: w.title || 'Workout',
    start_time: w.start_time,
    end_time: w.end_time,
    duration_min: Number.isFinite(start) && Number.isFinite(end) && end > start ? Math.round((end - start) / 60000) : null,
    volume_kg: Math.round(volume),
    sets,
    exercises,
  };
}
