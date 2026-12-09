import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localDayKey, addDays } from '../pwa/ui.js';
import {
  goalsForDay, upsertGoalHistory, migrateGoalHistory,
  dayTotals, judgeDay, todayStatus,
  replay, levelForXp, BADGES, celebrationsDue, mergeSeen,
} from '../pwa/game.js';

let seq = 0;
const done = (calories, protein_g = 0, carbs_g = 0, fat_g = 0) =>
  ({ status: 'done', calories, protein_g, carbs_g, fat_g });
const meal = (key, hour = 12, analysis = done(500)) => ({
  id: `e${++seq}`,
  timestamp: new Date(`${key}T${String(hour).padStart(2, '0')}:00:00`).getTime(),
  meal: 'lunch', tags: [], analysis,
});
// One meal per day from `from` for `n` days, each worth `kcal`.
const daysOf = (from, n, kcal = 2000, extra = {}) =>
  Array.from({ length: n }, (_, i) => meal(addDays(from, i), 12,
    done(kcal, extra.protein_g ?? 0, extra.carbs_g ?? 0, extra.fat_g ?? 0)));
const at = key => new Date(`${key}T10:00:00`).getTime();
const H = [{ from: '2026-12-01', goals: { calories: 2000 } }];
const NOW = at('2026-12-20');

/* ---------- Task 1: day keys and goal history ---------- */

test('day keys are local and calendar arithmetic crosses month, year and DST', () => {
  assert.equal(localDayKey(new Date(2026, 0, 5, 23, 59)), '2026-01-05');
  assert.equal(addDays('2026-03-08', 1), '2026-03-09');
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2026-03-01', -1), '2026-02-28');
});

test('goalsForDay picks the last record starting on or before the day', () => {
  const h = [{ from: '2026-01-01', goals: { calories: 2000 } }, { from: '2026-02-01', goals: { calories: 1800 } }];
  assert.equal(goalsForDay(h, '2026-01-31').calories, 2000);
  assert.equal(goalsForDay(h, '2026-02-01').calories, 1800);
  assert.equal(goalsForDay(h, '2025-12-31'), null);
  assert.equal(goalsForDay([], '2026-01-01'), null);
});

test('upsertGoalHistory replaces a same-day record and keeps the list sorted', () => {
  const h = [{ from: '2026-01-01', goals: { calories: 2000 } }];
  const same = upsertGoalHistory(h, '2026-01-01', { calories: 1900 });
  assert.equal(same.length, 1);
  assert.equal(same[0].goals.calories, 1900);
  const earlier = upsertGoalHistory(h, '2025-12-01', { calories: 2100 });
  assert.deepEqual(earlier.map(r => r.from), ['2025-12-01', '2026-01-01']);
  assert.equal(h.length, 1, 'input not mutated');
});

test('migrateGoalHistory backdates current goals to the oldest entry', () => {
  const entries = [meal('2026-12-01'), meal('2026-11-02')];
  assert.deepEqual(migrateGoalHistory({ goals: { calories: 2000 } }, entries, NOW),
    [{ from: '2026-11-02', goals: { calories: 2000 } }]);
  assert.deepEqual(migrateGoalHistory({ goals: { calories: 2000 } }, [], NOW),
    [{ from: '2026-12-20', goals: { calories: 2000 } }]);
  assert.deepEqual(migrateGoalHistory({ goals: { protein_g: 100 } }, entries, NOW), []);
  const existing = [{ from: '2026-10-01', goals: { calories: 1500 } }];
  assert.equal(migrateGoalHistory({ goals: { calories: 2000 }, goal_history: existing }, entries, NOW), existing);
});

/* ---------- Task 2: verdicts and live status ---------- */

const G = { calories: 2000, protein_g: 100, carbs_g: 250, fat_g: 70 };
const one = (c, p, cb, f) => [meal('2026-12-10', 12, done(c, p, cb, f))];

test('judgeDay: band edges are inclusive', () => {
  assert.equal(judgeDay(one(1800, 90, 250, 70), G).verdict, 'hit');
  assert.equal(judgeDay(one(2200, 90, 250, 70), G).verdict, 'hit');
  assert.equal(judgeDay(one(2201, 100, 200, 60), G).verdict, 'miss');
  assert.equal(judgeDay(one(1799, 100, 200, 60), G).verdict, 'miss');
  assert.equal(judgeDay(one(2000, 89, 200, 60), G).verdict, 'miss');
  assert.equal(judgeDay(one(2000, 100, 200, 77.1), G).verdict, 'miss');
  assert.equal(judgeDay(one(2000, 100, 275.1, 60), G).verdict, 'miss');
});

