/*
 * First-run onboarding. A few short steps collect the profile the goal
 * calculator and the AI features use (goals.js), show the daily targets it
 * gives, introduce the AI features, offer an AI meal plan, then land on the
 * Diary. Shown once: finishing or skipping sets user_metadata.onboarded_at.
 * Accounts that already have a profile never see it.
 */
import { FoodAPI } from './db.js';
import { createLogger } from './logger.js';
import { $, el, fmt, toast, segmented } from './ui.js';
import { ACTIVITY, DIETS, calculateTargets } from './goals.js';
import { icon } from './screens.js';
import { countUp, confetti, reducedMotion } from './celebrate.js';
import { USUAL_BY_ACTIVITY } from './activity.js';

const log = createLogger('onboarding');

let ctx = null;
// { step, dir: 'fwd' | 'back', p: profile draft, age, busy }
let state = null;

export function needsOnboarding(meta) {
  return !!meta && !meta.onboarded_at && !meta.profile;
}

/* ---------- small builders ---------- */

function heading(title, lead) {
  return [el('h1', 'ob-title', title), lead && el('p', 'ob-lead', lead)];
}

// A .segmented group bound to state.p[field].
function choiceGroup(field, options, cls) {
  const group = el('div', `segmented ${cls}`, options.map(([value, label]) => {
    const b = el('button', null, label);
    b.type = 'button';
    b.dataset.value = value;
    return b;
  }));
  group.setAttribute('role', 'radiogroup');
  const seg = segmented(group, v => { state.p[field] = v; refreshFooter(); });
  seg.set(state.p[field]);
  return group;
}

// Big number input with a unit inside it.
function numberField(label, unit, value, attrs, onValue) {
  const input = el('input', 'input');
  Object.assign(input, { type: 'number', inputMode: attrs.inputMode || 'decimal', placeholder: attrs.placeholder });
  for (const k of ['min', 'max', 'step']) if (attrs[k] != null) input.setAttribute(k, attrs[k]);
  input.value = value ?? '';
  input.addEventListener('input', () => {
    const n = parseFloat(input.value);
    onValue(Number.isFinite(n) ? n : undefined);
    refreshFooter();
  });
  input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); next(); } });
  const wrap = el('label', 'ob-num', [
    el('span', 'field-label', label),
    el('span', 'ob-num-box', [input, el('span', 'ob-unit', unit)]),
  ]);
  return wrap;
}

// Tappable card that sets state.p[field] = value.
function choiceCard(field, value, { title, hint, art }) {
  const b = el('button', 'ob-choice', [
    art,
    el('span', 'ob-choice-text', [el('strong', null, title), hint && el('small', null, hint)]),
    el('span', 'ob-tick', [icon('i-check')]),
  ]);
  b.type = 'button';
  b.setAttribute('role', 'radio');
  const sync = () => {
    const on = state.p[field] === value;
    b.classList.toggle('active', on);
    b.setAttribute('aria-checked', String(on));
  };
  b.addEventListener('click', () => {
    state.p[field] = value;
    for (const sib of b.parentElement.querySelectorAll('.ob-choice')) sib._sync?.();
    refreshFooter();
    if (field === 'goal') renderPace();
  });
  b._sync = sync;
  sync();
  return b;
}

function textInput(name, placeholder) {
  const input = el('input', 'input');
  Object.assign(input, { type: 'text', maxLength: 120, placeholder, autocomplete: 'off', value: state.p[name] || '' });
  input.addEventListener('input', () => { state.p[name] = input.value; });
  return input;
}

/* ---------- steps ---------- */

const FOODS = ['🥗', '🍛', '🍳', '🥑', '🍎', '🍜'];

