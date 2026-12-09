import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SPLIT, MAIN_SLOTS, SKIP_KEEP_DAYS,
  sharesFromPlanDay, pickShares, slotBudgets, nextSlot, pruneSkipped,
  todaySlots, planMealFor, toggleSkipped, burnArcPct,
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

test('todaySlots: four rows in order with budgets, entries oldest first', () => {
  const a = { ...e('lunch', 300, 20), id: 'a', timestamp: 2 };
  const b = { ...e('lunch', 200, 10), id: 'b', timestamp: 1 };
  const rows = todaySlots({ goals: G, entries: [a, b], skipped: [], shares: DEFAULT_SPLIT });
  assert.deepEqual(rows.map(r => r.slot), ['breakfast', 'lunch', 'snack', 'dinner']);
  assert.deepEqual(rows.map(r => r.label), ['Breakfast', 'Lunch', 'Snack', 'Dinner']);
  const lunch = rows[1];
  assert.equal(lunch.state, 'logged');
  assert.deepEqual(lunch.entries.map(x => x.id), ['b', 'a']);
  assert.equal(lunch.eaten.calories, 500);
  assert.equal(lunch.budget.calories, 700);
  assert.deepEqual(rows[0].entries, []);
});
test('todaySlots: ghosts only for open main meals', () => {
  const asked = [];
  const rows = todaySlots({
    goals: G, entries: [e('lunch', 500, 30)], skipped: ['breakfast'], shares: DEFAULT_SPLIT,
    ghostOf: slot => { asked.push(slot); return { kind: 'usual', slot }; },
  });
  assert.deepEqual(asked, ['dinner']);
  assert.equal(rows[0].ghost, null); // skipped
  assert.equal(rows[1].ghost, null); // logged
  assert.equal(rows[2].ghost, null); // snack
  assert.deepEqual(rows[3].ghost, { kind: 'usual', slot: 'dinner' });
});
test('todaySlots: suggest only on the next main meal, and only with a calorie goal', () => {
  const rows = todaySlots({ goals: G, entries: [e('breakfast', 400, 30)], skipped: [], shares: DEFAULT_SPLIT });
  assert.deepEqual(rows.map(r => r.showSuggest), [false, true, false, false]);
  const none = todaySlots({ goals: {}, entries: [], skipped: [], shares: DEFAULT_SPLIT });
  assert.ok(none.every(r => !r.showSuggest));
  const done = todaySlots({ goals: G, entries: [], skipped: ['breakfast', 'lunch', 'dinner'], shares: DEFAULT_SPLIT });
  assert.ok(done.every(r => !r.showSuggest));
});
test('todaySlots: budgets add up to the goal', () => {
  const rows = todaySlots({ goals: G, entries: [], skipped: [], shares: DEFAULT_SPLIT });
  assert.equal(Math.round(rows.reduce((s, r) => s + r.budget.calories, 0)), 2000);
});
test('planMealFor: first meal in the slot, else null', () => {
  const day = { meals: [{ slot: 'lunch', name: 'A', items: [] }, { slot: 'lunch', name: 'B', items: [] }] };
  assert.equal(planMealFor(day, 'lunch').name, 'A');
  assert.equal(planMealFor(day, 'dinner'), null);
  assert.equal(planMealFor(null, 'lunch'), null);
});
test('toggleSkipped: adds, removes, drops empty days, prunes old ones, keeps input', () => {
  const start = { '2026-11-01': ['lunch'], '2026-12-08': ['dinner'] };
  const on = toggleSkipped(start, '2026-12-09', 'breakfast');
  assert.deepEqual(on, { '2026-12-08': ['dinner'], '2026-12-09': ['breakfast'] });
  assert.deepEqual(start['2026-11-01'], ['lunch']);
  const two = toggleSkipped(on, '2026-12-09', 'lunch');
  assert.deepEqual(two['2026-12-09'], ['breakfast', 'lunch']);
  const off = toggleSkipped(toggleSkipped(two, '2026-12-09', 'breakfast'), '2026-12-09', 'lunch');
  assert.deepEqual(off, { '2026-12-08': ['dinner'] });
  assert.deepEqual(toggleSkipped(undefined, '2026-12-09', 'dinner'), { '2026-12-09': ['dinner'] });
});
test('burnArcPct: burn against the goal, capped, 0 without burn or goal', () => {
  assert.equal(burnArcPct(350, 2100), (350 / 2100) * 100);
  assert.equal(burnArcPct(3000, 2000), 100);
  assert.equal(burnArcPct(0, 2000), 0);
  assert.equal(burnArcPct(300, 0), 0);
  assert.equal(burnArcPct(undefined, 2000), 0);
});

test('learned split with breakfast 0: open breakfast still gets a budget', () => {
  const shares = { breakfast: 0, lunch: 0.5, snack: 0.1, dinner: 0.4 };
  const b = slotBudgets({ goals: G, entries: [], skipped: [], shares });
  assert.ok(b.breakfast.budget.calories > 0);
  const total = ['breakfast', 'lunch', 'dinner', 'snack'].reduce((a, s) => a + b[s].budget.calories, 0);
  assert.ok(Math.abs(total - 2000) < 1e-6);
  const row = todaySlots({ goals: G, entries: [], skipped: [], shares }).find(r => r.showSuggest);
  assert.equal(row.slot, 'breakfast');
  assert.ok(row.budget.calories > 0);
});
test('plan day without dinner: dinner gets exactly what is left', () => {
  const planDay = { label: 'Mon', meals: [
    { slot: 'breakfast', name: 'b', items: [{ name: 'x', calories: 500, protein_g: 20, carbs_g: 0, fat_g: 0 }] },
    { slot: 'lunch', name: 'l', items: [{ name: 'y', calories: 700, protein_g: 30, carbs_g: 0, fat_g: 0 }] },
  ] };
  const { shares } = pickShares({ planDay });
  const entries = [e('breakfast', 450, 20), e('lunch', 800, 30)];
  const b = slotBudgets({ goals: G, entries, skipped: [], shares });
  assert.ok(Math.abs(b.dinner.budget.calories - 750) < 1e-6);
});
