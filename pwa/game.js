/*
 * The goal-streak game. Pure functions, no DOM: everything is derived by
 * replaying the user's entries against their goal history, so it is the
 * same on every device and needs no table.
 *
 * Stored in auth user_metadata (written by db.js / app.js, read here):
 * - goal_history: [{ from: 'YYYY-MM-DD', goals }] sorted by from
 * - game_seen: { streak, level, badges[], at } what has been celebrated
 *
 * Rules (docs/superpowers/specs/2026-12-09-gamified-redesign-design.md):
 * - A day is a hit when every goal set is in its band: calories within
 *   ±10 %, protein at least 90 %, carbs and fat at most 110 %.
 * - Today is never judged. A past day with an unmeasured meal stays
 *   unresolved for 3 days, then is judged on what was measured.
 * - +1 freeze each time the streak reaches a multiple of 7 (max 2); a miss
 *   spends one if held.
 */
import { NUTRIENT_KEYS } from './nutrition.js';
import { localDayKey, addDays } from './ui.js';

const MAX_FREEZES = 2;
const UNRESOLVED_DAYS = 3;
const XP_MEAL = 10;
const XP_MEALS_PER_DAY = 4;
const XP_HIT = 50;
const XP_STREAK_STEP = 5;
const XP_STREAK_CAP = 50;
const STREAK_BADGES = [3, 7, 14, 30, 100];

export const BADGES = [
  { id: 'first_bite', name: 'First bite', desc: 'Log your first meal', icon: 'b-bite' },
  { id: 'on_target', name: 'On target', desc: 'Hit your goals for a day', icon: 'b-target' },
  { id: 'streak_3', name: 'Hot streak', desc: 'Reach a 3-day streak', icon: 'b-flame' },
  { id: 'streak_7', name: 'Week warrior', desc: 'Reach a 7-day streak', icon: 'b-flame' },
  { id: 'streak_14', name: 'Fortnight', desc: 'Reach a 14-day streak', icon: 'b-flame' },
  { id: 'streak_30', name: 'Monthly master', desc: 'Reach a 30-day streak', icon: 'b-crown' },
  { id: 'streak_100', name: 'Centurion', desc: 'Reach a 100-day streak', icon: 'b-crown' },
  { id: 'protein_pro', name: 'Protein pro', desc: 'Meet your protein goal 7 days in a row', icon: 'b-bolt' },
  { id: 'shutterbug', name: 'Shutterbug', desc: 'Log 50 meals', icon: 'b-camera' },
  { id: 'comeback', name: 'Comeback', desc: 'Hit your goals the day after a streak reset', icon: 'b-rise' },
];

/* ---------- goal history ---------- */

export function goalsForDay(history, key) {
  let found = null;
  for (const r of history || []) {
    if (r.from <= key) found = r.goals;
    else break;
  }
  return found;
}

export function upsertGoalHistory(history, key, goals) {
  const out = (history || []).filter(r => r.from !== key);
  out.push({ from: key, goals });
  return out.sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
}

// History for users who set goals before the game existed: their current
// goals count from their first logged day.
export function migrateGoalHistory(meta, entries, now) {
  if (Array.isArray(meta?.goal_history) && meta.goal_history.length) return meta.goal_history;
  if (!meta?.goals?.calories) return [];
  const oldest = entries.reduce((min, e) => Math.min(min, e.timestamp), now);
  return [{ from: localDayKey(oldest), goals: meta.goals }];
}

/* ---------- one day ---------- */

export function dayTotals(entries) {
  const t = { calories: 0, protein_g: 0, carbs_g: 0, fat_g: 0, pending: 0, meals: entries.length };
  for (const e of entries) {
    if (e.analysis?.status !== 'done') { t.pending++; continue; }
    for (const k of NUTRIENT_KEYS) t[k] += Number(e.analysis[k]) || 0;
  }
  return t;
}

// Integer comparisons (x·10 vs goal·11) avoid 2000 × 1.1 = 2200.0000000000005.
const atMost110 = (v, g) => !g || v * 10 <= g * 11;
const atLeast90 = (v, g) => !g || v * 10 >= g * 9;

function inBands(t, g) {
  return atLeast90(t.calories, g.calories) && atMost110(t.calories, g.calories)
    && atLeast90(t.protein_g, g.protein_g)
    && atMost110(t.carbs_g, g.carbs_g)
    && atMost110(t.fat_g, g.fat_g);
}

export function judgeDay(entries, goals, { resolveNow = false } = {}) {
  const totals = dayTotals(entries);
  const proteinMet = goals?.protein_g ? atLeast90(totals.protein_g, goals.protein_g) : null;
  let verdict;
  if (!goals?.calories) verdict = 'paused';
  else if (!entries.length) verdict = 'miss';
  else if (totals.pending && !resolveNow) verdict = 'unresolved';
  else verdict = inBands(totals, goals) ? 'hit' : 'miss';
  return { verdict, totals, proteinMet };
}