const STEPS = [
  {
    id: 'welcome',
    next: "Let's go",
    render: () => [
      el('div', 'ob-hero', [
        el('div', 'ob-orb', [icon('i-spark')]),
        ...FOODS.map((f, k) => {
          const s = el('span', 'ob-food', f);
          s.style.setProperty('--k', k);
          s.setAttribute('aria-hidden', 'true');
          return s;
        }),
      ]),
      ...heading('Welcome to Food Logger',
        'Snap a photo of your meal and AI works out the calories and macros. First, a few quick questions so your targets fit you.'),
    ],
  },
  {
    id: 'about',
    render: () => [
      ...heading('A bit about you', 'Sex and age set how much energy your body burns at rest.'),
      el('div', 'field-label', 'Sex'),
      choiceGroup('sex', [['female', 'Female'], ['male', 'Male']], 'two'),
      numberField('Age', 'years', state.age, { inputMode: 'numeric', min: 18, max: 100, placeholder: '28' }, v => {
        state.age = v;
        state.p.birth_year = Number.isFinite(v) ? new Date().getFullYear() - Math.round(v) : undefined;
      }),
    ],
    valid: () => ['male', 'female'].includes(state.p.sex) && state.age >= 18 && state.age <= 100,
    hint: () => (state.age > 0 && state.age < 18 ? 'The targets are worked out for adults, 18 and over.' : ''),
  },
  {
    id: 'body',
    render: () => [
      ...heading('Height and weight', 'Used for your calorie and protein targets. Only you can see them.'),
      el('div', 'ob-fields', [
        numberField('Height', 'cm', state.p.height_cm, { min: 120, max: 230, step: 0.5, placeholder: '170' }, v => { state.p.height_cm = v; }),
        numberField('Weight', 'kg', state.p.weight_kg, { min: 30, max: 300, step: 0.1, placeholder: '70' }, v => { state.p.weight_kg = v; }),
      ]),
    ],
    valid: () => state.p.height_cm >= 120 && state.p.height_cm <= 230 && state.p.weight_kg >= 30 && state.p.weight_kg <= 300,
  },
  {
    id: 'activity',
    render: () => [
      ...heading('How active are you?', 'Think of a normal week.'),
      el('div', 'ob-choices', Object.entries(ACTIVITY).map(([k, a], i) => choiceCard('activity', k, {
        title: a.label,
        hint: a.hint,
        art: el('span', 'ob-meter', [0, 1, 2, 3, 4].map(n => el('i', n <= i ? 'on' : null))),
      }))),
      el('div', 'field-label', 'Exercise you do most'),
      choiceGroup('training', [['none', 'None'], ['cardio', 'Cardio/sport'], ['strength', 'Weights']], 'three'),
    ],
    valid: () => !!ACTIVITY[state.p.activity],
  },
  {
    id: 'goal',
    render: () => [
      ...heading("What's your goal?", 'You can change it any time.'),
      el('div', 'ob-choices', [
        choiceCard('goal', 'lose', { title: 'Lose fat', hint: 'Eat a little under what you burn', art: el('span', 'ob-choice-icon', [icon('i-flame')]) }),
        choiceCard('goal', 'maintain', { title: 'Maintain', hint: 'Stay where you are, eat well', art: el('span', 'ob-choice-icon', [icon('i-target')]) }),
        choiceCard('goal', 'gain', { title: 'Build muscle', hint: 'A small surplus and more protein', art: el('span', 'ob-choice-icon', [icon('b-bolt')]) }),
      ]),
      el('div', 'ob-pace', null),
    ],
    after: () => renderPace(),
    valid: () => ['lose', 'maintain', 'gain'].includes(state.p.goal),
  },
  {
    id: 'food',
    render: () => [
      ...heading('How do you eat?', 'This shapes your AI meal plans and suggestions.'),
      el('div', 'field-label', 'Diet'),
      dietChips(),
      el('label', 'field-label', 'Food you like'),
      textInput('cuisine', 'North Indian home food, salads'),
      el('label', 'field-label', ['Allergies or foods to avoid ', el('span', 'muted', 'optional')]),
      textInput('avoid', 'peanuts, mushrooms'),
    ],
    next: 'See my targets',
  },
  {
    id: 'targets',
    render: renderTargets,
    next: 'Looks good',
  },
  {
    id: 'ai',
    render: () => [
      ...heading('Meet your AI helpers', 'Three things that do the boring work for you.'),
      aiCard('i-camera', 'Snap and estimate', 'Take a photo of any meal. AI names the foods and estimates calories, protein, carbs and fat in seconds.'),
      aiCard('i-star', 'Nightly review', 'At 11 PM AI scores your day out of 10 against your goals, with tips when there is room to improve.'),
      aiCard('i-list', 'Meal plans built for you', 'A week of meals that hit your targets, in the food you like, with no foods you avoid.'),
    ],
    next: 'Next',
  },
  {
    id: 'plan',
    render: () => [
      el('div', 'ob-week', ['M', 'T', 'W', 'T', 'F', 'S', 'S'].map((d, i) => {
        const s = el('span', null, [el('b', null, d)]);
        s.style.setProperty('--d', i);
        s.style.setProperty('--h', `${45 + ((i * 37) % 45)}%`);
        return s;
      })),
      ...heading('Want a meal plan made with AI?',
        `A 7-day plan around your ${fmt(calculateTargets(fullProfile())?.calories || 0)} kcal target. It takes about half a minute, and you can tweak any meal.`),
      planButton('primary-btn wide ob-cta', [icon('i-spark'), el('span', null, 'Yes, build my plan')], true),
      planButton('secondary-btn wide ob-later', 'Not now, take me to my diary', false),
    ],
    footer: false,
  },
  {
    id: 'done',
    render: () => [
      el('div', 'ob-done', [
        el('div', 'ob-check', [doneCheck()]),
        el('h1', 'ob-title', "You're all set"),
        el('p', 'ob-lead', state.wantPlan ? 'Opening the meal planner…' : 'Taking you to your diary…'),
      ]),
    ],
    footer: false,
    top: false,
  },
];

