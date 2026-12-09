// Per-meal budgets for the Today screen. Pure: no DOM, no I/O.
//
// A day's goal is split into slot "shares" (summing to 1). A slot that is
// logged keeps share x goal. A skipped slot gets nothing. Whatever the day has
// left (goal minus everything eaten) is shared out among the still-open slots
// in proportion to their shares, so skipping or over-eating one meal moves the
// others. Snack only counts as open while breakfast or lunch is open; once
// dinner is the only open main meal the snack share folds into it and dinner
// gets exactly what is left.

import { NUTRIENT_KEYS, sumFoods } from './nutrition.js';
import { SLOTS, SLOT_LABEL, mealTotals } from './plans.js';

export const DEFAULT_SPLIT = { breakfast: 0.25, lunch: 0.35, snack: 0.10, dinner: 0.30 };
export const MAIN_SLOTS = ['breakfast', 'lunch', 'dinner'];
export const SKIP_KEEP_DAYS = 14;

const zeroTotals = () => Object.fromEntries(NUTRIENT_KEYS.map(k => [k, 0]));

// A plan day as shares: each slot's kcal over the day's kcal. Slots the day
// lacks get 0. Null when the day has no calories to divide by.
export function sharesFromPlanDay(planDay) {
  const meals = planDay?.meals || [];
  const perSlot = Object.fromEntries(SLOTS.map(s => [s, 0]));
  for (const m of meals) {
    if (m && SLOTS.includes(m.slot)) perSlot[m.slot] += mealTotals(m).calories;
  }
  const total = SLOTS.reduce((a, s) => a + perSlot[s], 0);
  if (!(total > 0)) return null;
  return Object.fromEntries(SLOTS.map(s => [s, perSlot[s] / total]));
}

// Plan day first, then the learned split, then the default.
export function pickShares({ planDay, learned } = {}) {
  const plan = sharesFromPlanDay(planDay);
  if (plan) return { shares: plan, source: 'plan' };
  if (learned) return { shares: learned, source: 'learned' };
  return { shares: DEFAULT_SPLIT, source: 'default' };
}

// -> { [slot]: { state: 'logged' | 'skipped' | 'open', eaten, budget } }
// `entries` are today's app entries (`meal`, `analysis`). A slot is 'logged'
// with any entry, even a pending one; `eaten` sums only analysis.status ===
// 'done'. Budgets are unrounded numbers. Only macros set (> 0) in `goals` get
// a budget; the rest are 0, so every Totals object has all four keys.
// An open main meal with share 0 uses its DEFAULT_SPLIT share, so it still
// gets a budget while the day has calories left. Snack with share 0 gets 0.
export function slotBudgets({ goals, entries = [], skipped = [], shares = DEFAULT_SPLIT }) {
  const goalOf = Object.fromEntries(NUTRIENT_KEYS.map(k => {
    const v = Number(goals?.[k]);
    return [k, v > 0 ? v : 0];
  }));
  const out = {};
  const eatenAll = zeroTotals();
  for (const slot of SLOTS) {
    const mine = entries.filter(x => x.meal === slot);
    const done = mine.filter(x => x.analysis?.status === 'done').map(x => x.analysis);
    const eaten = sumFoods(done);
    for (const k of NUTRIENT_KEYS) eatenAll[k] += eaten[k];
    const state = mine.length ? 'logged' : skipped.includes(slot) ? 'skipped' : 'open';
    out[slot] = { state, eaten, budget: zeroTotals() };
  }
  const mainOpen = MAIN_SLOTS.some(s => s !== 'dinner' && out[s].state === 'open');
  const isOpen = slot => out[slot].state === 'open' && (slot !== 'snack' || mainOpen);
  const openSlots = SLOTS.filter(isOpen);
  // An open main meal whose share is 0 (a learned split that never has
  // breakfast, a plan without dinner) falls back to its default share so it
  // still gets a real budget.
  const openShareOf = slot => {
    const own = Number(shares[slot]) || 0;
    return own > 0 || !MAIN_SLOTS.includes(slot) ? own : DEFAULT_SPLIT[slot];
  };
  const openShare = openSlots.reduce((a, s) => a + openShareOf(s), 0);
  for (const slot of SLOTS) {
    const share = Number(shares[slot]) || 0;
    for (const k of NUTRIENT_KEYS) {
      let b = 0;
      if (out[slot].state === 'logged') b = share * goalOf[k];
      else if (isOpen(slot) && openShare > 0) b = Math.max(0, goalOf[k] - eatenAll[k]) * openShareOf(slot) / openShare;
      out[slot].budget[k] = b;
    }
  }
  return out;
}

// The first main meal neither logged nor skipped, or null once all are settled.
export function nextSlot({ entries = [], skipped = [] }) {
  return MAIN_SLOTS.find(s => !skipped.includes(s) && !entries.some(x => x.meal === s)) || null;
}

// Drop skip records ('YYYY-MM-DD' keys) older than SKIP_KEEP_DAYS before today.
export function pruneSkipped(map, todayKey) {
  const t = Date.parse(`${todayKey}T00:00:00Z`);
  const cutoff = new Date(t - SKIP_KEEP_DAYS * 86400000).toISOString().slice(0, 10);
  const out = {};
  for (const [k, v] of Object.entries(map || {})) if (k >= cutoff) out[k] = v;
  return out;
}

// The Today screen's slot rows, in SLOTS order:
// [{ slot, label, state, eaten, budget, entries, ghost, showSuggest }].
// `entries` are today's (any order); each row lists its own oldest first.
// `ghostOf(slot)` is asked only for open main meals (snacks never get one).
// The "What should I eat?" button sits on the next main meal, and only when
// there is a calorie goal to suggest against.
export function todaySlots({ goals, entries = [], skipped = [], shares = DEFAULT_SPLIT, ghostOf = () => null }) {
  const budgets = slotBudgets({ goals, entries, skipped, shares });
  const next = Number(goals?.calories) > 0 ? nextSlot({ entries, skipped }) : null;
  return SLOTS.map(slot => {
    const b = budgets[slot];
    const mine = entries.filter(x => x.meal === slot).sort((x, y) => x.timestamp - y.timestamp);
    const main = MAIN_SLOTS.includes(slot);
    return {
      slot, label: SLOT_LABEL[slot], state: b.state, eaten: b.eaten, budget: b.budget, entries: mine,
      ghost: main && b.state === 'open' ? ghostOf(slot) || null : null,
      showSuggest: slot === next,
    };
  });
}

// Today's plan meal for a slot (the first one), or null.
export function planMealFor(planDay, slot) {
  return (planDay?.meals || []).find(m => m?.slot === slot) || null;
}

// Skip or un-skip a main meal for `todayKey`, pruned to SKIP_KEEP_DAYS.
// Returns a new map; the input is not changed.
export function toggleSkipped(map, todayKey, slot) {
  const day = Array.isArray(map?.[todayKey]) ? map[todayKey] : [];
  const nextDay = day.includes(slot) ? day.filter(s => s !== slot) : [...day, slot];
  const out = { ...(map || {}) };
  if (nextDay.length) out[todayKey] = nextDay;
  else delete out[todayKey];
  return pruneSkipped(out, todayKey);
}

// Length (0-100) of the gauge's burn arc: today's burn against the base goal.
export function burnArcPct(burn, goal) {
  const b = Number(burn) || 0;
  const g = Number(goal) || 0;
  if (b <= 0 || g <= 0) return 0;
  return Math.min(100, (b / g) * 100);
}