test('judgeDay ignores nutrients without a goal', () => {
  const r = judgeDay(one(2000, 5, 999, 999), { calories: 2000 });
  assert.equal(r.verdict, 'hit');
  assert.equal(r.proteinMet, null);
  assert.equal(judgeDay(one(2000, 95, 0, 0), G).proteinMet, true);
});

test('judgeDay: empty, pending, paused', () => {
  assert.equal(judgeDay([], G).verdict, 'miss');
  const pending = [meal('2026-12-10', 9, done(2000, 100)), meal('2026-12-10', 13, { status: 'pending' })];
  assert.equal(judgeDay(pending, G).verdict, 'unresolved');
  assert.equal(judgeDay(pending, G, { resolveNow: true }).verdict, 'hit');
  assert.equal(judgeDay(one(2000, 100, 0, 0), { protein_g: 100 }).verdict, 'paused');
  assert.equal(judgeDay(one(2000, 100, 0, 0), null).verdict, 'paused');
});

test('dayTotals treats missing or string numbers safely', () => {
  const t = dayTotals([meal('2026-12-10', 12, { status: 'done', calories: null, protein_g: '12', carbs_g: undefined, fat_g: 'x' })]);
  assert.equal(t.calories, 0);
  assert.equal(t.protein_g, 12);
  assert.equal(t.fat_g, 0);
  assert.equal(t.meals, 1);
  assert.equal(t.pending, 0);
});

test('todayStatus covers every state', () => {
  assert.equal(todayStatus(one(500), { protein_g: 100 }), 'no_goal');
  assert.equal(todayStatus([meal('2026-12-10', 12, { status: 'failed' })], G), 'needs_fix');
  assert.equal(todayStatus(one(2300, 100, 100, 50), G), 'over');
  assert.equal(todayStatus(one(1500, 100, 300, 50), G), 'over');
  assert.equal(todayStatus(one(2000, 100, 200, 60), G), 'on_track');
  assert.equal(todayStatus(one(1000, 100, 200, 60), G), 'under');
  assert.equal(todayStatus([], G), 'under');
});

/* ---------- Task 3: streak replay ---------- */

test('replay: misses before a run reset it', () => {
  const r = replay(daysOf('2026-12-15', 5), H, NOW);
  assert.equal(r.streak, 5);
  assert.equal(r.best, 5);
  assert.equal(r.freezes, 0);
  assert.equal(r.days.get('2026-12-14'), 'miss');
  assert.equal(r.days.get('2026-12-19'), 'hit');
  assert.equal(r.days.get('2026-12-20'), 'today');
});

test('replay: a freeze every 7 days, at most 2', () => {
  const h = [{ from: '2026-11-01', goals: { calories: 2000 } }];
  assert.equal(replay(daysOf('2026-12-13', 7), h, NOW).freezes, 1);
  assert.equal(replay(daysOf('2026-12-06', 14), h, NOW).freezes, 2);
  assert.equal(replay(daysOf('2026-11-29', 21), h, NOW).freezes, 2);
});

test('replay: a freeze covers a miss without growing the streak', () => {
  const entries = [...daysOf('2026-12-10', 7), meal('2026-12-17', 12, done(500)), ...daysOf('2026-12-18', 2)];
  const r = replay(entries, H, NOW);
  assert.equal(r.streak, 9);
  assert.equal(r.days.get('2026-12-17'), 'frozen');
  assert.equal(r.freezes, 0);
});

test('replay: unresolved days hold the streak for 3 days, then get judged', () => {
  const entries = [...daysOf('2026-12-15', 3), meal('2026-12-18', 12, { status: 'failed' }), ...daysOf('2026-12-19', 1)];
  const r = replay(entries, H, NOW);
  assert.equal(r.days.get('2026-12-18'), 'unresolved');
  assert.equal(r.streak, 4);
  const later = replay(entries, H, at('2026-12-22'));
  assert.equal(later.days.get('2026-12-18'), 'miss');
});

test('replay: days with no calorie goal are paused', () => {
  const h = [...H, { from: '2026-12-10', goals: { protein_g: 100 } }, { from: '2026-12-15', goals: { calories: 2000 } }];
  const entries = [...daysOf('2026-12-07', 3), ...daysOf('2026-12-15', 5)];
  const r = replay(entries, h, NOW);
  assert.equal(r.days.get('2026-12-12'), 'paused');
  assert.equal(r.streak, 8);
});

