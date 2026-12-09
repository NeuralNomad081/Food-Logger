// Habit learning from the user's own entries. Pure: no DOM, no I/O.
//
// Learns when they usually eat each meal, what they usually eat, their real
// breakfast/lunch/snack/dinner split, which past meals fit a meal budget, and
// when to show a dimmed "ghost" meal on the Today screen.

import { localDayKey, addDays, dateFromKey } from './ui.js';
import { SLOTS } from './plans.js';

export const HISTORY_FIT_KCAL = 0.2;
export const HISTORY_FIT_PROTEIN = 0.7;
export const GHOST_LEAD_MIN = 15;
export const HABIT_WINDOW_DAYS = 28;
export const HABIT_MIN_DAYS = 7;
export const TIME_MIN_DAYS = 5;
export const USUAL_MIN_COUNT = 3;

const HISTORY_DAYS = 30;
const DAY_TYPES = ['weekday', 'weekend'];

const isDone = e => e?.analysis?.status === 'done';
const kcalOf = e => Number(e.analysis?.calories) || 0;

// Normalized food-name signature of a finished entry; '' when there is none.
export function mealKey(entry) {
  if (!isDone(entry)) return '';
  const names = (entry.analysis.foods || [])
    .map(f => String(f?.name ?? '').trim().toLowerCase())
    .filter(Boolean);
  return [...new Set(names)].sort().join(' + ');
}

// Minutes since local midnight (0-1439).
export function localMinutes(ts) {
  const d = new Date(ts);
  return d.getHours() * 60 + d.getMinutes();
}

export function dayType(dayKey) {
  const dow = dateFromKey(dayKey).getDay();
  return dow === 0 || dow === 6 ? 'weekend' : 'weekday';
}

const median = nums => {
  const s = [...nums].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
};

const groupBy = (items, keyFn) => {
  const m = new Map();
  for (const it of items) {
    const k = keyFn(it);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(it);
  }
  return m;
};

const latest = list => list.reduce((a, b) => (b.timestamp > a.timestamp ? b : a));

// Habits = { ready, times: {weekday|weekend: {slot: minutes}},
//            usual: {weekday|weekend: {slot: entry}}, split: shares | null }
// hitDays: Set of day keys the replay judged 'hit'.
export function learnHabits(entries, now, { hitDays = new Set() } = {}) {
  const today = localDayKey(now);
  const from = addDays(today, -HABIT_WINDOW_DAYS);
  const ready = new Set(entries.map(e => localDayKey(e.timestamp))).size >= HABIT_MIN_DAYS;

  const inWindow = entries.filter(e => {
    const k = localDayKey(e.timestamp);
    return isDone(e) && k >= from && k < today && SLOTS.includes(e.meal);
  });
  const times = { weekday: {}, weekend: {} };
  const usual = { weekday: {}, weekend: {} };

  for (const type of DAY_TYPES) {
    const ofType = inWindow.filter(e => dayType(localDayKey(e.timestamp)) === type);
    for (const slot of SLOTS) {
      const inSlot = ofType.filter(e => e.meal === slot);

      // First entry of each day, then the median across days.
      const firsts = [...groupBy(inSlot, e => localDayKey(e.timestamp)).values()]
        .map(list => Math.min(...list.map(e => localMinutes(e.timestamp))));
      if (firsts.length >= TIME_MIN_DAYS) times[type][slot] = median(firsts);

      let best = null;
      for (const [key, list] of groupBy(inSlot.filter(e => mealKey(e)), mealKey)) {
        if (list.length < USUAL_MIN_COUNT) continue;
        const rep = latest(list);
        if (!best || list.length > best.count || (list.length === best.count && rep.timestamp > best.rep.timestamp)) {
          best = { key, count: list.length, rep };
        }
      }
      if (best) usual[type][slot] = best.rep;
    }
  }

  // Split: mean per-slot kcal share over hit days, normalized to sum 1.
  const sums = Object.fromEntries(SLOTS.map(s => [s, 0]));
  let days = 0;
  for (const [day, list] of groupBy(inWindow, e => localDayKey(e.timestamp))) {
    if (!hitDays.has(day)) continue;
    const total = list.reduce((a, e) => a + kcalOf(e), 0);
    if (total <= 0) continue;
    days++;
    for (const e of list) sums[e.meal] += kcalOf(e) / total;
  }
  let split = null;
  if (days >= HABIT_MIN_DAYS) {
    const mean = Object.fromEntries(SLOTS.map(s => [s, sums[s] / days]));
    const sum = SLOTS.reduce((a, s) => a + mean[s], 0);
    if (sum > 0) split = Object.fromEntries(SLOTS.map(s => [s, mean[s] / sum]));
  }

  return { ready, times, usual, split };
}

// Past meals in `slot` (last 30 days) that fit `budget`, most eaten first.
export function historyOptions(entries, slot, budget, now, { exclude = new Set(), limit = 2 } = {}) {
  const today = localDayKey(now);
  const from = addDays(today, -HISTORY_DAYS);
  const recent = entries.filter(e => {
    const k = localDayKey(e.timestamp);
    return isDone(e) && k >= from && k <= today && mealKey(e);
  });
  const eatenToday = new Set(recent.filter(e => localDayKey(e.timestamp) === today).map(mealKey));

  const out = [];
  for (const [key, list] of groupBy(recent.filter(e => e.meal === slot), mealKey)) {
    if (exclude.has(key) || eatenToday.has(key)) continue;
    const entry = latest(list);
    const kcal = kcalOf(entry);
    if (Math.abs(kcal - budget.calories) > HISTORY_FIT_KCAL * budget.calories) continue;
    if (budget.protein_g > 0 && (Number(entry.analysis.protein_g) || 0) < HISTORY_FIT_PROTEIN * budget.protein_g) continue;
    out.push({ key, entry, count: list.length, diff: Math.abs(kcal - budget.calories) });
  }
  out.sort((a, b) => b.count - a.count || a.diff - b.diff);
  return out.slice(0, limit).map(({ key, entry, count }) => ({ key, entry, count }));
}

// The dimmed meal to show for an empty slot, or null.
export function ghostFor(habits, slot, now, planMeal) {
  if (!habits?.ready) return null;
  const type = dayType(localDayKey(now));
  const at = habits.times?.[type]?.[slot];
  if (at == null || localMinutes(now) < at - GHOST_LEAD_MIN) return null;
  if (planMeal) return { kind: 'plan', meal: planMeal, at };
  const entry = habits.usual?.[type]?.[slot];
  return entry ? { kind: 'usual', entry, at } : null;
}