// Steps between welcome and done count towards the progress bar.
const COUNTED = STEPS.length - 2;

function fullProfile() {
  const p = { ...state.p };
  p.training ||= 'none';
  p.pace ||= 'standard';
  for (const k of ['cuisine', 'avoid']) {
    const t = String(p[k] || '').trim().slice(0, 120);
    if (t) p[k] = t; else delete p[k];
  }
  if (!p.diet) delete p.diet;
  return p;
}

function dietChips() {
  const wrap = el('div', 'ob-chips');
  wrap.setAttribute('role', 'radiogroup');
  for (const [k, label] of Object.entries(DIETS)) {
    const b = el('button', 'ob-chip', label);
    b.type = 'button';
    b.setAttribute('role', 'radio');
    const on = state.p.diet === k;
    b.classList.toggle('active', on);
    b.setAttribute('aria-checked', String(on));
    b.addEventListener('click', () => {
      state.p.diet = state.p.diet === k ? null : k;
      for (const c of wrap.children) {
        const sel = c === b && state.p.diet === k;
        c.classList.toggle('active', sel);
        c.setAttribute('aria-checked', String(sel));
      }
    });
    wrap.append(b);
  }
  return wrap;
}

function renderPace() {
  const box = document.querySelector('#onboarding .ob-pace');
  if (!box) return;
  const show = state.p.goal === 'lose' || state.p.goal === 'gain';
  if (show && !state.p.pace) state.p.pace = 'standard';
  box.replaceChildren(...(show ? [
    el('div', 'field-label', 'Pace'),
    choiceGroup('pace', [['slow', 'Gentle'], ['standard', 'Steady'], ['fast', 'Faster']], 'three'),
  ] : []));
  box.classList.toggle('open', show);
}

function aiCard(iconId, title, text) {
  return el('div', 'ob-ai-card', [
    el('span', 'ob-choice-icon', [icon(iconId)]),
    el('span', 'ob-choice-text', [el('strong', null, title), el('small', null, text)]),
  ]);
}

const SVG_NS = 'http://www.w3.org/2000/svg';
function svgEl(tag, attrs) {
  const n = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  return n;
}

