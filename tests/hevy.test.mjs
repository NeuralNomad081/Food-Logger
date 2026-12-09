import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  summarizeWorkout, hevyAllowed, workoutKind, estimateBurn, groupByDay, addDaysKey,
} from '../pwa/api/_hevy.js';

const workout = {
  id: 'w1',
  title: 'Push',
  start_time: '2026-12-09T06:00:00Z',
  end_time: '2026-12-09T07:05:00Z',
  exercises: [
    {
      index: 1, title: 'Plank', sets: [
        { index: 0, type: 'normal', duration_seconds: 60 },
        { index: 1, type: 'normal', duration_seconds: 90 },
      ],
    },
    {
      index: 0, title: 'Bench Press (Barbell)', sets: [
        { index: 0, type: 'warmup', weight_kg: 40, reps: 10 },
        { index: 1, type: 'normal', weight_kg: 80, reps: 8 },
        { index: 2, type: 'normal', weight_kg: 85, reps: 5 },
      ],
    },
  ],
};

test('summarizeWorkout: duration, volume, working sets, best set, order', () => {
  const s = summarizeWorkout(workout);
  assert.equal(s.duration_min, 65);
  assert.equal(s.volume_kg, 80 * 8 + 85 * 5); // warmup excluded
  assert.equal(s.sets, 4);
  assert.deepEqual(s.exercises.map(e => e.title), ['Bench Press (Barbell)', 'Plank']);
  assert.equal(s.exercises[0].best, '85 kg × 5');
  assert.equal(s.exercises[0].sets, 3);
  assert.equal(s.exercises[1].best, '2 min');
});

test('summarizeWorkout: tolerates missing fields', () => {
  const s = summarizeWorkout({ id: 'x', start_time: 'bad', end_time: null });
  assert.equal(s.title, 'Workout');
  assert.equal(s.duration_min, null);
  assert.deepEqual(s.exercises, []);
});

test('hevyAllowed: only the configured email, only with a key', () => {
  const env = { ...process.env };
  try {
    process.env.HEVY_API_KEY = 'k';
    process.env.HEVY_ALLOWED_EMAIL = 'Me@Example.com ';
    assert.equal(hevyAllowed({ email: 'me@example.com' }), true);
    assert.equal(hevyAllowed({ email: 'other@example.com' }), false);
    assert.equal(hevyAllowed({}), false);
    delete process.env.HEVY_API_KEY;
    assert.equal(hevyAllowed({ email: 'me@example.com' }), false);
    process.env.HEVY_API_KEY = 'k';
    process.env.HEVY_ALLOWED_EMAIL = '';
    assert.equal(hevyAllowed({ email: '' }), false);
  } finally {
    process.env = env;
  }
});

test('workoutKind: weighted sets are strength, duration/distance-only are cardio', () => {
  assert.equal(workoutKind(workout), 'strength');
  const run = { exercises: [{ sets: [
    { type: 'warmup', weight_kg: 20, reps: 5 },
    { type: 'normal', distance_meters: 5000, duration_seconds: 1500 },
    { type: 'normal', duration_seconds: 600 },
  ] }] };
  assert.equal(workoutKind(run), 'cardio');
  assert.equal(workoutKind({ exercises: [] }), 'strength');
});

test('estimateBurn: net MET, 180 min cap, weight fallback', () => {
  assert.equal(estimateBurn(60, 'strength', 80), 320);
  assert.equal(estimateBurn(60, 'cardio', 80), 480);
  assert.equal(estimateBurn(300, 'strength', 80), 960);
  assert.equal(estimateBurn(60, 'strength', undefined), 280);
  assert.equal(estimateBurn(60, 'strength', 10), 280);
});

test('addDaysKey: UTC day arithmetic', () => {
  assert.equal(addDaysKey('2026-12-09', -3), '2026-12-06');
  assert.equal(addDaysKey('2026-12-30', 3), '2027-01-02');
});

test('groupByDay: uses start_time in tz and sums per day', () => {
  const mk = (id, start, end) => ({ id, title: id, start_time: start, end_time: end, exercises: [
    { sets: [{ type: 'normal', weight_kg: 50, reps: 5 }] }] });
  const raw = [
    mk('a', '2026-12-09T19:00:00Z', '2026-12-09T20:00:00Z'),
    mk('b', '2026-12-09T21:00:00Z', '2026-12-09T21:30:00Z'),
  ];
  const ist = groupByDay(raw, 'Asia/Kolkata', 80);
  assert.deepEqual([...ist.keys()], ['2026-12-10']);
  const g = ist.get('2026-12-10');
  assert.equal(g.minutes, 90);
  assert.equal(g.burn_kcal, 320 + 160);
  assert.equal(g.workouts.length, 2);
  assert.deepEqual(Object.keys(g.workouts[0]).sort(),
    ['burn_kcal', 'id', 'kind', 'minutes', 'start_time', 'title']);
  const utc = groupByDay(raw, 'UTC', 80);
  assert.deepEqual([...utc.keys()], ['2026-12-09']);
});
