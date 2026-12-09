/*
 * Resolve the vision model's foods against public.foods (via the
 * search_foods RPC) and scale per-100 g values to the estimated grams.
 * Priority per food: scanned barcode product → branded product (off) →
 * Indian recipe (indb) → generic food (USDA fndds/sr_legacy, IFCT) →
 * the model's own estimate. Underscore prefix: not a Vercel route.
 */
import { clampGrams, scaleFood, NUTRIENT_KEYS } from '../nutrition.js';

export const MATCH_THRESHOLD = 0.45;
// Recipes must also resemble the food as a whole name: word similarity
// alone scores "Egg" inside "Egg curry" at 1.0.
export const RECIPE_MIN_NAME_SCORE = 0.55;
// A match whose kcal/100 g is this many times off the model's own estimate
// is treated as the wrong food (raw vs cooked, dry vs prepared).
export const MAX_KCAL_RATIO = 2.5;

const GENERIC_SOURCES = ['fndds', 'sr_legacy', 'ifct'];
const round1 = x => Math.round(x * 10) / 10;

export function pickMatch(candidates) {
  return candidates.find(c => c && c.score >= MATCH_THRESHOLD) ?? null;
}

// Does the match's energy density agree, roughly, with the model's estimate?
export function isPlausible(item, match) {
  const g = clampGrams(item.grams);
  const kcal = Number(item.calories);
  if (!g || !(kcal > 0)) return true; // nothing to compare against
  const implied = kcal * 100 / g;
  const db = Number(match.calories) || 0;
  if (Math.max(implied, db) < 40) return true; // both near zero (water, tea)
  return Math.max(implied, db) / Math.max(Math.min(implied, db), 1) <= MAX_KCAL_RATIO;
}

function nutrients(src) {
  return Object.fromEntries(NUTRIENT_KEYS.map(k => [k, Number(src?.[k]) || 0]));
}

export function resolveFood(item, match) {
  const g = clampGrams(item.grams);
  const base = { name: item.name, quantity: item.quantity };
  if (match && g !== null) {
    return scaleFood({
      ...base,
      per100: nutrients(match),
      source: match.source,
      food_id: match.id,
      matched_name: match.brand ? `${match.brand} ${match.name}` : match.name,
    }, g);
  }
  const own = nutrients(item);
  return {
    ...base,
    grams: g,
    ...own,
    per100: g ? Object.fromEntries(NUTRIENT_KEYS.map(k => [k, round1(own[k] * 100 / g)])) : null,
    source: 'ai',
    food_id: null,
    matched_name: null,
  };
}

async function topMatch(supabase, q, sources, name, log) {
  if (!q) return null;
  try {
    const { data, error } = await supabase.rpc('search_foods', { q, n: 1, sources });
    if (error) throw new Error(error.message);
    return data?.[0] ?? null;
  } catch (err) {
    log.warn('food lookup failed', { name, sources: sources.join(','), detail: err.message });
    return null;
  }
}

async function findMatch(supabase, item, products, log) {
  const product = Number.isInteger(item.product) ? products[item.product - 1] : null;
  if (product) return { ...product, score: 1 };
  const tiers = [
    item.brand ? { q: `${item.brand} ${item.name}`, sources: ['off'] } : null,
    { q: item.name, sources: ['indb'], minNameScore: RECIPE_MIN_NAME_SCORE },
    { q: item.usda_query || item.name, sources: GENERIC_SOURCES },
  ].filter(Boolean);
  for (const tier of tiers) {
    const match = pickMatch([await topMatch(supabase, tier.q, tier.sources, item.name, log)]);
    if (!match) continue;
    if (tier.minNameScore && !((match.name_score ?? 0) >= tier.minNameScore)) continue;
    if (!isPlausible(item, match)) {
      log.info('match rejected', { name: item.name, match: match.id, reason: 'calories' });
      continue;
    }
    return match;
  }
  return null;
}

export async function lookupFoods(supabase, items, products, log) {
  const foods = await Promise.all(items.map(async item => resolveFood(item, await findMatch(supabase, item, products, log))));
  const counts = {};
  for (const f of foods) counts[f.source] = (counts[f.source] || 0) + 1;
  log.info('lookup', counts);
  return foods;
}
