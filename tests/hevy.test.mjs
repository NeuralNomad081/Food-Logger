import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarizeWorkout, hevyAllowed } from '../pwa/api/_hevy.js';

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
