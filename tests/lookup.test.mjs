import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MATCH_THRESHOLD, pickMatch, resolveFood, lookupFoods, coversName } from '../pwa/api/_lookup.js';

const riceRow = { id: 'fndds:1001', source: 'fndds', name: 'Rice, white, cooked', brand: null, calories: 130, protein_g: 2.7, carbs_g: 28.2, fat_g: 0.3 };
const item = { name: 'rice', quantity: '1 cup', grams: 150, usda_query: 'Rice, white, cooked', brand: null, product: null, calories: 250, protein_g: 5, carbs_g: 50, fat_g: 1 };

test('MATCH_THRESHOLD is 0.45', () => assert.equal(MATCH_THRESHOLD, 0.45));

test('pickMatch takes the first candidate at or above threshold, by priority not score', () => {
  const indb = { id: 'indb:1', score: 0.6 };
  assert.equal(pickMatch([null, { id: 'off:1', score: 0.3 }, indb, { id: 'fndds:1', score: 0.9 }]), indb);
  assert.equal(pickMatch([null, { score: 0.2 }]), null);
});

test('resolveFood scales a database match by grams', () => {
  const f = resolveFood(item, riceRow);
  assert.equal(f.source, 'fndds');
  assert.equal(f.calories, 195);
  assert.equal(f.food_id, 'fndds:1001');
  assert.equal(f.matched_name, 'Rice, white, cooked');
  assert.equal(f.grams, 150);
  assert.deepEqual(f.per100, { calories: 130, protein_g: 2.7, carbs_g: 28.2, fat_g: 0.3 });
});

test('resolveFood without a match keeps the model numbers and derives per100', () => {
  const f = resolveFood(item, null);
  assert.equal(f.source, 'ai');
  assert.equal(f.calories, 250);
  assert.equal(f.per100.calories, 166.7);
  assert.equal(f.food_id, null);
});

test('resolveFood falls back to the model when grams are unusable', () => {
  for (const grams of [undefined, 0, 'abc']) {
    const f = resolveFood({ ...item, grams }, riceRow);
    assert.equal(f.source, 'ai');
    assert.equal(f.grams, null);
    assert.equal(f.per100, null);
    assert.equal(f.calories, 250);
  }
});

test('resolveFood clamps absurd grams', () => {
  const f = resolveFood({ ...item, grams: 9000 }, riceRow);
  assert.equal(f.grams, 2000);
  assert.equal(f.calories, 2600);
});

test('resolveFood names branded matches with their brand', () => {
  const f = resolveFood(item, { ...riceRow, id: 'off:1', source: 'off', name: 'Parle-G', brand: 'Parle' });
  assert.equal(f.matched_name, 'Parle Parle-G');
});

const log = () => { const l = { warns: [], info() {}, warn(...a) { l.warns.push(a); } }; return l; };

function stubRpc(bySource) {
  const calls = [];
  return {
    calls,
    rpc: async (name, args) => {
      calls.push(args);
      const v = bySource[args.sources[0]];
      if (v instanceof Error) throw v;
      return { data: Array.isArray(v) ? v : v ? [v] : [], error: null };
    },
  };
}

test('lookupFoods uses a scanned product without searching', async () => {
  const sb = stubRpc({});
  const off = { id: 'off:4006381333931', source: 'off', name: 'Biscuits', brand: 'B', calories: 450, protein_g: 7, carbs_g: 75, fat_g: 13 };
  const [f] = await lookupFoods(sb, [{ ...item, product: 1, grams: 20 }], [off], log());
  assert.equal(f.source, 'off');
  assert.equal(f.calories, 90);
  assert.equal(sb.calls.length, 0);
});

test('lookupFoods prefers an Indian recipe and skips the USDA search', async () => {
  const sb = stubRpc({ indb: { id: 'indb:ASC001', source: 'indb', name: 'Jeera rice', brand: null, calories: 152, protein_g: 3, carbs_g: 26, fat_g: 4, score: 0.7, name_score: 0.8 }, fndds: { ...riceRow, score: 0.9 } });
  const [f] = await lookupFoods(sb, [{ ...item, name: 'Jeera rice' }], [], log());
  assert.equal(f.source, 'indb');
  assert.ok(!sb.calls.some(a => a.sources.includes('fndds')));
});

test('lookupFoods searches brands in Open Food Facts first', async () => {
  const sb = stubRpc({ off: { id: 'off:1', source: 'off', name: 'Maggi Masala Noodles', brand: 'Maggi', calories: 400, protein_g: 8, carbs_g: 60, fat_g: 15, score: 0.8 } });
  const [f] = await lookupFoods(sb, [{ ...item, name: 'noodles', brand: 'Maggi', grams: 70 }], [], log());
  assert.equal(f.source, 'off');
  assert.equal(sb.calls[0].q, 'Maggi noodles');
});

test('lookupFoods falls back to the model when lookups fail', async () => {
  const l = log();
  const sb = stubRpc({ indb: new Error('boom'), fndds: new Error('boom') });
  const [f] = await lookupFoods(sb, [item], [], l);
  assert.equal(f.source, 'ai');
  assert.ok(l.warns.length > 0);
});

