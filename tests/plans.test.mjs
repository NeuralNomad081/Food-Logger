import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fitDayToTarget, dayTotalsOf, retryPrompt, normalizeDays, offLabel } from '../pwa/plans.js';

const item = (kcal, p, q = '1 katori (150 g)') => ({ name: 'dal', quantity: q, calories: kcal, protein_g: p, carbs_g: 10, fat_g: 5 });
const day = (...items) => ({ label: 'Monday', meals: [{ slot: 'lunch', name: 'Lunch', items }] });

test('scales a day onto the calorie target and rewrites grams', () => {
  const { day: d, scale, needsRetry, off } = fitDayToTarget(day(item(1000, 80), item(800, 60)), { calories: 2000, protein_g: 140 });
  assert.equal(Math.round(dayTotalsOf(d).calories), 2000);
  assert.ok(Math.abs(scale - 2000 / 1800) < 1e-9);
  assert.equal(d.meals[0].items[0].quantity, '1 katori (167 g)');
  assert.equal(needsRetry, false);
  assert.equal(off, null);
});
test('large scale keeps grams only', () => {
  const { day: d } = fitDayToTarget(day(item(1500, 120)), { calories: 1800 });
  assert.equal(d.meals[0].items[0].quantity, '180 g');
});
test('clamp leaves the day short and flags a retry', () => {
  const r = fitDayToTarget(day(item(1000, 100)), { calories: 2100, protein_g: 100 });
  assert.equal(r.scale, 1.25);
  assert.equal(r.needsRetry, true);
  assert.equal(r.off.calories, -40); // 1250 vs 2100
  assert.equal(r.off.protein_g, 25); // 125 vs 100
});
test('low protein flags a retry', () => {
  assert.equal(fitDayToTarget(day(item(2000, 50)), { calories: 2000, protein_g: 140 }).needsRetry, true);
});
test('no protein target: protein is ignored', () => {
  assert.equal(fitDayToTarget(day(item(2000, 1)), { calories: 2000 }).needsRetry, false);
});
test('zero-calorie day needs retry', () => {
  assert.equal(fitDayToTarget(day(item(0, 0)), { calories: 2000 }).needsRetry, true);
});
test('does not mutate the input', () => {
  const d = day(item(1000, 80));
  fitDayToTarget(d, { calories: 1100 });
  assert.equal(d.meals[0].items[0].calories, 1000);
});
test('retry prompt names each missed day with its totals and the targets', () => {
  const p = retryPrompt([{ label: 'Monday', calories: 1234.4, protein_g: 70.2 }], { calories: 2000, protein_g: 140 }, ['Person: x']);
  assert.equal(p, 'Person: x\n"Monday" came to 1234 kcal, 70 g protein; rewrite it to 2000 kcal, at least 140 g protein.');
});
test('normalizeDays keeps a valid off and drops a malformed one', () => {
  const raw = d => ({ label: 'A', meals: [{ slot: 'lunch', items: [item(100, 5)] }], ...d });
  const out = normalizeDays([raw({ off: { calories: -4, protein_g: 0 } }), raw({ off: { calories: 'x' } })]);
  assert.deepEqual(out[0].off, { calories: -4, protein_g: 0 });
  assert.equal(out[1].off, undefined);
});
test('offLabel: calorie miss under, with protein under', () => {
  assert.equal(offLabel({ calories: -40, protein_g: -20 }), 'This day is 40 % under target, protein -20 %');
});
test('offLabel: protein-only miss shows only protein', () => {
  assert.equal(offLabel({ calories: 0, protein_g: -20 }), 'This day is 20 % under protein target');
});
test('offLabel: calorie miss with protein over omits protein', () => {
  assert.equal(offLabel({ calories: 12, protein_g: 5 }), 'This day is 12 % over target');
});

test('fits a single-meal idea to a slot budget', () => {
  const meal = kcal => ({ label: 'idea', meals: [{ slot: 'lunch', name: 'Lunch', items: [item(kcal, 30)] }] });
  const a = fitDayToTarget(meal(520), { calories: 600 });
  assert.equal(Math.round(dayTotalsOf(a.day).calories), 600);
  assert.equal(a.needsRetry, false);
  const b = fitDayToTarget(meal(400), { calories: 600 });
  assert.equal(Math.round(dayTotalsOf(b.day).calories), 500); // clamped at 1.25
  assert.equal(b.needsRetry, true);
});

test('offLabel: small calorie miss with protein met uses the calorie wording', () => {
  assert.equal(offLabel({ calories: -1, protein_g: 0 }), 'This day is 1 % under target');
  assert.equal(offLabel({ calories: -1, protein_g: -8 }), 'This day is 8 % under protein target');
});
test('stripOff drops model-invented off; normalizeDays still round-trips it', async () => {
  const { stripOff } = await import('../pwa/plans.js');
  const d = { label: 'A', meals: [{ slot: 'lunch', name: 'L', items: [item(500, 30)] }], off: { calories: 9, protein_g: 0 } };
  assert.equal(normalizeDays([d])[0].off.calories, 9);
  assert.equal('off' in stripOff(normalizeDays([d]))[0], false);
});
test('betterFit keeps the fit nearer the calorie target', async () => {
  const { betterFit } = await import('../pwa/plans.js');
  const a = { day: 'a', off: { calories: -8, protein_g: 0 } };
  const b = { day: 'b', off: { calories: 3, protein_g: 0 } };
  const c = { day: 'c' };
  assert.equal(betterFit(a, b), b);
  assert.equal(betterFit(b, a), b);
  assert.equal(betterFit(a, c), c);
  assert.equal(betterFit(c, a), c);
});
