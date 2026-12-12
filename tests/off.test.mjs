import { test } from 'node:test';
import assert from 'node:assert/strict';
import { offRowFromTsv } from '../scripts/sources/off.mjs';
import { fetchOffProduct, getProductsByBarcode } from '../pwa/api/_off.js';

const HEAD = ['code', 'product_name', 'brands', 'countries_tags', 'energy-kcal_100g', 'proteins_100g', 'carbohydrates_100g', 'fat_100g', 'serving_quantity'];
const idx = Object.fromEntries(HEAD.map((h, i) => [h, i]));
const parle = ['8901719110047', 'Parle-G Original Gluco Biscuits', 'Parle,Parle Products', 'en:india,en:nepal', '451', '6.9', '77.4', '12.5', '18.8'];

test('offRowFromTsv maps an Indian product row', () => {
  assert.deepEqual(offRowFromTsv(parle, idx), {
    id: 'off:8901719110047', source: 'off', source_id: '8901719110047', name: 'Parle-G Original Gluco Biscuits', brand: 'Parle',
    calories: 451, protein_g: 6.9, carbs_g: 77.4, fat_g: 12.5, serving_g: 18.8,
  });
});

test('offRowFromTsv skips non-Indian, unnamed and implausible rows', () => {
  assert.equal(offRowFromTsv(parle.map((v, i) => (i === 3 ? 'en:france' : v)), idx), null);
  assert.equal(offRowFromTsv(parle.map((v, i) => (i === 1 ? '  ' : v)), idx), null);
  assert.equal(offRowFromTsv(parle.map((v, i) => (i === 4 ? '2500' : v)), idx), null);
});

function stubFetch(response) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    if (response instanceof Error) throw response;
    return response;
  };
  fn.calls = calls;
  return fn;
}
const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

test('fetchOffProduct maps a found product and sends a User-Agent', async () => {
  const f = stubFetch(json(200, { status: 1, product: { product_name: 'X', brands: 'B, C', nutriments: { 'energy-kcal_100g': 100, proteins_100g: 5 } } }));
  const row = await fetchOffProduct('4006381333931', { fetchImpl: f, userAgent: 'FoodLogger/1.0' });
  assert.equal(row.id, 'off:4006381333931');
  assert.equal(row.brand, 'B');
  assert.deepEqual([row.calories, row.protein_g, row.carbs_g], [100, 5, 0]);
  assert.equal(f.calls[0].init.headers['User-Agent'], 'FoodLogger/1.0');
});

test('fetchOffProduct falls back to kJ energy', async () => {
  const f = stubFetch(json(200, { status: 1, product: { product_name: 'X', nutriments: { energy_100g: 1000 } } }));
  assert.equal((await fetchOffProduct('4006381333931', { fetchImpl: f })).calories, 239);
});

test('fetchOffProduct returns null for unknown products, errors and outages', async () => {
  assert.equal(await fetchOffProduct('4006381333931', { fetchImpl: stubFetch(json(200, { status: 0 })) }), null);
  assert.equal(await fetchOffProduct('4006381333931', { fetchImpl: stubFetch(json(503, {})) }), null);
  assert.equal(await fetchOffProduct('4006381333931', { fetchImpl: stubFetch(new Error('network down')) }), null);
});

function stubSupabase(cachedRows) {
  const upserts = [];
  return {
    upserts,
    from: () => ({
      select: () => ({ in: async () => ({ data: cachedRows, error: null }) }),
      upsert: async rows => { upserts.push(...rows); return { error: null }; },
    }),
  };
}
const log = { info() {}, warn() {} };

test('getProductsByBarcode uses cached rows, fetches the rest, caches them, keeps order and skips invalid codes', async () => {
  const cached = { id: 'off:96385074', source: 'off', name: 'Cached', calories: 50 };
  const sb = stubSupabase([cached]);
  const f = stubFetch(json(200, { status: 1, product: { product_name: 'Fetched', nutriments: { 'energy-kcal_100g': 200 } } }));
  const rows = await getProductsByBarcode(sb, ['4006381333931', 'bad', '96385074'], log, { fetchImpl: f });
  assert.deepEqual(rows.map(r => r.name), ['Fetched', 'Cached']);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(sb.upserts.map(r => r.id), ['off:4006381333931']);
});

