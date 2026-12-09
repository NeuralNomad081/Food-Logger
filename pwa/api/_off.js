/*
 * Open Food Facts barcode lookups for api/analyze.js. Products are cached
 * in public.foods (source 'off') so a barcode is fetched from OFF once.
 * Underscore prefix: Vercel does not expose this file as a route.
 * Data © Open Food Facts contributors, ODbL.
 */
import { isValidBarcode } from '../barcode.js';

const OFF_PRODUCT_URL = 'https://world.openfoodfacts.org/api/v2/product/';
const FIELDS = 'code,product_name,brands,nutriments,serving_quantity';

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
    const p = body.product;
    const n = p.nutriments || {};
    const kcal = num(n['energy-kcal_100g']) ?? (num(n.energy_100g) !== null ? n.energy_100g / 4.184 : null);
    const name = String(p.product_name || '').trim();
    if (kcal === null || kcal < 0 || kcal > 900 || !name) return null;
    return {
      id: `off:${code}`, source: 'off', source_id: code, name,
      brand: String(p.brands || '').split(',')[0].trim() || null,
      calories: round1(kcal),
      protein_g: num(n.proteins_100g) ?? 0,
      carbs_g: num(n.carbohydrates_100g) ?? 0,
      fat_g: num(n.fat_100g) ?? 0,
      serving_g: num(p.serving_quantity),
    };
  } catch {
    return null;
  }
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