test('replay judges each day by the goals in effect then', () => {
  const h = [...H, { from: '2026-12-10', goals: { calories: 1500 } }];
  const r = replay([...daysOf('2026-12-05', 1), ...daysOf('2026-12-12', 1)], h, NOW);
  assert.equal(r.days.get('2026-12-05'), 'hit');
  assert.equal(r.days.get('2026-12-12'), 'miss');
});

test('replay without goal history marks logged days as before', () => {
  const r = replay(daysOf('2026-12-15', 3), [], NOW);
  assert.equal(r.streak, 0);
  assert.equal(r.days.get('2026-12-15'), 'before');
  assert.equal(r.today.status, 'no_goal');
});

test('replay with no entries and goals from today', () => {
  const r = replay([], [{ from: '2026-12-20', goals: { calories: 2000 } }], NOW);
  assert.equal(r.streak, 0);
  assert.equal(r.xp, 0);
  assert.equal(r.today.status, 'under');
});

test('replay walks every calendar day across DST', () => {
  const h = [{ from: '2026-03-01', goals: { calories: 2000 } }];
  const r = replay(daysOf('2026-03-01', 14), h, at('2026-03-15'));
  const judged = [...r.days].filter(([, s]) => s === 'hit').map(([k]) => k);
  assert.equal(judged.length, 14);
  assert.ok(judged.includes('2026-03-08') && judged.includes('2026-03-09'));
  assert.equal(r.streak, 14);
});

/* ---------- Task 4: XP, levels, badges, celebrations ---------- */

test('levelForXp follows 50·(L-1)·L thresholds', () => {
  assert.deepEqual(levelForXp(0), { level: 1, into: 0, needed: 100 });
  assert.equal(levelForXp(99).level, 1);
  assert.deepEqual(levelForXp(100), { level: 2, into: 0, needed: 200 });
  assert.equal(levelForXp(300).level, 3);
  assert.equal(levelForXp(600).level, 4);
});

test('XP: meals capped at 4 a day, hit days, streak bonus capped at 50', () => {
  const day = '2026-12-19';
  const five = Array.from({ length: 5 }, (_, i) => meal(day, 8 + i, done(400)));
  assert.equal(replay(five, [{ from: day, goals: { calories: 2000 } }], NOW).xp, 40 + 50 + 5);
  const h = [{ from: '2026-12-09', goals: { calories: 2000 } }];
  // 11 hit days, one meal each: 110 + 550 + 5·(1..10) + 50
  assert.equal(replay(daysOf('2026-12-09', 11), h, NOW).xp, 110 + 550 + 275 + 50);
});

test('badges come from the whole history', () => {
  assert.ok(replay([meal('2026-12-20')], [], NOW).badges.has('first_bite'));
  const r3 = replay(daysOf('2026-12-17', 3), H, NOW);
  assert.ok(r3.badges.has('on_target') && r3.badges.has('streak_3'));
  // 7-day run, two misses (first eats the freeze), then a hit.
  const h = [{ from: '2026-12-08', goals: { calories: 2000 } }];
  const entries = [...daysOf('2026-12-08', 7), ...daysOf('2026-12-17', 3)];
  const back = replay(entries, h, NOW);
  assert.ok(back.badges.has('streak_7'));
  assert.ok(back.badges.has('comeback'));
  assert.equal(back.streak, 3);
  assert.ok(BADGES.every(b => b.id && b.name && b.desc && b.icon));
});

test('protein pro needs 7 judged days in a row meeting protein', () => {
  const h = [{ from: '2026-12-01', goals: { calories: 2000, protein_g: 100 } }];
  assert.ok(replay(daysOf('2026-12-12', 7, 2000, { protein_g: 95 }), h, NOW).badges.has('protein_pro'));
  const paused = [...h, { from: '2026-12-15', goals: { protein_g: 100 } }, { from: '2026-12-16', goals: { calories: 2000, protein_g: 100 } }];
  assert.ok(!replay(daysOf('2026-12-12', 8, 2000, { protein_g: 95 }), paused, NOW).badges.has('protein_pro'));
});

test('celebrationsDue: first run seeds silently', () => {
  const r = replay(daysOf('2026-12-15', 5), H, NOW);
  const due = celebrationsDue(r, null);
  assert.equal(due.firstRun, true);
  assert.equal(due.streakGain, null);
  assert.deepEqual(due.newBadges, []);
  assert.equal(due.nextSeen.streak, 5);
});

