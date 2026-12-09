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
    if (meals.length) days.push({ label: str(d?.label, 40) || `Day ${i + 1}`, meals });
  }
  return days;
}

export function mealTotals(meal) {
  return sumFoods(meal.items);
}

export function dayTotalsOf(day) {
  return sumFoods((day?.meals || []).flatMap(m => m.items));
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
