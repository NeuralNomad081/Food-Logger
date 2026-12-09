/*
 * Nutrition math shared by the browser (editor recalculation) and the
 * server (api/analyze.js). Pure functions, no imports.
 *
 * A "food" in an analysis may carry per100 = {calories, protein_g, carbs_g,
 * fat_g} (values per 100 g) and grams; its own nutrient values are then
 * per100 scaled to grams.
 */

export const NUTRIENT_KEYS = ['calories', 'protein_g', 'carbs_g', 'fat_g'];

const MIN_GRAMS = 1;
const MAX_GRAMS = 2000;

function round1(x) {
  return Math.round(x * 10) / 10;
}

// Grams from a number or numeric string ("200g" → 200). null when unusable.
export function clampGrams(g) {
  const n = typeof g === 'number' ? g : parseFloat(g);
  if (!Number.isFinite(n) || n <= 0) return null;
  return round1(Math.min(Math.max(n, MIN_GRAMS), MAX_GRAMS));
}

// A copy of food scaled to grams, or food itself when it can't be scaled.
export function scaleFood(food, grams) {
  const g = clampGrams(grams);
  if (!food?.per100 || g === null) return food;
  const out = { ...food, grams: g };
  for (const k of NUTRIENT_KEYS) out[k] = round1((Number(food.per100[k]) || 0) * g / 100);
  return out;
}

export function sumFoods(foods) {
  const total = Object.fromEntries(NUTRIENT_KEYS.map(k => [k, 0]));
  for (const f of foods || []) {
    for (const k of NUTRIENT_KEYS) {
      const v = Number(f?.[k]);
      if (Number.isFinite(v)) total[k] += v;
    }
  }
  for (const k of NUTRIENT_KEYS) total[k] = round1(total[k]);
  return total;
}

// Each food's share of a meal's calories, for the breakdown chart: largest
// first, at most `max` slices (the tail folded into "Other"), whole
// percentages that sum to exactly 100 (largest-remainder rounding).
export function foodShares(foods, max = 6) {
  let list = (foods || [])
    .map(f => ({ name: String(f?.name ?? ''), calories: Number(f?.calories) }))
    .filter(f => Number.isFinite(f.calories) && f.calories > 0)
    .sort((a, b) => b.calories - a.calories);
  if (list.length > max) {
    const rest = list.slice(max - 1).reduce((s, f) => s + f.calories, 0);
    list = [...list.slice(0, max - 1), { name: 'Other', calories: rest }];
  }
  const total = list.reduce((s, f) => s + f.calories, 0);
  if (!total) return [];
  const raw = list.map(f => (f.calories / total) * 100);
  const pcts = raw.map(Math.floor);
  let left = 100 - pcts.reduce((s, p) => s + p, 0);
  const order = raw.map((r, i) => [r - Math.floor(r), i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (const [, i] of order) { if (left <= 0) break; pcts[i]++; left--; }
  return list.map((f, i) => ({ ...f, pct: pcts[i] }));
}
