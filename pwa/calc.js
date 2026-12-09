/*
 * Goal calculator screen: collects the profile, shows the recommended daily
 * intake live (goals.js), and saves profile + goals to user_metadata.
 */
import { FoodAPI } from './db.js';
import { createLogger } from './logger.js';
import { $, el, fmt, toast, segmented } from './ui.js';
import { USUAL_BY_ACTIVITY } from './activity.js';
import {
  ACTIVITY, MOVEMENT, DIETS, calculateTargets, profileProblems,
} from './goals.js';

const log = createLogger('calc');

let ctx = null;
const form = () => $('calc-form');
const seg = {};
const NUMBER_FIELDS = ['birth_year', 'height_cm', 'weight_kg', 'body_fat_pct'];
const TEXT_FIELDS = ['cuisine', 'avoid'];

function readProfile() {
  const f = form().elements;
  const p = {
    sex: seg.sex.get(),
    activity: f.activity.value || null,
    training: seg.training.get(),
    goal: seg.goal.get(),
    pace: seg.pace.get() || 'standard',
    diet: f.diet.value || null,
  };
  for (const k of NUMBER_FIELDS) {
    const n = parseFloat(f[k].value);
    if (Number.isFinite(n)) p[k] = n;
  }
  for (const k of TEXT_FIELDS) {
    const t = f[k].value.trim();
    if (t) p[k] = t.slice(0, 120);
  }
  return p;
}

function fillForm(p = {}) {
  const f = form().elements;
  seg.sex.set(p.sex);
  seg.training.set(p.training || 'none');
  seg.goal.set(p.goal);
  seg.pace.set(p.pace || 'standard');
  fillActivityOptions();
  f.activity.value = p.activity || '';
  const workouts = ctx.hasActivity?.();
  $('calc-workouts-wrap').hidden = !workouts;
  $('calc-activity-hint').hidden = !workouts;
  if (workouts) {
    f.workouts.value = ctx.getGoals()?.usual_sessions ?? ctx.getActivityUsual?.()
      ?? USUAL_BY_ACTIVITY[p.activity] ?? 0;
  }
  f.diet.value = p.diet || '';
  for (const k of [...NUMBER_FIELDS, ...TEXT_FIELDS]) f[k].value = p[k] ?? '';
}

// With workout data the activity question is about everyday movement only.
function fillActivityOptions() {
  const f = form().elements;
  const movement = Boolean(ctx.hasActivity?.());
  f.activity.replaceChildren(
    new Option('Choose…', ''),
    ...Object.entries(ACTIVITY).map(([k, a]) => {
      const m = movement ? MOVEMENT[k] : a;
      return new Option(`${m.label} · ${m.hint}`, k);
    }),
  );
}

function macroCell(name, grams, kcalPerG, total) {
  const pct = total ? Math.round(grams * kcalPerG / total * 100) : 0;
  return el('div', 'calc-macro', [
    el('span', 'macro-name', name),
    el('span', 'calc-macro-val', `${fmt(grams)} g`),
    el('span', 'muted', `${pct}%`),
  ]);
}