function doneCheck() {
  const s = svgEl('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' });
  s.append(svgEl('path', { d: 'm5 12.5 4.5 4.5L19 7.5', pathLength: '1' }));
  return s;
}

// Calorie ring split into protein / carbs / fat, plus three macro tiles.
function renderTargets() {
  const t = calculateTargets(fullProfile());
  if (!t) return heading('Almost there', 'Go back and fill in the missing details.');
  const parts = [
    ['Protein', t.protein_g, 4, 'var(--protein)'],
    ['Carbs', t.carbs_g, 4, 'var(--carbs)'],
    ['Fat', t.fat_g, 9, 'var(--fat)'],
  ];
  const total = parts.reduce((s, [, g, k]) => s + g * k, 0) || 1;
  const ring = svgEl('svg', { viewBox: '0 0 120 120', 'aria-hidden': 'true' });
  ring.append(svgEl('circle', { class: 'track', cx: 60, cy: 60, r: 52, pathLength: 100 }));
  let start = 0;
  parts.forEach(([, g, k, color], j) => {
    const len = (g * k) / total * 100;
    const arc = svgEl('circle', {
      class: 'arc', cx: 60, cy: 60, r: 52, pathLength: 100,
      'stroke-dasharray': `${Math.max(0, len - 1.6)} 100`, 'stroke-dashoffset': String(-start),
    });
    arc.style.stroke = color;
    arc.style.setProperty('--j', j);
    ring.append(arc);
    start += len;
  });
  const kcal = el('span', 'n', '0');
  const change = t.weekly_change_kg;
  const pace = change
    ? `About ${Math.abs(change)} kg ${change < 0 ? 'lost' : 'gained'} a week.`
    : 'Eating this keeps your weight steady.';
  const out = [
    ...heading('Your daily targets', `Your body burns about ${fmt(t.tdee)} kcal a day. ${pace}`),
    el('div', 'ob-ring', [ring, el('div', 'ob-ring-label', [kcal, el('span', 'muted', 'kcal a day')])]),
    el('div', 'ob-macros', parts.map(([name, g, k, color], j) => {
      const tile = el('div', 'ob-macro', [
        el('span', 'muted', name),
        el('strong', null, `${fmt(g)} g`),
        el('span', 'ob-bar', [el('i')]),
      ]);
      tile.style.setProperty('--c', color);
      tile.style.setProperty('--w', `${Math.round(g * k / total * 100)}%`);
      tile.style.setProperty('--j', j);
      return tile;
    })),
    el('p', 'ob-note muted', `Fibre: ${t.fiber_g} g or more. These are estimates; check your weight trend after 2-3 weeks. You can change them in your profile.`),
  ];
  setTimeout(() => countUp(kcal, 0, t.calories, 1100), reducedMotion() ? 0 : 250);
  return out;
}

function planButton(cls, content, wantPlan) {
  const b = el('button', cls, content);
  b.type = 'button';
  b.addEventListener('click', () => finish(wantPlan, b));
  return b;
}

/* ---------- flow ---------- */

function refreshFooter() {
  const step = STEPS[state.step];
  const ok = !step.valid || step.valid();
  const nextBtn = $('ob-next');
  nextBtn.disabled = !ok || state.busy;
  const hint = step.hint?.() || '';
  $('ob-hint').textContent = hint;
  $('ob-hint').hidden = !hint;
}

