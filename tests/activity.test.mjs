import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SHIFT_KCAL, USUAL_BY_ACTIVITY, MIN_BANK_KCAL,
  usualSessions, weekStart, planDays, adjustTargets,
} from '../pwa/activity.js';

const G = { calories: 2200, protein_g: 150, carbs_g: 240, fat_g: 70 };
const wk = (id, start_time, burn_kcal = 300) => ({ id, start_time, burn_kcal });

test('constants', () => {
  assert.equal(SHIFT_KCAL, 200);
  assert.equal(MIN_BANK_KCAL, 100);
  assert.deepEqual(USUAL_BY_ACTIVITY, { sedentary: 0, light: 2, moderate: 4, active: 6, very_active: 10 });
});

test('usualSessions prefers goals.usual_sessions', () => {
  assert.equal(usualSessions({ usual_sessions: 3 }, 'moderate'), 3);
  assert.equal(usualSessions({}, 'moderate'), 4);
  assert.equal(usualSessions({}, null), 0);
});

test('weekStart returns the Monday on or before the day', () => {
  assert.equal(weekStart('2026-12-09'), '2026-12-07');
  assert.equal(weekStart('2026-12-13'), '2026-12-07');
  assert.equal(weekStart('2026-12-14'), '2026-12-14');
});

test('planDays: first U per week are usual', () => {
  const rows = [
    { day: '2026-12-07', workouts: [wk('a', '2026-12-07T08:00:00Z')] },
    { day: '2026-12-09', workouts: [wk('b', '2026-12-09T08:00:00Z')] },
    { day: '2026-12-11', workouts: [wk('c', '2026-12-11T08:00:00Z')] },
    { day: '2026-12-14', workouts: [wk('d', '2026-12-14T08:00:00Z')] },
  ];
  const seen = [];
  const plan = planDays(rows, mon => { seen.push(mon); return 2; });
  assert.equal(plan.size, 4);
  assert.equal(plan.get('2026-12-07').usual, 1);
  assert.equal(plan.get('2026-12-09').usual, 1);
  const fri = plan.get('2026-12-11');
  assert.equal(fri.usual, 0);
  assert.equal(fri.extra, 1);
  assert.equal(fri.eatBack, 150);
  assert.equal(fri.deposit, 150);
  assert.deepEqual(fri.sessions, [{ id: 'c', usual: false }]);
  assert.equal(plan.get('2026-12-14').usual, 1);
  assert.deepEqual([...new Set(seen)].sort(), ['2026-12-07', '2026-12-14']);
});

test('planDays: unsorted workouts, missing burn, only session days appear', () => {
  const rows = [
    { day: '2026-12-10', workouts: [{ id: 'late', start_time: '2026-12-10T08:00:00Z' }] },
    { day: '2026-12-08', workouts: [wk('early', '2026-12-08T08:00:00Z')] },
    { day: '2026-12-09', workouts: [] },
  ];
  const plan = planDays(rows, () => 1);
  assert.equal(plan.has('2026-12-09'), false);
  assert.equal(plan.get('2026-12-08').usual, 1);
  const late = plan.get('2026-12-10');
  assert.equal(late.extra, 1);
  assert.equal(late.eatBack, 0);
  assert.equal(late.deposit, 0);
});

test('planDays: two sessions one day', () => {
  const rows = [{ day: '2026-12-08', workouts: [
    wk('x2', '2026-12-08T18:00:00Z'), wk('x1', '2026-12-08T07:00:00Z')] }];
  const d = planDays(rows, () => 4).get('2026-12-08');
  assert.equal(d.usual, 2);
  assert.equal(d.extra, 0);
  assert.deepEqual(d.sessions.map(s => s.id), ['x1', 'x2']);
});

test('adjustTargets: rest, usual and extra days (U = 4)', () => {
  const rest = adjustTargets(G, undefined, 4);
  assert.equal(rest.delta, -115);
  assert.equal(rest.goals.calories, 2085);
  assert.equal(rest.goals.carbs_g, 211);
  assert.equal(rest.goals.protein_g, 150);
  assert.equal(rest.goals.fat_g, 70);
  assert.equal(rest.reason, 'rest');

  const usual = adjustTargets(G, { usual: 1, extra: 0, eatBack: 0, deposit: 0, sessions: [] }, 4);
  assert.equal(usual.delta, 85);
  assert.equal(usual.reason, 'training');

  const extra = adjustTargets(G, { usual: 0, extra: 1, eatBack: 180, deposit: 180, sessions: [] }, 4);
  assert.equal(extra.delta, 65);
  assert.equal(extra.reason, 'extra');
});

test('adjustTargets: carb floor', () => {
  const r = adjustTargets({ calories: 2000, carbs_g: 100 }, undefined, 10);
  assert.equal(r.goals.carbs_g, 50);
  assert.equal(r.delta, -200);
  assert.equal(r.goals.calories, 1800);
});

test('adjustTargets: no calorie goal', () => {
  const g = { protein_g: 100 };
  const r = adjustTargets(g, undefined, 4);
  assert.equal(r.goals, g);
  assert.equal(r.delta, 0);
});

test('planDays deposits 100 % of every session on or after flatFrom', () => {
  const rows = [
    { day: '2026-12-07', workouts: [wk('a', '2026-12-07T08:00:00Z', 400)] },
    { day: '2026-12-10', workouts: [wk('b', '2026-12-10T08:00:00Z', 300)] },
  ];
  const plan = planDays(rows, () => 1, '2026-12-10');
  assert.equal(plan.get('2026-12-07').deposit, 0);   // usual, before flat
  assert.equal(plan.get('2026-12-10').deposit, 300); // flat: all of it
  assert.equal(plan.get('2026-12-10').eatBack, 0);
});