test('lookupFoods rejects a recipe whose name only contains the food', async () => {
  const sb = stubRpc({
    indb: { id: 'indb:E9', source: 'indb', name: 'Egg curry', brand: null, calories: 150, protein_g: 9, carbs_g: 5, fat_g: 11, score: 1, name_score: 0.4 },
    fndds: { id: 'fndds:E1', source: 'fndds', name: 'Egg, whole, boiled', brand: null, calories: 155, protein_g: 12.6, carbs_g: 1.1, fat_g: 10.6, score: 1, name_score: 1 },
  });
  const egg = { name: 'Egg', quantity: '1', grams: 50, usda_query: 'Egg, whole, boiled', brand: null, product: null, calories: 78, protein_g: 6, carbs_g: 0.6, fat_g: 5 };
  const [f] = await lookupFoods(sb, [egg], [], log());
  assert.equal(f.food_id, 'fndds:E1');
});

test('lookupFoods rejects a match whose calories are far from the estimate', async () => {
  const sb = stubRpc({
    fndds: { id: 'ifct:D1', source: 'ifct', name: 'Lentil, raw', brand: null, calories: 340, protein_g: 24, carbs_g: 60, fat_g: 1, score: 0.9, name_score: 0.8 },
  });
  const dal = { name: 'Lentil curry', quantity: '1 bowl', grams: 200, usda_query: 'Lentils, cooked', brand: null, product: null, calories: 230, protein_g: 14, carbs_g: 36, fat_g: 3 };
  const [f] = await lookupFoods(sb, [dal], [], log());
  assert.equal(f.source, 'ai');
  assert.equal(f.calories, 230);
});

test('lookupFoods treats an empty result as no match', async () => {
  const [f] = await lookupFoods(stubRpc({}), [item], [], log());
  assert.equal(f.source, 'ai');
});

test('coversName: every word of the food name must be in what the model said', () => {
  assert.equal(coversName('bread', 'Bread upma'), false);
  assert.equal(coversName('curd', 'Curd dip'), false);
  assert.equal(coversName('masala dosa', 'Masala dosa'), true);
  assert.equal(coversName('roti', 'Chapati/Roti'), true);
  assert.equal(coversName('aloo paratha', 'Potato parantha/paratha (Aloo ka parantha/paratha)'), true);
  assert.equal(coversName('eggs', 'Egg'), true);
  assert.equal(coversName('chicken biryani', 'Biryani with chicken'), true);
  assert.equal(coversName('dal', 'Dalia'), false);
  assert.equal(coversName('chickpea curry', 'Chicken curry'), false);
});

const row = (id, name, calories) => ({ id, source: id.split(':')[0], name, brand: null, calories, protein_g: 5, carbs_g: 40, fat_g: 3, score: 1, name_score: 0.6 });

test('lookupFoods skips a recipe that is more specific than the food', async () => {
  const sb = stubRpc({ indb: row('indb:B1', 'Bread upma', 130), fndds: row('fndds:B2', 'Bread, white', 267) });
  const bread = { name: 'bread', quantity: '2 slices', grams: 60, usda_query: 'Bread, white', brand: null, product: null, calories: 160, protein_g: 5, carbs_g: 30, fat_g: 2 };
  const [f] = await lookupFoods(sb, [bread], [], log());
  assert.equal(f.food_id, 'fndds:B2');
});

test('lookupFoods takes a later candidate when the top one is a different food', async () => {
  const sb = stubRpc({ indb: [row('indb:C1', 'Curd dip', 80), row('indb:C2', 'Curd', 60)] });
  const curd = { name: 'curd', quantity: '1 bowl', grams: 150, usda_query: 'Yogurt, plain', brand: null, product: null, calories: 100, protein_g: 5, carbs_g: 7, fat_g: 5 };
  const [f] = await lookupFoods(sb, [curd], [], log());
  assert.equal(f.food_id, 'indb:C2');
});

test('lookupFoods rejects a generic food whose head words the model never said', async () => {
  const sb = stubRpc({ fndds: row('fndds:K1', 'Chicken curry', 107) });
  const chole = { name: 'chole', quantity: '1 bowl', grams: 200, usda_query: 'Chickpea curry', brand: null, product: null, calories: 300, protein_g: 12, carbs_g: 40, fat_g: 10 };
  const [f] = await lookupFoods(sb, [chole], [], log());
  assert.equal(f.source, 'ai');
});

test('lookupFoods asks Open Food Facts live when a brand is not in the table', async () => {
  const sb = { ...stubRpc({}), from: () => ({ upsert: async () => ({ error: null }) }) };
  const fetchImpl = async () => ({ ok: true, json: async () => ({ products: [{ code: '7', product_name: 'Mega Protein Bar', brands: 'Superyou', serving_quantity: 60,
    nutriments: { 'energy-kcal_100g': 468, proteins_100g: 33, carbohydrates_100g: 40, fat_100g: 20 } }] }) });
  const bar = { name: 'protein bar', brand: 'SuperYou', grams: 60, calories: 250, protein_g: 20, carbs_g: 25, fat_g: 9 };
  const [f] = await lookupFoods(sb, [bar], [], log(), { liveOff: true, offOpts: { fetchImpl } });
  assert.equal(f.source, 'off');
  assert.equal(f.serving_g, 60);
  assert.equal(f.calories, 280.8);
  const [noLive] = await lookupFoods(sb, [bar], [], log());
  assert.notEqual(noLive.source, 'off');
});

test('lookupFoods rejects a branded row that only shares the brand', async () => {
  const sb = stubRpc({ off: { id: 'off:2', source: 'off', name: 'Amul Ghee', brand: 'Amul', calories: 900, protein_g: 0, carbs_g: 0, fat_g: 100, score: 0.6 } });
  const [f] = await lookupFoods(sb, [{ ...item, name: 'protein milk', brand: 'Amul', grams: 250, calories: 150 }], [], log());
  assert.notEqual(f.source, 'off');
});