function renderResult() {
  const p = readProfile();
  $('pace-wrap').hidden = !(p.goal === 'lose' || p.goal === 'gain');
  const box = $('calc-result');
  box.innerHTML = '';
  const problems = profileProblems(p);
  $('calc-save').disabled = problems.length > 0;
  if (problems.length) {
    box.append(
      el('h3', 'calc-result-title', 'Your daily targets'),
      el('p', 'muted', 'Fill in the details above to see them.'),
    );
    return;
  }
  const t = calculateTargets(p);
  const change = t.weekly_change_kg;
  const wasKcal = ctx.hasActivity?.() ? ctx.getGoals()?.calories : null;
  const deltaKcal = t.calories - t.tdee;
  box.append(
    el('h3', 'calc-result-title', 'Your daily targets'),
    el('div', 'calc-kcal', [el('span', 'day-kcal', fmt(t.calories)), el('span', 'day-of', 'kcal a day')]),
    ...(wasKcal && wasKcal !== t.calories ? [el('p', 'muted', `was ${fmt(wasKcal)} kcal`)] : []),
    el('div', 'calc-macros', [
      macroCell('Protein', t.protein_g, 4, t.calories),
      macroCell('Carbs', t.carbs_g, 4, t.calories),
      macroCell('Fat', t.fat_g, 9, t.calories),
    ]),
    el('p', 'calc-fiber', `Fibre: aim for ${t.fiber_g} g or more.`),
    el('ul', 'calc-why', [
      el('li', null, `Resting burn ${fmt(t.bmr)} kcal (${t.method}) × ${ACTIVITY[p.activity].factor} for activity = about ${fmt(t.tdee)} kcal a day.`),
      deltaKcal
        ? el('li', null, `${deltaKcal < 0 ? '−' : '+'}${fmt(Math.abs(deltaKcal))} kcal a day ≈ ${Math.abs(change)} kg ${change < 0 ? 'lost' : 'gained'} a week.`)
        : el('li', null, 'Eating at your daily burn keeps your weight steady.'),
      el('li', null, `Protein ${t.protein_per_kg} g per kg; fat about 27% of calories; carbs fill the rest.`),
      ...t.notes.map(n => el('li', null, n)),
    ]),
    el('details', 'calc-sources', [
      el('summary', null, 'How this is worked out'),
      el('p', 'muted', 'Mifflin-St Jeor equation (Frankenfield 2005), or Katch-McArdle with body fat. '
        + 'Fat-loss pace 0.5-1% of body weight a week and muscle gain 0.25-0.5% (Helms 2014, Iraki 2019). '
        + 'Protein 1.6-2.2 g/kg with training (Morton 2018 meta-analysis, ISSN 2017); at least 1.2 g/kg from 65. '
        + 'Fat within 20-35% of energy (IOM, ICMR-NIN 2020). Fibre 14 g per 1000 kcal. '
        + 'These are estimates: check your weight trend over 2-3 weeks and adjust by about 100-200 kcal. '
        + 'Not for pregnancy, under-18s or medical conditions: ask a doctor or dietitian.'),
    ]),
  );
}

export function openCalc() {
  fillForm(ctx.getProfile() || {});
  renderResult();
  $('calc').hidden = false;
  $('calc').querySelector('.editor-body').scrollTop = 0;
}

function closeCalc() {
  $('calc').hidden = true;
}

function usualSessions(p) {
  if (ctx.hasActivity?.()) {
    const n = parseInt(form().elements.workouts.value, 10);
    if (Number.isFinite(n)) return Math.min(14, Math.max(0, n));
  }
  return USUAL_BY_ACTIVITY[p.activity] ?? 0;
}

async function save() {
  const p = readProfile();
  const t = calculateTargets(p);
  if (!t) return;
  const goals = {
    calories: t.calories, protein_g: t.protein_g, carbs_g: t.carbs_g, fat_g: t.fat_g, fiber_g: t.fiber_g,
    usual_sessions: usualSessions(p),
  };
  $('calc-save').disabled = true;
  try {
    const meta = await FoodAPI.saveProfile({ ...p, updated_at: new Date().toISOString() }, goals, await ctx.goalHistoryWith?.(goals));
    log.info('profile + goals saved', goals);
    closeCalc();
    toast('Goals updated');
    ctx.onSaved(meta);
  } catch (err) {
    log.error(err);
    toast(`Could not save: ${err.message}`, 4000);
  } finally {
    $('calc-save').disabled = false;
  }
}

export function initCalc(context) {
  ctx = context;
  const f = form();
  fillActivityOptions();
  f.elements.diet.append(
    new Option('Choose…', ''),
    ...Object.entries(DIETS).map(([k, label]) => new Option(label, k)),
  );
  for (const name of ['sex', 'training', 'goal', 'pace']) {
    seg[name] = segmented(f.querySelector(`[data-field="${name}"]`), renderResult);
  }
  f.addEventListener('input', renderResult);
  f.addEventListener('submit', e => e.preventDefault());
  $('calc-cancel').addEventListener('click', closeCalc);
  $('calc-save').addEventListener('click', save);
}