export function todayStatus(entries, goals) {
  if (!goals?.calories) return 'no_goal';
  const t = dayTotals(entries);
  if (t.pending) return 'needs_fix';
  if (!atMost110(t.calories, goals.calories) || !atMost110(t.carbs_g, goals.carbs_g)
    || !atMost110(t.fat_g, goals.fat_g)) return 'over';
  return inBands(t, goals) ? 'on_track' : 'under';
}

/* ---------- levels ---------- */

// Level L needs 50·(L-1)·L total XP: 0, 100, 300, 600, 1000…
const threshold = level => 50 * (level - 1) * level;

export function levelForXp(xp) {
  let level = 1;
  while (threshold(level + 1) <= xp) level++;
  return { level, into: xp - threshold(level), needed: threshold(level + 1) - threshold(level) };
}

/* ---------- the replay ---------- */

export function replay(entries, history, now) {
  const todayKey = localDayKey(now);
  const byDay = new Map();
  for (const e of entries) {
    const k = localDayKey(e.timestamp);
    if (!byDay.has(k)) byDay.set(k, []);
    byDay.get(k).push(e);
  }

  const days = new Map();
  const badges = new Set();
  let xp = 0;
  for (const [k, list] of byDay) if (k <= todayKey) xp += Math.min(XP_MEALS_PER_DAY, list.length) * XP_MEAL;
  if (entries.length) badges.add('first_bite');
  if (entries.length >= 50) badges.add('shutterbug');

  const firstKey = history?.length ? history[0].from : null;
  for (const k of byDay.keys()) if (k < todayKey && (!firstKey || k < firstKey)) days.set(k, 'before');

  // streakHigh: the streak if every still-open (unresolved) day turns out a
  // hit, so a meal awaiting its estimate isn't mistaken for a lost streak.
  let streak = 0, streakHigh = 0, best = 0, freezes = 0, proteinRun = 0, comebackDue = false;
  for (let key = firstKey; key && key < todayKey; key = addDays(key, 1)) {
    const { verdict, proteinMet } = judgeDay(byDay.get(key) || [], goalsForDay(history, key), {
      resolveNow: todayKey > addDays(key, UNRESOLVED_DAYS),
    });
    let state = verdict;
    if (verdict === 'hit') {
      streak++;
      streakHigh++;
      best = Math.max(best, streak);
      xp += XP_HIT + Math.min(XP_STREAK_CAP, XP_STREAK_STEP * streak);
      if (streak % 7 === 0) freezes = Math.min(MAX_FREEZES, freezes + 1);
      badges.add('on_target');
      for (const n of STREAK_BADGES) if (streak >= n) badges.add(`streak_${n}`);
      if (comebackDue) badges.add('comeback');
      comebackDue = false;
    } else if (verdict === 'miss') {
      if (freezes > 0) {
        freezes--;
        state = 'frozen';
      } else {
        comebackDue = streak > 0;
        streak = 0;
        streakHigh = 0;
      }
    } else if (verdict === 'unresolved') {
      streakHigh++;
    }
    proteinRun = (verdict === 'hit' || verdict === 'miss') && proteinMet === true ? proteinRun + 1 : 0;
    if (proteinRun >= 7) badges.add('protein_pro');
    days.set(key, state);
  }

  const todayEntries = byDay.get(todayKey) || [];
  const todayGoals = goalsForDay(history, todayKey);
  days.set(todayKey, 'today');
  const lv = levelForXp(xp);
  return {
    streak, streakHigh, best, freezes, days, firstKey,
    today: { key: todayKey, status: todayStatus(todayEntries, todayGoals), totals: dayTotals(todayEntries), goals: todayGoals },
    xp, level: lv.level, levelInto: lv.into, levelNeeded: lv.needed,
    badges, mealsLogged: entries.length,
  };
}

/* ---------- celebrations ---------- */

// What to celebrate since `seen`, and the seen record to store afterwards.
// Levels and badges never go down once celebrated.
export function celebrationsDue(r, seen, now = Date.now()) {
  const derived = [...r.badges];
  if (!seen) {
    return {
      firstRun: true, streakGain: null, streakLost: false, levelUps: [], newBadges: [],
      nextSeen: { streak: r.streak, level: r.level, badges: derived, at: now },
    };
  }
  const levelUps = [];
  for (let l = seen.level + 1; l <= r.level; l++) levelUps.push(l);
  const newBadges = derived.filter(b => !seen.badges.includes(b));
  // A dip that open days could still fill is not a loss: keep the seen
  // streak so resolving them isn't celebrated a second time.
  const streakLost = (r.streakHigh ?? r.streak) < seen.streak;
  const held = r.streak < seen.streak && !streakLost;
  return {
    firstRun: false,
    streakGain: r.streak > seen.streak ? { from: seen.streak, to: r.streak } : null,
    streakLost,
    streakNow: r.streak,
    levelUps,
    newBadges,
    nextSeen: {
      streak: held ? seen.streak : r.streak,
      level: Math.max(seen.level, r.level),
      badges: [...seen.badges, ...newBadges],
      at: now,
    },
  };
}

// The server copy and this device's copy of game_seen: the newer one wins.
export function mergeSeen(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return (b.at || 0) > (a.at || 0) ? b : a;
}