test('celebrationsDue reports gains, levels and badges since last seen', () => {
  const r = { streak: 6, level: 3, badges: new Set(['first_bite', 'streak_3']) };
  const due = celebrationsDue(r, { streak: 4, level: 2, badges: ['first_bite'], at: 1 });
  assert.deepEqual(due.streakGain, { from: 4, to: 6 });
  assert.deepEqual(due.levelUps, [3]);
  assert.deepEqual(due.newBadges, ['streak_3']);
  assert.equal(due.firstRun, false);
});

test('celebrationsDue: a loss lowers seen streak so recovery is not re-celebrated', () => {
  const lost = celebrationsDue({ streak: 2, level: 2, badges: new Set() }, { streak: 9, level: 2, badges: [], at: 1 });
  assert.equal(lost.streakLost, true);
  assert.equal(lost.streakGain, null);
  assert.equal(lost.nextSeen.streak, 2);
  const next = celebrationsDue({ streak: 3, level: 2, badges: new Set() }, lost.nextSeen);
  assert.deepEqual(next.streakGain, { from: 2, to: 3 });
});

test('celebrationsDue never lowers level or drops badges', () => {
  const due = celebrationsDue({ streak: 1, level: 4, badges: new Set() }, { streak: 1, level: 5, badges: ['streak_7'], at: 1 });
  assert.equal(due.nextSeen.level, 5);
  assert.deepEqual(due.levelUps, []);
  assert.deepEqual(due.nextSeen.badges, ['streak_7']);
});

test('mergeSeen prefers the most recently written copy', () => {
  const a = { streak: 9, level: 2, badges: [], at: 100 };
  const b = { streak: 2, level: 2, badges: [], at: 200 };
  assert.equal(mergeSeen(null, a), a);
  assert.equal(mergeSeen(a, null), a);
  assert.equal(mergeSeen(a, b), b);
  assert.equal(mergeSeen(null, null), null);
});

test('a pending meal on a recent day is not a streak loss, and resolving it is not a new gain', () => {
  const hits = daysOf('2026-12-14', 6); // 12-14..12-19: streak 6
  const seen = celebrationsDue(replay(hits, H, NOW), null).nextSeen;
  assert.equal(seen.streak, 6);
  const pending = [...hits, meal('2026-12-19', 20, { status: 'pending' })];
  const r = replay(pending, H, NOW);
  assert.equal(r.streak, 5);
  assert.equal(r.streakHigh, 6);
  const due = celebrationsDue(r, seen);
  assert.equal(due.streakLost, false);
  assert.equal(due.nextSeen.streak, 6);
  const resolved = [...hits, meal('2026-12-19', 20, done(0))];
  assert.equal(celebrationsDue(replay(resolved, H, NOW), due.nextSeen).streakGain, null);
});

test('a partial streak drop reports the new streak', () => {
  const due = celebrationsDue({ streak: 3, streakHigh: 3, level: 2, badges: new Set() }, { streak: 10, level: 2, badges: [], at: 1 });
  assert.equal(due.streakLost, true);
  assert.equal(due.streakNow, 3);
});

/* ---------- activity and cheat days ---------- */

// An activity row with one workout at 07:00 on `day`.
const row = (day, burn_kcal = 300, id = `w-${day}`) =>
  ({ day, workouts: [{ id, start_time: `${day}T07:00:00`, burn_kcal }] });
const G0 = [{ from: '2026-11-01', goals: { calories: 2000 } }]; // U 0: every session is extra

// 10 hits from 12-01 earn a token; an extra 1200 kcal session on 12-11
// (eaten back 600) puts 600 kcal in the bank; 12-12 is the cheat day.
function cheatSetup(cheatKcal, { activityFrom = '2026-12-01', now = '2026-12-13' } = {}) {
  const entries = [...daysOf('2026-12-01', 10), meal('2026-12-11', 12, done(2600)),
    meal('2026-12-12', 12, done(cheatKcal))];
  return replay(entries, G0, at(now), {
    activityRows: [row('2026-12-11', 1200)], activityFrom, cheatDays: [{ day: '2026-12-12' }],
  });
}

