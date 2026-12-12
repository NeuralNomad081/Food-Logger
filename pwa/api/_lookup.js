/*
 * Resolve the vision model's foods against public.foods (via the
 * search_foods RPC) and scale per-100 g values to the estimated grams.
 * Priority per food: scanned barcode product → branded product (off, then
 * a live Open Food Facts search when opts.liveOff) → Indian recipe (indb) →
 * generic food (USDA fndds/sr_legacy, IFCT) → the model's own estimate.
 * A branded match must name what was said (productScore), not just share
 * the brand. Underscore prefix: not a Vercel route.
 */
import { clampGrams, scaleFood, NUTRIENT_KEYS } from '../nutrition.js';
import { productScore, liveOffMatch } from './_off.js';

export const MATCH_THRESHOLD = 0.45;
// Candidates fetched per search; the first that passes every check wins.
const CANDIDATES = 5;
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

// --- Name coverage -------------------------------------------------------
// Trigram scores rate "bread" inside "Bread upma" at 1.0, so a match must
// also not name anything the model didn't: every word of the food's name
// (one of its spellings, e.g. "Potato paratha (Aloo ka paratha)") has to
// appear in what the model said. Generic foods are checked on their head,
// the part before the first comma ("Egg" of "Egg, whole, boiled").
const STOPWORDS = new Set(['a', 'an', 'and', 'or', 'of', 'with', 'in', 'the', 'ka', 'ki', 'ke', 'nfs']);
const tokens = s => String(s ?? '').toLowerCase().match(/[a-z]+(?:\/[a-z]+)*/g) ?? [];

function sameWord(a, b) {
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (long === `${short}s` || long === `${short}es`) return true; // egg/eggs
  return short.length >= 4 && long.startsWith(short) && long.length - short.length <= 2; // rajma/rajmah
}

export function coversName(said, name) {
  const words = tokens(said);
  const text = String(name ?? '');
  const spellings = [text.replace(/\([^)]*\)/g, ' '), ...[...text.matchAll(/\(([^)]*)\)/g)].map(m => m[1])];
  return spellings.some(sp => {
    const groups = tokens(sp).map(t => t.split('/')).filter(alts => !alts.every(w => STOPWORDS.has(w)));
    return groups.length > 0 && groups.every(alts => alts.some(w => words.some(x => sameWord(w, x))));
  });
}

const headOf = name => String(name ?? '').split(',')[0];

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
      serving_g: Number(match.serving_g) > 0 ? Number(match.serving_g) : null,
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

async function search(supabase, q, sources, name, log) {
  if (!q) return [];
  try {
    const { data, error } = await supabase.rpc('search_foods', { q, n: CANDIDATES, sources });
    if (error) throw new Error(error.message);
    return data ?? [];
  } catch (err) {
    log.warn('food lookup failed', { name, sources: sources.join(','), detail: err.message });
    return [];
  }
}

async function findMatch(supabase, item, products, log, opts) {
  const product = Number.isInteger(item.product) ? products[item.product - 1] : null;
  if (product) return { ...product, score: 1 };
  const tiers = [
    item.brand ? { q: `${item.brand} ${item.name}`, sources: ['off'], named: m => productScore(item.brand, item.name, m) !== null } : null,
    { q: item.name, sources: ['indb'], named: m => coversName(item.name, m.name) },
    { q: item.usda_query || item.name, sources: GENERIC_SOURCES,
      named: m => coversName(`${item.name} ${item.usda_query ?? ''}`, headOf(m.name)) },
  ].filter(Boolean);
  for (const [i, tier] of tiers.entries()) {
    for (const match of await search(supabase, tier.q, tier.sources, item.name, log)) {
      if (!pickMatch([match]) || !tier.named(match)) continue;
      if (!isPlausible(item, match)) {
        log.info('match rejected', { name: item.name, match: match.id, reason: 'calories' });
        continue;
      }
      return match;
    }
    // A branded food not in our copy of Open Food Facts: ask OFF itself.
    if (i === 0 && item.brand && opts?.liveOff) {
      const live = await liveOffMatch(supabase, item, log, opts.offOpts);
      if (live && isPlausible(item, live)) return live;
      if (live) log.info('match rejected', { name: item.name, match: live.id, reason: 'calories' });
    }
  }
  return null;
}

export async function lookupFoods(supabase, items, products, log, opts = {}) {
  const foods = await Promise.all(items.map(async item => resolveFood(item, await findMatch(supabase, item, products, log, opts))));
  const counts = {};
  for (const f of foods) counts[f.source] = (counts[f.source] || 0) + 1;
  log.info('lookup', counts);
  return foods;
}
