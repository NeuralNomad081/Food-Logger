import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  HISTORY_FIT_KCAL, HISTORY_FIT_PROTEIN, GHOST_LEAD_MIN,
  HABIT_WINDOW_DAYS, HABIT_MIN_DAYS, TIME_MIN_DAYS, USUAL_MIN_COUNT,
  mealKey, localMinutes, dayType, learnHabits, historyOptions, ghostFor,
} from '../pwa/habits.js';

const NOW = new Date('2026-12-09T12:00:00').getTime(); // a Wednesday
const at = (day, hm) => new Date(`${day}T${hm}:00`).getTime();
const mk = (day, hm, meal, foods, kcal = 500, protein = 30, status = 'done') => ({
  id: `${day}-${hm}-${meal}`, timestamp: at(day, hm), meal, tags: [],
  analysis: status === 'done'
    ? { status, calories: kcal, protein_g: protein, carbs_g: 0, fat_g: 0, foods: foods.map(name => ({ name })) }
    : { status },
});
// Day n days before 2026-12-09 as a key.
const dayAgo = n => {
  const d = new Date(2026, 11, 9 - n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

test('constants', () => {
  assert.equal(HISTORY_FIT_KCAL, 0.2);
  assert.equal(HISTORY_FIT_PROTEIN, 0.7);
  assert.equal(GHOST_LEAD_MIN, 15);
  assert.equal(HABIT_WINDOW_DAYS, 28);
  assert.equal(HABIT_MIN_DAYS, 7);
  assert.equal(TIME_MIN_DAYS, 5);
  assert.equal(USUAL_MIN_COUNT, 3);
});
test('mealKey is order- and case-insensitive', () => {
  assert.equal(mealKey(mk('2026-12-08', '08:00', 'breakfast', ['Oats', 'whey'])), 'oats + whey');
  assert.equal(mealKey(mk('2026-12-08', '08:00', 'breakfast', ['WHEY', 'oats '])), 'oats + whey');
  assert.equal(mealKey(mk('2026-12-08', '08:00', 'breakfast', ['oats', 'Oats'])), 'oats');
});
test('pending and empty entries are ignored', () => {
  const p = mk('2026-12-08', '08:00', 'breakfast', [], 0, 0, 'pending');
  assert.equal(mealKey(p), '');
  assert.equal(mealKey(mk('2026-12-08', '08:00', 'breakfast', [])), '');
  const h = learnHabits([p, mk('2026-12-07', '08:00', 'lunch', [], 0, 0, 'pending')], NOW, { hitDays: new Set() });
  assert.deepEqual(h.usual, { weekday: {}, weekend: {} });
  assert.deepEqual(h.times, { weekday: {}, weekend: {} });
});
test('local minutes across midnight', () => {
  const ts = at('2026-12-08', '23:59');
  assert.equal(localMinutes(ts), 1439);
  assert.equal(dayType('2026-12-08'), 'weekday');
  assert.equal(dayType('2026-12-12'), 'weekend');
  assert.equal(dayType('2026-12-13'), 'weekend');
  const h = learnHabits(
    ['2026-12-02', '2026-12-03', '2026-12-04', '2026-12-07', '2026-12-08'].map(d => mk(d, '23:59', 'snack', ['x'])), NOW, { hitDays: new Set() });
  assert.equal(h.times.weekday.snack, 1439);
});
test('usual time is the weekday median', () => {
  const days = ['2026-12-02', '2026-12-03', '2026-12-04', '2026-12-07', '2026-12-08'];
  const times = ['08:30', '08:40', '08:50', '09:00', '09:10'];
  const entries = days.map((d, i) => mk(d, times[i], 'breakfast', ['oats']));
  const h = learnHabits(entries, NOW, { hitDays: new Set() });
  assert.equal(h.times.weekday.breakfast, 530);
  assert.equal(h.times.weekend.breakfast, undefined);
});
test('needs 7 distinct days to be ready', () => {
  const some = n => Array.from({ length: n }, (_, i) => mk(dayAgo(i + 1), '08:00', 'breakfast', ['oats']));
  assert.equal(learnHabits(some(6), NOW, { hitDays: new Set() }).ready, false);
  assert.equal(learnHabits(some(7), NOW, { hitDays: new Set() }).ready, true);
});
test('usual meal needs 3 repeats', () => {
  const oats = ['2026-12-02', '2026-12-03', '2026-12-04'].map(d => mk(d, '08:00', 'breakfast', ['oats']));
  const other = mk('2026-12-07', '08:00', 'breakfast', ['eggs']);
  assert.equal(learnHabits([...oats.slice(0, 2), other], NOW, { hitDays: new Set() }).usual.weekday.breakfast, undefined);
  const h = learnHabits([...oats, other], NOW, { hitDays: new Set() });
  assert.equal(h.usual.weekday.breakfast.id, oats[2].id);
});
test('learned split only from hit days', () => {
  const day = n => [
    mk(dayAgo(n), '08:00', 'breakfast', ['a'], 500), mk(dayAgo(n), '13:00', 'lunch', ['b'], 700),
    mk(dayAgo(n), '16:00', 'snack', ['c'], 200), mk(dayAgo(n), '20:00', 'dinner', ['d'], 600),
  ];
  const entries = [1, 2, 3, 4, 5, 6, 7].flatMap(day);
  const seven = learnHabits(entries, NOW, { hitDays: new Set([1, 2, 3, 4, 5, 6, 7].map(dayAgo)) });
  assert.ok(Math.abs(seven.split.breakfast - 0.25) < 1e-9);
  assert.ok(Math.abs(seven.split.lunch - 0.35) < 1e-9);
  assert.ok(Math.abs(seven.split.snack - 0.10) < 1e-9);
  assert.ok(Math.abs(seven.split.dinner - 0.30) < 1e-9);
  const six = learnHabits(entries, NOW, { hitDays: new Set([1, 2, 3, 4, 5, 6].map(dayAgo)) });
  assert.equal(six.split, null);
});
test('historyOptions ranks by frequency within fit', () => {
  const budget = { calories: 500, protein_g: 30, carbs_g: 0, fat_g: 0 };
  const rep = (name, n, kcal, startAgo = 2) =>
    Array.from({ length: n }, (_, i) => mk(dayAgo(startAgo + i), '08:00', 'breakfast', [name], kcal, 30));
  const entries = [
    ...rep('oats', 4, 480), ...rep('toast', 2, 540), ...rep('feast', 5, 750),
    mk(dayAgo(0), '08:00', 'breakfast', ['eggs'], 500, 30), mk(dayAgo(9), '08:00', 'breakfast', ['eggs'], 500, 30),
  ];
  const out = historyOptions(entries, 'breakfast', budget, NOW);
  assert.deepEqual(out.map(o => o.key), ['oats', 'toast']);
  assert.equal(out[0].count, 4);
  assert.equal(out[0].entry.id, entries[0].id); // most recent oats
  assert.deepEqual(historyOptions(entries, 'breakfast', budget, NOW, { exclude: new Set(['oats']) }).map(o => o.key), ['toast']);
  assert.equal(historyOptions(entries, 'breakfast', budget, NOW, { limit: 1 }).length, 1);
});
test('ghost shows from 15 minutes before the usual time', () => {
  const entry = mk('2026-12-08', '08:30', 'breakfast', ['oats']);
  const habits = { ready: true, times: { weekday: { breakfast: 530 }, weekend: {} }, usual: { weekday: { breakfast: entry }, weekend: {} }, split: null };
  assert.equal(ghostFor(habits, 'breakfast', at('2026-12-09', '08:34'), null), null);
  assert.deepEqual(ghostFor(habits, 'breakfast', at('2026-12-09', '08:35'), null), { kind: 'usual', entry, at: 530 });
  const plan = { name: 'Plan' };
  assert.deepEqual(ghostFor(habits, 'breakfast', new Date('2026-12-09T08:35:00'), plan), { kind: 'plan', meal: plan, at: 530 });
  assert.equal(ghostFor(habits, 'lunch', at('2026-12-09', '12:00'), plan), null);
  assert.equal(ghostFor({ ...habits, ready: false }, 'breakfast', at('2026-12-09', '09:00'), null), null);
});