test('replay: no activity opts is unchanged', () => {
  const e = [...daysOf('2026-12-05', 7), meal('2026-12-13', 12, done(500)), ...daysOf('2026-12-14', 4)];
  const a = replay(e, H, NOW);
  const b = replay(e, H, NOW, {});
  assert.equal(b.streak, a.streak);
  assert.deepEqual(b.days, a.days);
  assert.equal(b.xp, a.xp);
  assert.deepEqual(b.today.goals, a.today.goals);
  assert.equal(b.tokens, 0);
  assert.equal(b.bank, 0);
});

test('replay: days before activityFrom are unchanged', () => {
  const e = [meal('2026-12-05', 12, done(2400)), ...daysOf('2026-12-06', 4)];
  const opts = { activityRows: [row('2026-12-05', 1000), row('2026-12-07', 1000)], activityFrom: '2026-12-10' };
  const base = replay(e, G0, NOW);
  const r = replay(e, G0, NOW, opts);
  for (const k of ['2026-12-05', '2026-12-06', '2026-12-07', '2026-12-08', '2026-12-09']) {
    assert.equal(r.days.get(k), base.days.get(k), k);
  }
  assert.equal(r.days.get('2026-12-05'), 'miss');
  assert.equal(r.tokensEarned, 0);
  assert.equal(r.bank, 0);
});

test('replay: rest-day target judges the day', () => {
  const h = [{ from: '2026-12-01', goals: { calories: 2000, usual_sessions: 4 } }];
  const opts = { activityFrom: '2026-12-01' };
  const hit = replay([meal('2026-12-10', 12, done(1990))], h, NOW, opts);
  assert.equal(hit.targets.get('2026-12-10').goals.calories, 1885);
  assert.equal(hit.targets.get('2026-12-10').reason, 'rest');
  assert.equal(hit.days.get('2026-12-10'), 'hit');
  assert.equal(replay([meal('2026-12-10', 12, done(1640))], h, NOW, opts).days.get('2026-12-10'), 'miss');
  assert.equal(hit.today.goals.calories, 1885);
  assert.deepEqual(hit.today.adjust, { delta: -115, reason: 'rest' });
  assert.ok(hit.targets.has('2026-12-21'), 'targets run through tomorrow');
});

test('replay: U follows goal history', () => {
  const h = [
    { from: '2026-11-30', goals: { calories: 2000, usual_sessions: 4 } },
    { from: '2026-12-07', goals: { calories: 2000, usual_sessions: 0 } },
  ];
  const e = [meal('2026-12-03', 12, done(2150)), meal('2026-12-09', 12, done(2150))];
  const r = replay(e, h, NOW, { activityFrom: '2026-11-30' });
  assert.equal(r.targets.get('2026-12-03').goals.calories, 1885);
  assert.equal(r.targets.get('2026-12-09').goals.calories, 2000);
  assert.equal(r.days.get('2026-12-03'), 'miss');
  assert.equal(r.days.get('2026-12-09'), 'hit');
});

test('replay: 10 hit days earn a token', () => {
  const nine = replay(daysOf('2026-12-01', 9), G0, NOW, { activityFrom: '2026-12-01' });
  assert.equal(nine.tokens, 0);
  assert.equal(nine.hitsTowardToken, 9);
  const ten = replay(daysOf('2026-12-01', 10), G0, NOW, { activityFrom: '2026-12-01' });
  assert.equal(ten.tokens, 1);
  assert.equal(ten.tokensEarned, 1);
  assert.equal(ten.hitsTowardToken, 0);
  const late = replay(daysOf('2026-12-01', 10), G0, NOW, { activityFrom: '2026-12-02' });
  assert.equal(late.tokens, 0, 'hits before activityFrom do not count');
});

test('replay: tokens cap at 3', () => {
  const r = replay(daysOf('2026-11-10', 40), G0, NOW, { activityFrom: '2026-11-10' });
  assert.equal(r.tokens, 3);
  assert.equal(r.tokensEarned, 4);
});

test('replay: strong week earns a token', () => {
  const h = [{ from: '2026-11-01', goals: { calories: 2000, usual_sessions: 2 } }];
  const e = daysOf('2026-12-07', 5); // Mon 12-07 .. Fri 12-11
  const rows = [row('2026-12-08'), row('2026-12-10')];
  const r = replay(e, h, NOW, { activityRows: rows, activityFrom: '2026-12-07' });
  assert.equal(r.days.get('2026-12-08'), 'hit');
  assert.equal(r.tokens, 1);
  assert.equal(replay(e, h, NOW, { activityRows: rows.slice(0, 1), activityFrom: '2026-12-07' }).tokens, 0);
  assert.equal(replay(e.slice(0, 4), h, NOW, { activityRows: rows, activityFrom: '2026-12-07' }).tokens, 0);
  const cur = replay(daysOf('2026-12-14', 3), h, NOW, { activityRows: [row('2026-12-15')], activityFrom: '2026-12-07' });
  assert.deepEqual(cur.week, { sessions: 1, usual: 2, hits: 3 });
});