/* ---------- search by brand + name ---------- */
import { productScore, pickOffProduct, searchOffProducts, liveOffMatch, offRow } from '../pwa/api/_off.js';

const prod = (name, brand, over = {}) => ({ id: `off:${name}`, name, brand, calories: 400, protein_g: 20, carbs_g: 40, fat_g: 10, serving_g: null, ...over });

test('productScore wants the brand and most of the words said', () => {
  assert.ok(productScore('SuperYou', 'protein bar', prod('Super you Mega Protein Bar', 'Superyou')) !== null);
  assert.equal(productScore('SuperYou', 'protein bar', prod('Superyou Protein Wafer', 'Superyou')), null);
  assert.equal(productScore('Amul', 'protein milk', prod('Protein Lassi - Rose Flavour', 'Amul')), null);
  assert.equal(productScore('Amul', 'protein bar', prod('Super you Mega Protein Bar', 'Superyou')), null); // other brand
  assert.ok(productScore('MuscleBlaze', 'Biozyme whey', prod('Biozyme Performance Whey', 'MuscleBlaze')) !== null);
  assert.ok(productScore('SuperYou', 'yeast protein powder, chocolate', prod('Fermented Yeast Protein - Chocolate', 'Superyou Pro')) !== null);
});

test('pickOffProduct prefers the closest name', () => {
  const rows = [prod('Biozyme Performance Whey - Magical Mango', 'MuscleBlaze'), prod('Biozyme Performance Whey', 'MuscleBlaze', { serving_g: 36 })];
  assert.equal(pickOffProduct({ brand: 'MuscleBlaze', name: 'Biozyme performance whey' }, rows).name, 'Biozyme Performance Whey');
  assert.equal(pickOffProduct({ brand: 'Amul', name: 'protein milk' }, rows), null);
});

test('offRow strips language tags from brands and checks completeness', () => {
  const p = { code: '890', product_name: 'Bar', brands: ['xx:Superyou'], serving_quantity: 60, nutriments: { 'energy-kcal_100g': 468, proteins_100g: 33, carbohydrates_100g: 40, fat_100g: 20 } };
  assert.equal(offRow(p).brand, 'Superyou');
  assert.equal(offRow(p).serving_g, 60);
  assert.equal(offRow({ ...p, nutriments: { 'energy-kcal_100g': 468, proteins_100g: 33 } }, { complete: true }), null);
});

const full = (code, name, brands, serving) => ({ code, product_name: name, brands, serving_quantity: serving,
  nutriments: { 'energy-kcal_100g': 345, proteins_100g: 62, carbohydrates_100g: 10, fat_100g: 5 } });

test('searchOffProducts falls back to search-a-licious when the first search fails', async () => {
  const calls = [];
  const fetchImpl = async url => {
    calls.push(url);
    if (url.includes('cgi/search.pl')) return { ok: true, json: async () => { throw new Error('html'); } };
    return json(200, { hits: [full('1', 'Fermented Yeast Protein', ['xx:Superyou'], 36)] });
  };
  const rows = await searchOffProducts('SuperYou yeast protein', { fetchImpl });
  assert.equal(calls.length, 2);
  assert.equal(rows[0].brand, 'Superyou');
  assert.equal(rows[0].serving_g, 36);
});

test('searchOffProducts returns [] when OFF is unreachable', async () => {
  const rows = await searchOffProducts('x', { fetchImpl: async () => { throw new Error('offline'); } });
  assert.deepEqual(rows, []);
});

test('liveOffMatch picks, caches and returns the product', async () => {
  const upserts = [];
  const sb = { from: () => ({ upsert: async r => { upserts.push(r); return { error: null }; } }) };
  const fetchImpl = async () => json(200, { products: [full('9', 'Protein Wafer', 'Superyou', 40), full('8', 'Fermented Yeast Protein - Chocolate', 'Superyou Pro', 36)] });
  const row = await liveOffMatch(sb, { brand: 'SuperYou', name: 'Fermented yeast protein, chocolate' }, null, { fetchImpl });
  assert.equal(row.id, 'off:8');
  assert.equal(upserts[0].id, 'off:8');
  assert.ok(!('brands_text' in upserts[0]));
  assert.equal(await liveOffMatch(sb, { brand: null, name: 'apple' }, null, { fetchImpl }), null);
});
