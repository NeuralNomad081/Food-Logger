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
 *
 * Activity and cheat days (docs/superpowers/specs/2026-12-09-activity-targets-cheat-days-design.md),
 * only for days on or after opts.activityFrom; earlier days are judged as above:
 * - Each day is judged against its activity-adjusted target (activity.js),
 *   with U usual sessions per Mon–Sun week from that week's goals.
 * - Tokens (max 3, extras lost): +1 every 10 hit days, +1 per finished
 *   strong week (U > 0, sessions ≥ U, at least 5 hit days).
 * - Bank at the start of a day: deposits of the 14 days before it, after
 *   the last spend.
 * - A redemption (opts.cheatDays) is valid when its day starts with a token
 *   and a bank of at least 100 kcal. That day: a normal hit stays a hit
 *   (nothing spent); else calories within target + min(bank, 50 % of the
 *   base goal) and protein met is 'cheat' (streak kept, not grown); else a
 *   miss. Cheat or miss spends the token and empties the bank; a cheat day
 *   still unresolved holds them until it is judged (a hit refunds).
 *
 * Flat targets (docs/superpowers/specs/2026-12-09-meal-guidance-flat-target-design.md),
 * for days on or after opts.flatFrom (earlier days keep the rules above):
 * - Workouts no longer move the target: it is the base goal every day.
 * - Every session's full burn is deposited in the bank (nothing eaten back).
 * - The strong-week token still counts usual sessions per week (usualForWeek).
 */
import { NUTRIENT_KEYS } from './nutrition.js';
import { localDayKey, addDays } from './ui.js';
import { usualSessions, weekStart, planDays, adjustTargets, MIN_BANK_KCAL } from './activity.js';

const MAX_FREEZES = 2;
const UNRESOLVED_DAYS = 3;
const XP_MEAL = 10;
const XP_MEALS_PER_DAY = 4;
const XP_HIT = 50;
const XP_STREAK_STEP = 5;
const XP_STREAK_CAP = 50;
const STREAK_BADGES = [3, 7, 14, 30, 100];
const MAX_TOKENS = 3;
const HITS_PER_TOKEN = 10;
const STRONG_WEEK_HITS = 5;
const BANK_DAYS = 14;
const CHEAT_CAP = 0.5;
const NO_TOKENS = 'No cheat days collected yet';
const NO_BANK = 'Bank more extra training first';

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
  { id: 'treat_day', name: 'Treat day', desc: 'Enjoy your first cheat day', icon: 'b-treat' },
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

/* ---------- activity model ---------- */

// Per-day targets, training plan and bank for the replay. With no
// activityFrom every day keeps its base goals and nothing is deposited.
function activityModel(history, { activityRows = [], activityFrom = null, flatFrom = null, fallbackActivity = null, fallbackUsual = null }) {
  const firstKey = history?.length ? history[0].from : null;
  const usualForWeek = monday =>
    usualSessions(goalsForDay(history, firstKey && monday < firstKey ? firstKey : monday), fallbackActivity, fallbackUsual);
  const plans = activityFrom ? planDays(activityRows, usualForWeek, flatFrom) : new Map();
  const applies = key => !!activityFrom && key >= activityFrom;
  const isFlat = key => !!flatFrom && key >= flatFrom;

  // -> { goals, delta, reason, base } (delta 0, reason null before activityFrom)
  const target = key => {
    const base = goalsForDay(history, key);
    if (!applies(key)) return { goals: base, delta: 0, reason: null, base };
    if (isFlat(key)) return { goals: base, delta: 0, reason: 'flat', base };
    return { ...adjustTargets(base, plans.get(key), usualForWeek(weekStart(key))), base };
  };

  // Sessions trained on days of the week starting `monday` that count.
  const sessionsInWeek = monday => {
    let n = 0;
    for (let i = 0; i < 7; i++) {
      const k = addDays(monday, i);
      if (applies(k)) n += plans.get(k)?.sessions.length || 0;
    }
    return n;
  };

  // Bank at the start of `key`: deposits in [key−14, key−1] after the last spend.
  const bankAt = (key, lastSpend) => {
    let sum = 0;
    for (let i = 1; i <= BANK_DAYS; i++) {
      const k = addDays(key, -i);
      if (applies(k) && (!lastSpend || k > lastSpend)) sum += plans.get(k)?.deposit || 0;
    }
    return sum;
  };

  // The day's calorie ceiling when a redemption for it is affordable, else null.
  const cheatCeiling = (t, tokens, bank, need = 1) =>
    t.base?.calories && tokens >= need && bank >= MIN_BANK_KCAL
      ? t.goals.calories + Math.min(bank, CHEAT_CAP * t.base.calories)
      : null;

  return { activityFrom, applies, isFlat, usualForWeek, target, sessionsInWeek, bankAt, cheatCeiling, plans };
}