test('replay: cheat day within ceiling keeps the streak', () => {
  const before = cheatSetup(2500, { now: '2026-12-12' });
  assert.equal(before.tokens, 1);
  assert.equal(before.bank, 600);
  const r = cheatSetup(2500);
  assert.equal(r.days.get('2026-12-12'), 'cheat');
  assert.equal(r.streak, before.streak);
  assert.equal(r.streak, 11);
  assert.equal(r.tokens, 0);
  assert.equal(r.tokensEarned, 1);
  assert.equal(r.bank, 0);
  assert.ok(r.badges.has('treat_day'));
  assert.ok(BADGES.some(b => b.id === 'treat_day' && b.icon === 'b-treat'));
});

test('replay: cheat day eaten within normal bands refunds', () => {
  const r = cheatSetup(2100);
  assert.equal(r.days.get('2026-12-12'), 'hit');
  assert.equal(r.tokens, 1);
  assert.equal(r.bank, 600);
  assert.ok(!r.badges.has('treat_day'));
});

test('replay: over the ceiling is a miss and spends the token', () => {
  const r = cheatSetup(2700);
  assert.equal(r.days.get('2026-12-12'), 'frozen'); // the 7-day freeze covers it
  assert.equal(r.tokens, 0);
  assert.equal(r.bank, 0);
  assert.ok(!r.badges.has('treat_day'));
});

test('replay: an unaffordable cheat day is judged normally', () => {
  const r = cheatSetup(2500, { activityFrom: '2026-12-11' });
  assert.equal(r.tokens, 0);
  assert.equal(r.days.get('2026-12-12'), 'frozen');
  assert.equal(r.bank, 600, 'nothing spent');
  assert.ok(!r.badges.has('treat_day'));
});

test('replay: bank expires after 14 days', () => {
  const opts = { activityRows: [row('2026-11-30', 1000)], activityFrom: '2026-11-01' };
  assert.equal(replay([], G0, NOW, opts).bank, 0);
  assert.equal(replay([], G0, at('2026-12-10'), opts).bank, 500);
});

test('replay: today and tomorrow cheat plans', () => {
  const entries = [...daysOf('2026-12-01', 10), meal('2026-12-11', 12, done(2600)), meal('2026-12-12', 8, done(2500))];
  const opts = { activityRows: [row('2026-12-11', 1200)], activityFrom: '2026-12-01' };
  const plain = replay(entries, G0, at('2026-12-12'), opts);
  assert.deepEqual(plain.canCheat, { today: null, tomorrow: null });
  assert.equal(plain.today.cheat, null);
  assert.equal(plain.today.status, 'over');
  const r = replay(entries, G0, at('2026-12-12'),
    { ...opts, cheatDays: [{ day: '2026-12-12' }, { day: '2026-12-13' }] });
  assert.deepEqual(r.today.cheat, { ceiling: 2600 });
  assert.equal(r.today.status, 'cheat');
  assert.deepEqual(r.cheatPlan, [
    { day: '2026-12-12', valid: true, ceiling: 2600 },
    { day: '2026-12-13', valid: false, ceiling: null },
  ]);
  assert.equal(r.canCheat.tomorrow, 'No cheat days collected yet');
  const none = replay(entries, G0, at('2026-12-12'), { activityFrom: '2026-12-01' });
  assert.equal(none.canCheat.today, 'Bank more extra training first');
  assert.equal(replay([], G0, NOW).canCheat.today, 'No cheat days collected yet');
});

