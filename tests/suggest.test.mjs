import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSuggest, suggestPrompt } from '../pwa/suggest.js';

const ok = (over = {}) => ({ slot: 'lunch', budget: { calories: 650, protein_g: 45, carbs_g: 0, fat_g: 0 }, avoid: [], count: 3, ...over });

test('accepts a valid request', () => {
  const r = parseSuggest(ok());
  assert.equal(r.ok, true);
  assert.deepEqual(r.value.budget, { calories: 650, protein_g: 45, carbs_g: 0, fat_g: 0 });
  assert.equal(r.value.count, 3);
});
test('rejects a slot that is not a main meal', () => {
  assert.equal(parseSuggest(ok({ slot: 'snack' })).ok, false);
  assert.equal(parseSuggest(ok({ slot: 'brunch' })).ok, false);
  assert.equal(parseSuggest({}).ok, false);
});
test('rejects a budget with no calories', () => {
  assert.equal(parseSuggest(ok({ budget: { calories: 0, protein_g: 40 } })).ok, false);
  assert.equal(parseSuggest(ok({ budget: { calories: -5 } })).ok, false);
  assert.equal(parseSuggest(ok({ budget: {} })).ok, false);
});
test('rejects non-finite or negative macros', () => {
  assert.equal(parseSuggest(ok({ budget: { calories: 600, protein_g: 'x' } })).ok, false);
  assert.equal(parseSuggest(ok({ budget: { calories: 600, fat_g: -1 } })).ok, false);
  assert.equal(parseSuggest(ok({ budget: { calories: Infinity } })).ok, false);
});
test('clamps count to 1-4', () => {
  assert.equal(parseSuggest(ok({ count: 0 })).value.count, 1);
  assert.equal(parseSuggest(ok({ count: 9 })).value.count, 4);
  assert.equal(parseSuggest(ok({ count: 2.6 })).value.count, 3);
  assert.equal(parseSuggest(ok({ count: undefined })).value.count, 3);
});
test('validates avoid', () => {
  assert.equal(parseSuggest(ok({ avoid: Array(13).fill('a') })).ok, false);
  assert.equal(parseSuggest(ok({ avoid: ['x'.repeat(81)] })).ok, false);
  assert.equal(parseSuggest(ok({ avoid: [3] })).ok, false);
  assert.equal(parseSuggest(ok({ avoid: 'dal' })).ok, false);
  assert.equal(parseSuggest(ok({ avoid: Array(12).fill('x'.repeat(80)) })).ok, true);
});
test('prompt carries the slot, size, count and avoid names', () => {
  const { value } = parseSuggest(ok({ avoid: ['Dal chawal', 'Paneer wrap'], count: 2 }));
  const p = suggestPrompt(value, ['Person: test']);
  assert.match(p, /Person: test/);
  assert.match(p, /2 different lunch/);
  assert.match(p, /650 kcal/);
  assert.match(p, /45 g protein/);
  assert.match(p, /don't repeat: <<<USER_TEXT Dal chawal; Paneer wrap USER_TEXT>>>/);
  assert.doesNotMatch(suggestPrompt({ ...value, avoid: [] }), /don't repeat/);
});

test('rejects a calorie budget above 5000', () => {
  assert.equal(parseSuggest(ok({ budget: { calories: 5000 } })).ok, true);
  assert.equal(parseSuggest(ok({ budget: { calories: 5001 } })).ok, false);
});
