import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SPLIT, MAIN_SLOTS, SKIP_KEEP_DAYS,
  sharesFromPlanDay, pickShares, slotBudgets, nextSlot, pruneSkipped,
} from '../pwa/budgets.js';

const G = { calories: 2000, protein_g: 140 };
const e = (meal, kcal, p, status = 'done') => ({
  id: `${meal}-${kcal}`, timestamp: 0, meal, tags: [],
  analysis: { status, calories: kcal, protein_g: p, carbs_g: 0, fat_g: 0 },
});

test('constants', () => {
  assert.deepEqual(MAIN_SLOTS, ['breakfast', 'lunch', 'dinner']);
  assert.equal(SKIP_KEEP_DAYS, 14);
});
test('default split with nothing eaten', () => {
  const b = slotBudgets({ goals: G, entries: [], skipped: [], shares: DEFAULT_SPLIT });
  assert.equal(b.breakfast.budget.calories, 500);
  assert.equal(b.dinner.budget.calories, 600);
});
test('skipped breakfast rolls into the open slots', () => {
  const b = slotBudgets({ goals: G, entries: [], skipped: ['breakfast'], shares: DEFAULT_SPLIT });
  assert.equal(b.breakfast.state, 'skipped');
  assert.equal(b.breakfast.budget.calories, 0);
  assert.equal(Math.round(b.lunch.budget.calories), Math.round(2000 * 0.35 / 0.75));
});
test('dinner gets exactly what is left once it is the last main meal', () => {
  const b = slotBudgets({ goals: G, entries: [e('breakfast', 450, 30), e('lunch', 800, 50)], skipped: [], shares: DEFAULT_SPLIT });
  assert.equal(b.dinner.budget.calories, 750);
  assert.equal(b.dinner.budget.protein_g, 60);
  assert.equal(b.snack.budget.calories, 0);
});
test('over-eaten day gives open slots zero', () => {
  const b = slotBudgets({ goals: G, entries: [e('breakfast', 2300, 30)], skipped: [], shares: DEFAULT_SPLIT });
  assert.equal(b.lunch.budget.calories, 0);
  assert.equal(b.dinner.budget.calories, 0);
});
test('logged slot keeps share x goal and reports eaten', () => {
  const b = slotBudgets({ goals: G, entries: [e('breakfast', 450, 30)], skipped: [], shares: DEFAULT_SPLIT });
  assert.equal(b.breakfast.state, 'logged');
  assert.equal(b.breakfast.budget.calories, 500);
  assert.equal(b.breakfast.eaten.calories, 450);
  assert.equal(b.breakfast.eaten.protein_g, 30);
});
test('pending entries mark a slot logged but are not eaten', () => {
  const b = slotBudgets({ goals: G, entries: [e('breakfast', 999, 99, 'pending')], skipped: [], shares: DEFAULT_SPLIT });
  assert.equal(b.breakfast.state, 'logged');
  assert.equal(b.breakfast.eaten.calories, 0);
  assert.equal(b.lunch.budget.calories, 2000 * 0.35 / 0.75); // nothing counted as eaten
});
test('macros not set in goals get a zero budget', () => {
  const b = slotBudgets({ goals: G, entries: [], skipped: [], shares: DEFAULT_SPLIT });
  assert.equal(b.lunch.budget.carbs_g, 0);
  assert.equal(b.lunch.budget.fat_g, 0);
  assert.equal(b.lunch.budget.protein_g, 140 * 0.35);
});
test('plan shares come from slot kcal over the day', () => {
  const day = { meals: [{ slot: 'breakfast', items: [{ calories: 400 }] }, { slot: 'dinner', items: [{ calories: 1600 }] }] };
  assert.deepEqual(sharesFromPlanDay(day), { breakfast: 0.2, lunch: 0, snack: 0, dinner: 0.8 });
  assert.equal(sharesFromPlanDay({ meals: [] }), null);
  assert.equal(sharesFromPlanDay(null), null);
});
test('pickShares prefers plan, then learned, then default', () => {
  const planDay = { meals: [{ slot: 'lunch', items: [{ calories: 500 }] }] };
  const learned = { breakfast: 0.3, lunch: 0.3, snack: 0.1, dinner: 0.3 };
  const a = pickShares({ planDay, learned });
  assert.equal(a.source, 'plan');
  assert.deepEqual(a.shares, { breakfast: 0, lunch: 1, snack: 0, dinner: 0 });
  const b = pickShares({ planDay: null, learned });
  assert.equal(b.source, 'learned');
  assert.deepEqual(b.shares, learned);
  const c = pickShares({ planDay: { meals: [] }, learned: null });
  assert.equal(c.source, 'default');
  assert.deepEqual(c.shares, DEFAULT_SPLIT);
});
test('nextSlot walks breakfast, lunch, dinner and ignores snacks', () => {
  assert.equal(nextSlot({ entries: [], skipped: [] }), 'breakfast');
  assert.equal(nextSlot({ entries: [e('snack', 100, 0)], skipped: [] }), 'breakfast');
  assert.equal(nextSlot({ entries: [e('breakfast', 400, 20)], skipped: [] }), 'lunch');
  assert.equal(nextSlot({ entries: [], skipped: ['breakfast', 'lunch'] }), 'dinner');
  assert.equal(nextSlot({ entries: [e('dinner', 1, 0)], skipped: ['breakfast', 'lunch'] }), null);
});
test('pruneSkipped keeps the last 14 days', () => {
  const map = { '2026-11-20': ['lunch'], '2026-12-01': ['breakfast'], '2026-12-09': ['dinner'] };
  assert.deepEqual(pruneSkipped(map, '2026-12-09'), { '2026-12-01': ['breakfast'], '2026-12-09': ['dinner'] });
  assert.deepEqual(pruneSkipped(null, '2026-12-09'), {});
});