test('replay: offered ceilings use each day\'s own bank; sessionUsual mirrors the plan', () => {
  // One token (10 hits); extra sessions on 12-11 (bank 200) and today 12-12 (bank 600, only for tomorrow).
  const entries = daysOf('2026-12-01', 10);
  const opts = { activityRows: [row('2026-12-11', 400), row('2026-12-12', 1200)], activityFrom: '2026-12-01' };
  const r = replay(entries, G0, at('2026-12-12'), opts);
  assert.equal(r.tokens, 1);
  // Today's own deposit (600) lifts today's target to 2600; the bank at the start of today is 200 only.
  assert.deepEqual(r.cheatOffer, { today: 2800, tomorrow: 2800 });
  const onlyToday = replay(entries, G0, at('2026-12-12'), { activityRows: [row('2026-12-12', 1200)], activityFrom: '2026-12-01' });
  assert.deepEqual(onlyToday.cheatOffer, { today: null, tomorrow: 2600 });
  assert.equal(r.canCheat.today, null);
  assert.equal(replay([], G0, NOW).cheatOffer.today, null);
  assert.equal(r.sessionUsual.get('w-2026-12-11'), false);
  const usual = replay(entries, H.map(h => ({ ...h, goals: { calories: 2000, usual_sessions: 1 } })), at('2026-12-12'), opts);
  assert.equal(usual.sessionUsual.get('w-2026-12-11'), true);
  assert.equal(usual.sessionUsual.get('w-2026-12-12'), false);
  assert.equal(replay(entries, G0, at('2026-12-12'), { activityRows: opts.activityRows }).sessionUsual.size, 0);
});

test('celebrationsDue: newTokens', () => {
  const r = { streak: 1, level: 1, badges: new Set(), tokensEarned: 2 };
  const due = celebrationsDue(r, { streak: 1, level: 1, badges: [], at: 1, tokens_earned: 1 });
  assert.equal(due.newTokens, 1);
  assert.equal(due.nextSeen.tokens_earned, 2);
  const old = celebrationsDue(r, { streak: 1, level: 1, badges: [], at: 1 });
  assert.equal(old.newTokens, 0);
  assert.equal(old.nextSeen.tokens_earned, 2);
  assert.equal(celebrationsDue(r, null).newTokens, 0);
});

test('replay: an unresolved cheat day reserves its token', () => {
  // 1 token after 12-10; deposits on 12-11 and 12-12; 12-12 redeemed with a
  // pending meal, 12-13 redeemed too.
  const base = [...daysOf('2026-12-01', 10), meal('2026-12-11', 12, done(2600)), meal('2026-12-13', 12, done(2500))];
  const opts = {
    activityRows: [row('2026-12-11', 1200), row('2026-12-12', 1200)], activityFrom: '2026-12-01',
    cheatDays: [{ day: '2026-12-12' }, { day: '2026-12-13' }],
  };
  const pending = [...base, meal('2026-12-12', 12, { status: 'pending' })];
  const early = replay(pending, G0, at('2026-12-14'), opts);
  assert.equal(early.days.get('2026-12-12'), 'unresolved');
  assert.equal(early.days.get('2026-12-13'), 'frozen', 'no token left for 12-13');
  assert.equal(early.tokens, 0);
  const late = replay(pending, G0, at('2026-12-16'), opts);
  assert.notEqual(late.days.get('2026-12-12'), 'unresolved');
  assert.equal(late.days.get('2026-12-13'), 'frozen', 'unchanged once 12-12 resolves');
  // Resolving as a hit refunds: 12-13 becomes affordable.
  const hit = replay([...base, meal('2026-12-12', 12, done(2600))], G0, at('2026-12-16'), opts);
  assert.equal(hit.days.get('2026-12-12'), 'hit');
  assert.equal(hit.days.get('2026-12-13'), 'cheat');
  // Today right after an unresolved cheat day: the token is held by it.
  const today = replay(pending, G0, at('2026-12-13'), opts);
  assert.equal(today.today.cheat, null);
  assert.equal(today.canCheat.today, 'No cheat days collected yet');
  assert.deepEqual(today.cheatPlan[0], { day: '2026-12-13', valid: false, ceiling: null });
});

/* ---------- final-review fixes ---------- */

test('replay: fallbackUsual fixes earlier weeks whatever the profile activity does later', () => {
  // Goals saved before the feature carry no usual_sessions.
  const h = [{ from: '2026-11-30', goals: { calories: 2000 } }];
  const e = [meal('2026-12-03', 12, done(2150)), ...daysOf('2026-12-04', 5)];
  const run = fallbackActivity => replay(e, h, NOW, { activityFrom: '2026-11-30', fallbackUsual: 4, fallbackActivity });
  const a = run('sedentary');
  const b = run('very_active');
  assert.deepEqual(a.days, b.days);
  assert.equal(a.targets.get('2026-12-03').goals.calories, 1885, 'U 4 from the snapshot');
  assert.equal(a.streak, b.streak);
  // The snapshot wins over the live activity; without one the old fallback still applies.
  const legacy = replay(e, h, NOW, { activityFrom: '2026-11-30', fallbackActivity: 'moderate' });
  assert.equal(legacy.targets.get('2026-12-03').goals.calories, 1885);
});

