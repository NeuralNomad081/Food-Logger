import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clampGrams, scaleFood, sumFoods, foodShares, NUTRIENT_KEYS } from '../pwa/nutrition.js';

test('NUTRIENT_KEYS lists the four macro keys', () => {
  assert.deepEqual(NUTRIENT_KEYS, ['calories', 'protein_g', 'carbs_g', 'fat_g']);
});

test('clampGrams parses, rejects invalid values and clamps to 1-2000', () => {
  assert.equal(clampGrams(150), 150);
  assert.equal(clampGrams('200g'), 200);
  assert.equal(clampGrams(0), null);
  assert.equal(clampGrams(-5), null);
  assert.equal(clampGrams('abc'), null);
  assert.equal(clampGrams(''), null);
  assert.equal(clampGrams(9000), 2000);
  assert.equal(clampGrams(0.4), 1);
});

const rice = { name: 'rice', per100: { calories: 130, protein_g: 2.7, carbs_g: 28.2, fat_g: 0.3 } };

test('scaleFood scales per-100 g values to the portion', () => {
  const r = scaleFood(rice, 150);
  assert.deepEqual(
    { calories: r.calories, protein_g: r.protein_g, carbs_g: r.carbs_g, fat_g: r.fat_g, grams: r.grams },
    { calories: 195, protein_g: 4.1, carbs_g: 42.3, fat_g: 0.5, grams: 150 },
  );
  assert.notEqual(r, rice);
});

test('scaleFood returns the same food for invalid grams', () => {
  assert.equal(scaleFood(rice, ''), rice);
  assert.equal(scaleFood(rice, -5), rice);
  assert.equal(scaleFood(rice, 'abc'), rice);
});

test('scaleFood leaves a food without per100 unchanged', () => {
  const f = { name: 'x', calories: 50 };
  assert.equal(scaleFood(f, 100), f);
});

test('sumFoods totals each key, rounding to 0.1', () => {
  assert.deepEqual(
    sumFoods([
      { calories: 195, protein_g: 4.1, carbs_g: 42.3, fat_g: 0.5 },
      { calories: 165.4, protein_g: 31, carbs_g: 0, fat_g: 3.6 },
    ]),
    { calories: 360.4, protein_g: 35.1, carbs_g: 42.3, fat_g: 4.1 },
  );
  assert.deepEqual(sumFoods([]), { calories: 0, protein_g: 0, carbs_g: 0, fat_g: 0 });
  assert.equal(sumFoods([{ calories: undefined, protein_g: 1 }]).calories, 0);
});

test('foodShares gives whole percentages of meal calories, largest first', () => {
  const s = foodShares([{ name: 'Rice', calories: 100 }, { name: 'Dal', calories: 300 }, { name: 'Salad', calories: 100 }]);
  assert.deepEqual(s.map(x => x.name), ['Dal', 'Rice', 'Salad']);
  assert.deepEqual(s.map(x => x.pct), [60, 20, 20]);
});

test('foodShares folds the tail into Other and always sums to 100', () => {
  const eight = Array.from({ length: 8 }, (_, i) => ({ name: `F${i}`, calories: 100 + i }));
  const s = foodShares(eight);
  assert.equal(s.length, 6);
  assert.equal(s.at(-1).name, 'Other');
  assert.equal(s.reduce((a, x) => a + x.pct, 0), 100);
  assert.deepEqual(foodShares([{ name: 'a', calories: 1 }, { name: 'b', calories: 1 }, { name: 'c', calories: 1 }]).map(x => x.pct), [34, 33, 33]);
});

test('foodShares skips foods without calories and returns [] for an empty meal', () => {
  assert.deepEqual(foodShares([{ name: 'Water', calories: 0 }, { name: 'x', calories: 'n/a' }]), []);
  assert.equal(foodShares([{ name: 'Tea', calories: 0 }, { name: 'Toast', calories: 80 }]).length, 1);
});
