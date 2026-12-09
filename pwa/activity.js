// Activity-adjusted daily targets: usual sessions per week and per-day
// calorie/carb shifts around Hevy training. Pure functions, no I/O.
// Spec: docs/superpowers/specs/2026-12-09-activity-targets-cheat-days-design.md
// ("Daily targets"). game.js imports this module, never the reverse.
import { addDays, dateFromKey } from './ui.js';

export const SHIFT_KCAL = 200;
export const USUAL_BY_ACTIVITY = { sedentary: 0, light: 2, moderate: 4, active: 6, very_active: 10 };
export const MIN_BANK_KCAL = 100;

const EARN_BACK = 0.5;
const CARB_FLOOR = 0.5;
const round5 = x => Math.round(x / 5) * 5;

// Goals without usual_sessions use fallbackUsual (a saved snapshot) when it
// is a number, else the level for fallbackActivity, else 0.
export function usualSessions(goals, fallbackActivity, fallbackUsual = null) {
  const u = goals?.usual_sessions;
  if (typeof u === 'number' && Number.isFinite(u)) return u;
  if (typeof fallbackUsual === 'number' && Number.isFinite(fallbackUsual)) return fallbackUsual;
  return USUAL_BY_ACTIVITY[fallbackActivity] ?? 0;
}

// Monday on or before `key`.
export function weekStart(key) {
  return addDays(key, -((dateFromKey(key).getDay() + 6) % 7));
}

const timeOf = t => (typeof t === 'number' ? t : new Date(t).getTime());

// rows: [{ day, workouts: [{ id, start_time, burn_kcal }] }]
// -> Map<dayKey, { usual, extra, eatBack, deposit, sessions: [{ id, usual }] }>
// From flatFrom (a day key) every session deposits its whole burn and eats
// none back; earlier days keep the usual/extra rules.
export function planDays(rows, usualForWeek, flatFrom = null) {
  const weeks = new Map();
  for (const row of rows || []) {
    for (const w of row.workouts || []) {
      const wk = weekStart(row.day);
      if (!weeks.has(wk)) weeks.set(wk, []);
      weeks.get(wk).push({ day: row.day, id: w.id, t: timeOf(w.start_time), burn: Number(w.burn_kcal) || 0 });
    }
  }
  const plan = new Map();
  for (const [monday, list] of weeks) {
    const U = usualForWeek(monday);
    list.sort((a, b) => a.t - b.t);
    list.forEach((s, i) => {
      const isUsual = i < U;
      let d = plan.get(s.day);
      if (!d) plan.set(s.day, d = { usual: 0, extra: 0, eatBack: 0, deposit: 0, sessions: [] });
      d.sessions.push({ id: s.id, usual: isUsual });
      const flat = !!flatFrom && s.day >= flatFrom;
      if (flat) d.deposit += Math.round(s.burn);
      if (isUsual) { d.usual++; return; }
      if (flat) { d.extra++; return; }
      const back = Math.round(EARN_BACK * s.burn);
      d.extra++;
      d.eatBack += back;
      d.deposit += Math.round(s.burn) - back;
    });
  }
  return plan;
}

// Shift one day's calorie and carb goals. `plan` is undefined on a rest day.
export function adjustTargets(goals, plan, U) {
  if (!goals || !goals.calories) return { goals, delta: 0, reason: 'rest' };
  const reason = plan?.extra > 0 ? 'extra' : plan?.usual > 0 ? 'training' : 'rest';
  let delta = -round5(SHIFT_KCAL * U / 7) + SHIFT_KCAL * (plan?.usual || 0) + (plan?.eatBack || 0);
  const out = { ...goals };
  if (typeof goals.carbs_g === 'number') {
    const floor = CARB_FLOOR * goals.carbs_g;
    const carbs = Math.max(goals.carbs_g + delta / 4, floor);
    if (carbs === floor && goals.carbs_g + delta / 4 < floor) delta = 4 * (carbs - goals.carbs_g);
    out.carbs_g = Math.round(carbs);
  }
  delta = Math.round(delta);
  out.calories = Math.round(goals.calories + delta);
  return { goals: out, delta, reason };
}
