/*
 * Meal-plan shape and helpers shared by the browser (Plan tab) and the
 * server (api/plan.js builds plans, api/_review.js compares a day to its plan).
 * Pure functions; imports only nutrition.js.
 *
 * plan.days: [{ label, meals: [{ slot, name, items: [{ name, quantity,
 *   calories, protein_g, carbs_g, fat_g }] }] }]
 */
import { NUTRIENT_KEYS, sumFoods } from './nutrition.js';

export const SLOTS = ['breakfast', 'lunch', 'snack', 'dinner'];
export const SLOT_LABEL = { breakfast: 'Breakfast', lunch: 'Lunch', snack: 'Snack', dinner: 'Dinner' };
export const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
export const MAX_DAYS = 7;

const str = (v, max) => String(v ?? '').trim().slice(0, max);
const num = v => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 10) / 10 : 0;
};

// A clean copy of plan days from any (AI or user) input. Drops empty meals
// and days; caps sizes so a bad response can't bloat the row.
export function normalizeDays(rawDays) {
  const days = [];
  for (const [i, d] of (Array.isArray(rawDays) ? rawDays : []).slice(0, MAX_DAYS).entries()) {
    const meals = [];
    for (const m of (Array.isArray(d?.meals) ? d.meals : []).slice(0, 8)) {
      const slot = SLOTS.includes(m?.slot) ? m.slot : 'snack';
      const items = (Array.isArray(m?.items) ? m.items : []).slice(0, 12).map(it => {
        const item = { name: str(it?.name, 80), quantity: str(it?.quantity, 60) };
        for (const k of NUTRIENT_KEYS) item[k] = num(it?.[k]);
        return item;
      }).filter(it => it.name);
      if (!items.length) continue;
      meals.push({ slot, name: str(m?.name, 80) || SLOT_LABEL[slot], items });
    }
    if (!meals.length) continue;
    const day = { label: str(d?.label, 40) || `Day ${i + 1}`, meals };
    const off = d?.off;
    if (off && Number.isFinite(off.calories) && Number.isFinite(off.protein_g)) {
      day.off = { calories: off.calories, protein_g: off.protein_g };
    }
    days.push(day);
  }
  return days;
}

export function mealTotals(meal) {
  return sumFoods(meal.items);
}

export function dayTotalsOf(day) {
  return sumFoods((day?.meals || []).flatMap(m => m.items));
}

// Fitting a generated day onto the calorie target. The model's arithmetic is
// not trusted: portions are scaled, and days the clamp cannot fix are retried.
export const FIT_CLAMP = [0.75, 1.25];
export const FIT_GRAMS_ONLY = 0.15; // beyond this the household measure no longer fits
export const FIT_TOLERANCE = 0.01;
export const FIT_PROTEIN_MIN = 0.95;

const GRAMS_RE = /(\d+(?:\.\d+)?)\s*g\b/;
const pctOff = (actual, target) => Math.round((actual - target) / target * 100);

// target = { calories, protein_g? }. Returns { day, scale, needsRetry, off }:
// `off` is the signed whole-number % difference when the fitted day is still
// outside tolerance, else null. Pure; does not mutate `day`.
export function fitDayToTarget(day, target) {
  const total = dayTotalsOf(day).calories;
  if (!total) return { day, scale: 1, needsRetry: true, off: { calories: -100, protein_g: -100 } };
  const s = Math.min(FIT_CLAMP[1], Math.max(FIT_CLAMP[0], target.calories / total));
  const gramsOnly = Math.abs(s - 1) > FIT_GRAMS_ONLY;
  const fitted = {
    ...day,
    meals: day.meals.map(m => ({
      ...m,
      items: m.items.map(it => {
        const out = { ...it };
        for (const k of NUTRIENT_KEYS) out[k] = Math.round((Number(it[k]) || 0) * s * 10) / 10;
        const g = GRAMS_RE.exec(it.quantity || '');
        if (g) {
          const grams = `${Math.round(Number(g[1]) * s)} g`;
          out.quantity = gramsOnly ? grams : it.quantity.replace(GRAMS_RE, grams);
        }
        return out;
      }),
    })),
  };
  const t = dayTotalsOf(fitted);
  const kcalMiss = Math.abs(t.calories - target.calories) / target.calories > FIT_TOLERANCE;
  const proteinMiss = !!target.protein_g && t.protein_g < FIT_PROTEIN_MIN * target.protein_g;
  const needsRetry = kcalMiss || proteinMiss;
  const off = needsRetry ? {
    calories: pctOff(t.calories, target.calories),
    protein_g: target.protein_g ? pctOff(t.protein_g, target.protein_g) : 0,
  } : null;
  return { day: fitted, scale: s, needsRetry, off };
}

// AI output never carries a trustworthy `off` (only fitting sets it): drop any
// the model invented. normalizeDays keeps `off` so saved plans round-trip.
export function stripOff(days) {
  return (days || []).map(({ off, ...d }) => d);
}

// Of two fits of the same day, the one nearer the calorie target (a day with
// no `off` counts as 0). A tie keeps the first.
export function betterFit(first, second) {
  const miss = f => Math.abs(f?.off?.calories || 0);
  return miss(second) < miss(first) ? second : first;
}

// Text for the amber line under a day that missed the target after fitting.
export function offLabel(off) {
  const protein = off.protein_g < 0 ? Math.abs(off.protein_g) : 0;
  if (off.protein_g < 0 && Math.abs(off.calories) <= FIT_TOLERANCE * 100) return `This day is ${protein} % under protein target`;
  return `This day is ${Math.abs(off.calories)} % ${off.calories < 0 ? 'under' : 'over'} target`
    + (protein ? `, protein ${off.protein_g} %` : '');
}

// Retry prompt for days that still missed after fitting. `missed` is
// [{ label, calories, protein_g }] (the totals the model produced).
export function retryPrompt(missed, target, headerLines = []) {
  const lines = missed.map(d => `"${d.label}" came to ${Math.round(d.calories)} kcal, ${Math.round(d.protein_g)} g protein; rewrite it to ${target.calories} kcal`
    + (target.protein_g ? `, at least ${target.protein_g} g protein.` : '.'));
  return [...headerLines, ...lines].join('\n');
}

// Weekday index 0 = Monday for a 'YYYY-MM-DD' date.
function weekdayIndex(dayStr) {
  return (new Date(`${dayStr}T00:00:00Z`).getUTCDay() + 6) % 7;
}

// Which plan day applies on a local date ('YYYY-MM-DD'). A 7-day plan maps to
// weekdays (Day 1 = Monday); shorter plans cycle from the day they were made.
export function planDayIndex(plan, dayStr) {
  const n = plan?.days?.length || 0;
  if (!n) return -1;
  if (n === 7) return weekdayIndex(dayStr);
  const start = String(plan.created_at || '').slice(0, 10) || dayStr;
  const diff = Math.round((Date.parse(`${dayStr}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86400000);
  return ((diff % n) + n) % n;
}

// Plain-text plan day for AI prompts.
export function describePlanDay(day) {
  if (!day) return 'No meal plan for this day.';
  return day.meals.map(m => `${SLOT_LABEL[m.slot]} (${m.name}): `
    + m.items.map(i => `${i.name}${i.quantity ? ` ${i.quantity}` : ''}`).join(', ')
    + ` = ${Math.round(mealTotals(m).calories)} kcal`).join('\n');
}
