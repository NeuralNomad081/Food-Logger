/*
 * Open Food Facts lookups: by barcode (api/analyze.js) and by brand + name
 * (live search when a branded food isn't in public.foods yet). Products are
 * cached in public.foods (source 'off'), so each is fetched from OFF once.
 * Underscore prefix: Vercel does not expose this file as a route.
 * Data © Open Food Facts contributors, ODbL.
 */
import { isValidBarcode } from '../barcode.js';

const OFF_PRODUCT_URL = 'https://world.openfoodfacts.org/api/v2/product/';
// Full-text search (rate-limited by OFF to about 10 a minute) and the newer
// search-a-licious service, used when the first fails.
const OFF_SEARCH_URL = 'https://world.openfoodfacts.org/cgi/search.pl';
const OFF_SAL_URL = 'https://search.openfoodfacts.org/search';
const FIELDS = 'code,product_name,brands,nutriments,serving_quantity';
const SEARCH_SIZE = 12;

const round1 = x => Math.round(x * 10) / 10;

function num(v) {
  const n = Number(v);
  return v !== undefined && v !== null && v !== '' && Number.isFinite(n) ? n : null;
}

// Product as a foods row, or null when unknown, unusable or OFF is unreachable.
export async function fetchOffProduct(code, { fetchImpl = fetch, userAgent = 'FoodLogger/1.0', timeoutMs = 4000 } = {}) {
  try {
    const res = await fetchImpl(`${OFF_PRODUCT_URL}${encodeURIComponent(code)}?fields=${FIELDS}`, {
      headers: { 'User-Agent': userAgent, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const body = await res.json();
    if (body?.status !== 1 || !body.product) return null;
    return offRow({ ...body.product, code });
  } catch {
    return null;
  }
}

// An OFF product as a foods row, or null when unnamed or its energy is
// missing or implausible. With complete, all four nutrients must be given
// (a search hit with gaps would undercount; a scanned barcode is kept).
export function offRow(p, { complete = false } = {}) {
  const code = String(p?.code ?? '').trim();
  const n = p?.nutriments || {};
  const kcal = num(n['energy-kcal_100g']) ?? (num(n.energy_100g) !== null ? n.energy_100g / 4.184 : null);
  const name = String(p?.product_name || '').trim();
  if (!code || kcal === null || kcal < 0 || kcal > 900 || !name) return null;
  const macros = [num(n.proteins_100g), num(n.carbohydrates_100g), num(n.fat_100g)].map(v => (v === null ? null : round1(v)));
  if (complete && macros.some(v => v === null || v < 0 || v > 100)) return null;
  const brands = Array.isArray(p.brands) ? p.brands : String(p.brands || '').split(',');
  const serving = num(p.serving_quantity);
  return {
    id: `off:${code}`, source: 'off', source_id: code, name,
    brand: String(brands[0] || '').replace(/^[a-z]{2}:/, '').trim() || null,
    calories: round1(kcal),
    protein_g: macros[0] ?? 0,
    carbs_g: macros[1] ?? 0,
    fat_g: macros[2] ?? 0,
    serving_g: serving > 0 && serving <= 2000 ? serving : null,
  };
}

/* ---------- search by brand + name ---------- */

// Words that say nothing about which product it is.
const FILLER = new Set(['the', 'and', 'with', 'of', 'a', 'in', 'for', 'flavour', 'flavor', 'flavoured', 'flavored',
  'pack', 'new', 'g', 'gm', 'gms', 'ml', 'x', 'pcs', 'piece', 'pieces']);
const wordsOf = s => String(s ?? '').toLowerCase().match(/[a-z0-9]+/g) ?? [];
const squash = s => wordsOf(s).join('');

function sameWord(a, b) {
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (long === `${short}s` || long === `${short}es`) return true;
  return short.length >= 4 && long.startsWith(short) && long.length - short.length <= 3;
}

// Words of s that aren't filler or part of the brand ("super you" for SuperYou).
function coreWords(s, brand) {
  const b = squash(brand);
  return wordsOf(s).filter(w => !FILLER.has(w) && !(b && w.length >= 2 && b.includes(w)));
}

/*
 * How well product matches what was said (brand + name), or null when it
 * doesn't: the brand must agree and most of the words said must be in the
 * product's name (so "protein milk" never becomes "Protein Lassi").
 */
export function productScore(brand, name, product) {
  const b = squash(brand);
  const pbrand = squash(product.brand);
  const pb = pbrand + squash(product.brands_text);
  const pn = squash(product.name);
  if (b && !(pb.includes(b) || (pbrand.length >= 3 && b.includes(pbrand)) || pn.includes(b))) return null;
  const said = coreWords(name, brand);
  const has = coreWords(product.name, product.brand || brand);
  if (!said.length || !has.length) return null;
  const saidCovered = said.filter(w => has.some(x => sameWord(w, x))).length / said.length;
  if (saidCovered < 0.6) return null;
  const hasCovered = has.filter(w => said.some(x => sameWord(w, x))).length / has.length;
  return saidCovered + hasCovered + (product.serving_g ? 0.05 : 0);
}

// Best of rows for { brand, name }, or null.
export function pickOffProduct(item, rows) {
  let best = null;
  for (const row of rows) {
    const score = productScore(item.brand, item.name, row);
    if (score !== null && (!best || score > best.score)) best = { row, score };
  }
  return best?.row ?? null;
}

async function getJSON(url, { fetchImpl, userAgent, timeoutMs }) {
  const res = await fetchImpl(url, {
    headers: { 'User-Agent': userAgent, Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`OFF HTTP ${res.status}`);
  return res.json(); // throws on an HTML error page
}

// Products for a text query, as complete foods rows ([] when OFF is unreachable).
// search-a-licious needs every word to match, so it gets the words OR-ed
// (relevance-ranked); pickOffProduct then insists on brand and name.
export async function searchOffProducts(query, { fetchImpl = fetch, userAgent = 'FoodLogger/1.0', timeoutMs = 6000, log } = {}) {
  const q = encodeURIComponent(query);
  const opts = { fetchImpl, userAgent, timeoutMs };
  const toRows = list => (Array.isArray(list) ? list : []).map(p => {
    const row = offRow(p, { complete: true });
    return row && { ...row, brands_text: Array.isArray(p.brands) ? p.brands.join(' ') : String(p.brands || '') };
  }).filter(Boolean);
  try {
    const body = await getJSON(`${OFF_SEARCH_URL}?search_terms=${q}&search_simple=1&json=1&page_size=${SEARCH_SIZE}&fields=${FIELDS}`, opts);
    const rows = toRows(body?.products);
    if (rows.length) return rows;
  } catch (err) {
    log?.warn('off search failed', { detail: err.message });
  }
  try {
    const anyWord = encodeURIComponent([...new Set(wordsOf(query).filter(w => !FILLER.has(w)))].join(' OR '));
    const body = await getJSON(`${OFF_SAL_URL}?q=${anyWord}&page_size=30&fields=${FIELDS}`, opts);
    return toRows(body?.hits);
  } catch (err) {
    log?.warn('off search-a-licious failed', { detail: err.message });
    return [];
  }
}

/*
 * Live Open Food Facts match for a branded food not found in public.foods:
 * search, pick the product that matches what was said, cache it. null when
 * nothing fits.
 */
export async function liveOffMatch(supabase, item, log, offOpts = {}) {
  if (!item?.brand || !item?.name) return null;
  const opts = { userAgent: process.env.OFF_USER_AGENT || 'FoodLogger/1.0', log, ...offOpts };
  const t = Date.now();
  const rows = await searchOffProducts(`${item.brand} ${item.name}`, opts);
  const pick = pickOffProduct(item, rows);
  log?.info('off live search', { results: rows.length, matched: Boolean(pick), off_ms: Date.now() - t });
  if (!pick) return null;
  const { brands_text: _b, ...row } = pick;
  const { error } = await supabase.from('foods').upsert(row);
  if (error) log?.warn('off cache write failed', { detail: error.message });
  return row;
}

// foods rows for the given barcodes, in the same order; codes that are
// invalid or not found are left out.
export async function getProductsByBarcode(supabase, codes, log, offOpts = {}) {
  const valid = [...new Set((codes || []).filter(isValidBarcode))];
  if (!valid.length) return [];
  const ids = valid.map(c => `off:${c}`);
  const { data: cachedRows, error } = await supabase.from('foods').select('*').in('id', ids);
  if (error) log.warn('barcode cache read failed', { detail: error.message });
  const byId = new Map((cachedRows || []).map(r => [r.id, r]));
  const toFetch = valid.filter(c => !byId.has(`off:${c}`));
  const opts = { userAgent: process.env.OFF_USER_AGENT || 'FoodLogger/1.0', ...offOpts };
  const fetched = (await Promise.all(toFetch.map(c => fetchOffProduct(c, opts)))).filter(Boolean);
  if (fetched.length) {
    const { error: upErr } = await supabase.from('foods').upsert(fetched);
    if (upErr) log.warn('barcode cache write failed', { detail: upErr.message });
    for (const r of fetched) byId.set(r.id, r);
  }
  log.info('barcodes', { cached: valid.length - toFetch.length, fetched: fetched.length, missing: toFetch.length - fetched.length });
  return ids.map(id => byId.get(id)).filter(Boolean);
}