test('replay: back-to-back cheat days need the bank today\'s cheat will empty', () => {
  // 25 hits from 11-25 earn 2 tokens; an extra 1200 kcal session on 12-19 banks 600.
  const entries = [...daysOf('2026-11-25', 24), meal('2026-12-19', 12, done(2600))];
  const opts = { activityRows: [row('2026-12-19', 1200)], activityFrom: '2026-11-25' };
  const base = replay(entries, G0, at('2026-12-20'), opts);
  assert.equal(base.tokens, 2);
  assert.equal(base.bank, 600);
  const r = replay(entries, G0, at('2026-12-20'),
    { ...opts, cheatDays: [{ day: '2026-12-20' }, { day: '2026-12-21' }] });
  assert.deepEqual(r.cheatPlan, [
    { day: '2026-12-20', valid: true, ceiling: 2600 },
    { day: '2026-12-21', valid: false, ceiling: null },
  ]);
  assert.equal(r.cheatOffer.tomorrow, null);
  const onlyToday = replay(entries, G0, at('2026-12-20'), { ...opts, cheatDays: [{ day: '2026-12-20' }] });
  assert.equal(onlyToday.cheatOffer.tomorrow, null);
});

test('replay: a cheat day within the ceiling but under 90% protein is a miss and spends the token', () => {
  const G = [{ from: '2026-11-01', goals: { calories: 2000, protein_g: 100 } }];
  const entries = [...daysOf('2026-12-01', 10, 2000, { protein_g: 100 }),
    meal('2026-12-11', 12, done(2600, 100)), meal('2026-12-12', 12, done(2500, 50))];
  const r = replay(entries, G, at('2026-12-13'), {
    activityRows: [row('2026-12-11', 1200)], activityFrom: '2026-12-01', cheatDays: [{ day: '2026-12-12' }],
  });
  assert.notEqual(r.days.get('2026-12-12'), 'cheat');
  assert.equal(r.days.get('2026-12-12'), 'frozen'); // miss, covered by the 7-day freeze
  assert.equal(r.tokens, 0);
  assert.equal(r.bank, 0);
  assert.ok(!r.badges.has('treat_day'));
});

test('flat days keep the base goal on training days', () => {
  const rows = [{ day: '2026-12-15', workouts: [{ id: 'w', start_time: '2026-12-15T08:00:00Z', burn_kcal: 500 }] }];
  const r = replay(daysOf('2026-12-01', 19), H, at('2026-12-20'),
    { activityRows: rows, activityFrom: '2026-12-10', flatFrom: '2026-12-10' });
  assert.equal(r.targets.get('2026-12-15').goals.calories, 2000);
  assert.equal(r.targets.get('2026-12-15').delta, 0);
  assert.equal(r.bank, 500);
});

test('flat_from does not re-judge earlier days', () => {
  const rows = [{ day: '2026-12-05', workouts: [{ id: 'w', start_time: '2026-12-05T08:00:00Z', burn_kcal: 500 }] }];
  const opts = { activityRows: rows, activityFrom: '2026-12-01', fallbackUsual: 0 };
  const before = replay(daysOf('2026-12-01', 19), H, at('2026-12-20'), opts);
  const after = replay(daysOf('2026-12-01', 19), H, at('2026-12-20'), { ...opts, flatFrom: '2026-12-10' });
  for (let k = '2026-12-01'; k < '2026-12-10'; k = addDays(k, 1)) assert.equal(after.days.get(k), before.days.get(k));
  assert.equal(after.targets.get('2026-12-05').delta, before.targets.get('2026-12-05').delta);
});

test('today.burn sums today workouts', () => {
  const rows = [{ day: '2026-12-20', workouts: [{ id: 'a', start_time: '2026-12-20T07:00:00Z', burn_kcal: 200 }, { id: 'b', start_time: '2026-12-20T09:00:00Z', burn_kcal: 150 }] }];
  const r = replay([], H, at('2026-12-20'), { activityRows: rows, activityFrom: '2026-12-01', flatFrom: '2026-12-01' });
  assert.equal(r.today.burn, 350);
  assert.equal(r.today.adjust, null);
});