const cheatReason = (tokens, need, bank) =>
  tokens < need ? NO_TOKENS : bank < MIN_BANK_KCAL ? NO_BANK : null;

/* ---------- the replay ---------- */

// opts: { activityRows, activityFrom, flatFrom, fallbackUsual (number, beats fallbackActivity), fallbackActivity, cheatDays: [{ day }] }
export function replay(entries, history, now, opts = {}) {
  const todayKey = localDayKey(now);
  const tomorrowKey = addDays(todayKey, 1);
  const model = activityModel(history, opts);
  const cheatDays = new Set((opts.cheatDays || []).map(c => c?.day).filter(model.applies));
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
  // Tokens and bank: counted only on days the activity rules apply to.
  let tokens = 0, tokensEarned = 0, hitCount = 0, lastSpend = null, week = null, weekHits = 0;
  const earnToken = () => { tokensEarned++; tokens = Math.min(MAX_TOKENS, tokens + 1); };
  for (let key = firstKey; key && key < todayKey; key = addDays(key, 1)) {
    const monday = weekStart(key);
    if (monday !== week) { week = monday; weekHits = 0; }
    const dayEntries = byDay.get(key) || [];
    const t = model.target(key);
    const { verdict, totals, proteinMet } = judgeDay(dayEntries, t.goals, {
      resolveNow: todayKey > addDays(key, UNRESOLVED_DAYS),
    });
    let state = verdict;
    // A valid cheat day not eaten within the normal bands spends the token
    // and the bank; within its ceiling (protein met) it keeps the streak.
    // Still unresolved, it reserves both, so a later redemption can't lean
    // on them and flip once this day resolves; a later hit only refunds.
    const ceiling = cheatDays.has(key) ? model.cheatCeiling(t, tokens, model.bankAt(key, lastSpend)) : null;
    const spend = ceiling !== null && (verdict === 'miss' || verdict === 'unresolved');
    if (spend && verdict === 'miss' && dayEntries.length && totals.calories <= ceiling && atLeast90(totals.protein_g, t.goals.protein_g)) {
      state = 'cheat';
      badges.add('treat_day');
    } else if (verdict === 'hit') {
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

    if (spend) { tokens--; lastSpend = key; }
    if (model.applies(key) && state === 'hit') {
      weekHits++;
      if (++hitCount % HITS_PER_TOKEN === 0) earnToken();
    }
    // Sunday closes the week: a strong week earns a token.
    if (addDays(key, 1) === addDays(monday, 7) && model.applies(monday)) {
      const U = model.usualForWeek(monday);
      if (U > 0 && model.sessionsInWeek(monday) >= U && weekHits >= STRONG_WEEK_HITS) earnToken();
    }
  }

  // Today and tomorrow: judged later, so they use the tokens held now.
  const todayEntries = byDay.get(todayKey) || [];
  const todayTotals = dayTotals(todayEntries);
  const tToday = model.target(todayKey);
  const tTomorrow = model.target(tomorrowKey);
  const todayBurn = (opts.activityRows || []).reduce((sum, r) => r.day !== todayKey ? sum
    : sum + (r.workouts || []).reduce((n, w) => n + (Number(w.burn_kcal) || 0), 0), 0);
  const bankToday = model.bankAt(todayKey, lastSpend);
  const todayCeiling = cheatDays.has(todayKey) ? model.cheatCeiling(tToday, tokens, bankToday) : null;
  // A valid cheat today spends the bank, so tomorrow starts from empty.
  const bank = model.bankAt(tomorrowKey, lastSpend); // shown as-is
  const bankTomorrow = todayCeiling !== null ? model.bankAt(tomorrowKey, todayKey) : bank;
  const tomorrowCeiling = cheatDays.has(tomorrowKey)
    ? model.cheatCeiling(tTomorrow, tokens, bankTomorrow, todayCeiling !== null ? 2 : 1) : null;
  const cheatPlan = [];
  if (cheatDays.has(todayKey)) cheatPlan.push({ day: todayKey, valid: todayCeiling !== null, ceiling: todayCeiling });
  if (cheatDays.has(tomorrowKey)) cheatPlan.push({ day: tomorrowKey, valid: tomorrowCeiling !== null, ceiling: tomorrowCeiling });

  let status = todayStatus(todayEntries, tToday.goals);
  if (todayCeiling !== null && status === 'over' && todayTotals.calories <= todayCeiling) status = 'cheat';

  // The ceilings a redemption would get now (null when not allowed).
  const cheatOffer = {
    today: model.cheatCeiling(tToday, tokens, bankToday),
    tomorrow: model.cheatCeiling(tTomorrow, tokens, bankTomorrow, todayCeiling !== null ? 2 : 1),
  };
  // Workout id -> true for a usual session, false for an extra one, as judged.
  const sessionUsual = new Map();
  for (const [day, d] of model.plans) {
    if (!model.applies(day) || model.isFlat(day)) continue;
    for (const x of d.sessions) sessionUsual.set(x.id, x.usual);
  }

  const targets = new Map();
  if (model.activityFrom) {
    for (let k = model.activityFrom; k <= tomorrowKey; k = addDays(k, 1)) {
      const { goals, delta, reason } = model.target(k);
      targets.set(k, { goals, delta, reason });
    }
  }
  const thisWeek = weekStart(todayKey);
  const weekNow = model.applies(todayKey)
    ? { sessions: model.sessionsInWeek(thisWeek), usual: model.usualForWeek(thisWeek), hits: week === thisWeek ? weekHits : 0 }
    : { sessions: 0, usual: 0, hits: 0 };

  days.set(todayKey, 'today');
  const lv = levelForXp(xp);
  return {
    streak, streakHigh, best, freezes, days, firstKey,
    today: {
      key: todayKey, status, totals: todayTotals, goals: tToday.goals,
      adjust: model.applies(todayKey) && !model.isFlat(todayKey) ? { delta: tToday.delta, reason: tToday.reason } : null,
      cheat: todayCeiling !== null ? { ceiling: todayCeiling } : null,
      burn: todayBurn,
    },
    xp, level: lv.level, levelInto: lv.into, levelNeeded: lv.needed,
    badges, mealsLogged: entries.length,
    targets, tokens, tokensEarned, hitsTowardToken: hitCount % HITS_PER_TOKEN, bank,
    week: weekNow, cheatPlan, cheatOffer, sessionUsual,
    canCheat: {
      today: cheatReason(tokens, 1, bankToday),
      tomorrow: cheatReason(tokens, todayCeiling !== null ? 2 : 1, bankTomorrow),
    },
  };
}

/* ---------- celebrations ---------- */

// What to celebrate since `seen`, and the seen record to store afterwards.
// Levels, badges and tokens earned never go down once celebrated.
export function celebrationsDue(r, seen, now = Date.now()) {
  const derived = [...r.badges];
  const earned = r.tokensEarned || 0;
  if (!seen) {
    return {
      firstRun: true, streakGain: null, streakLost: false, levelUps: [], newBadges: [], newTokens: 0,
      nextSeen: { streak: r.streak, level: r.level, badges: derived, tokens_earned: earned, at: now },
    };
  }
  // A seen record from before tokens existed takes the current count.
  const seenTokens = typeof seen.tokens_earned === 'number' ? seen.tokens_earned : earned;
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
    newTokens: Math.max(0, earned - seenTokens),
    nextSeen: {
      streak: held ? seen.streak : r.streak,
      level: Math.max(seen.level, r.level),
      badges: [...seen.badges, ...newBadges],
      tokens_earned: Math.max(seenTokens, earned),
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