function render() {
  const step = STEPS[state.step];
  const root = $('onboarding');
  const body = $('ob-body');
  const content = el('div', 'ob-step', step.render());
  content.dataset.step = step.id;
  content.dataset.dir = state.dir;
  [...content.children].forEach((c, i) => c.style.setProperty('--i', i));
  body.replaceChildren(content);
  body.scrollTop = 0;
  step.after?.();

  const showTop = step.top !== false;
  root.querySelector('.ob-top').style.visibility = showTop ? '' : 'hidden';
  const counted = Math.min(COUNTED, Math.max(0, state.step));
  $('ob-progress-fill').style.width = `${(counted / COUNTED) * 100}%`;
  $('ob-progress').setAttribute('aria-valuenow', String(counted));
  $('ob-back').style.visibility = state.step > 0 ? '' : 'hidden';
  $('ob-skip').hidden = state.step >= STEPS.length - 2;

  $('ob-foot').hidden = step.footer === false;
  $('ob-next').textContent = step.next || 'Continue';
  refreshFooter();

  // Move focus to the heading for screen readers, without scrolling.
  const h = content.querySelector('.ob-title');
  if (h) { h.tabIndex = -1; h.focus({ preventScroll: true }); }
}

function go(i) {
  state.dir = i < state.step ? 'back' : 'fwd';
  state.step = Math.max(0, Math.min(STEPS.length - 1, i));
  render();
}

function next() {
  const step = STEPS[state.step];
  if (state.busy || (step.valid && !step.valid())) return;
  go(state.step + 1);
}

async function finish(wantPlan, btn) {
  if (state.busy) return;
  state.busy = true;
  const buttons = document.querySelectorAll('#onboarding .ob-step button');
  buttons.forEach(b => { b.disabled = true; });
  btn.classList.add('working');
  const p = { ...fullProfile(), updated_at: new Date().toISOString() };
  const t = calculateTargets(p);
  try {
    const goals = {
      calories: t.calories, protein_g: t.protein_g, carbs_g: t.carbs_g, fat_g: t.fat_g, fiber_g: t.fiber_g,
      usual_sessions: USUAL_BY_ACTIVITY[p.activity] ?? 0,
    };
    const meta = await FoodAPI.saveProfile(p, goals, await ctx.goalHistoryWith(goals),
      { onboarded_at: new Date().toISOString() });
    log.info('onboarding done; plan wanted:', wantPlan);
    ctx.onSaved(meta);
  } catch (err) {
    log.error(err);
    toast(`Could not save: ${err.message}`, 4000);
    state.busy = false;
    buttons.forEach(b => { b.disabled = false; });
    btn.classList.remove('working');
    return;
  }
  state.wantPlan = wantPlan;
  state.busy = false;
  go(STEPS.length - 1);
  const r = $('onboarding').querySelector('.ob-check')?.getBoundingClientRect();
  confetti({ count: 140, origin: r ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : undefined });
  setTimeout(() => close(wantPlan), reducedMotion() ? 600 : 1700);
}

async function skip() {
  if (state.busy) return;
  state.busy = true;
  try {
    const meta = await FoodAPI.markOnboarded();
    ctx.onSkipped?.(meta);
  } catch (err) {
    // Not fatal: they'll see onboarding again next time.
    log.warn('could not save onboarded flag:', err.message);
  }
  toast('Set your goals any time from your profile.', 3200);
  close(false);
}

function close(wantPlan) {
  const root = $('onboarding');
  const done = () => {
    root.hidden = true;
    root.classList.remove('leaving');
    $('ob-body').replaceChildren();
    document.documentElement.classList.remove('ob-open');
    state = null;
  };
  ctx.land(wantPlan);
  if (reducedMotion()) { done(); return; }
  root.classList.add('leaving');
  root.addEventListener('animationend', done, { once: true });
}

export function openOnboarding() {
  if (state) return;
  state = { step: 0, dir: 'fwd', p: { training: 'none' }, age: undefined, busy: false, wantPlan: false };
  document.documentElement.classList.add('ob-open');
  $('onboarding').hidden = false;
  log.info('showing onboarding');
  render();
}

export function closeOnboardingSilently() {
  if (!state) return;
  $('onboarding').hidden = true;
  document.documentElement.classList.remove('ob-open');
  state = null;
}

export function initOnboarding(context) {
  ctx = context;
  $('ob-next').addEventListener('click', next);
  $('ob-back').addEventListener('click', () => { if (!state.busy) go(state.step - 1); });
  $('ob-skip').addEventListener('click', skip);
}
