/*
 * Plan tab: shows the active meal plan, and builds new ones either with AI
 * (from goals + profile) or from meals the user types (AI fills in portions
 * and nutrition). Plans are saved to meal_plans through RLS.
 */
import { costTag } from './aicost.js';
import { FoodAPI } from './db.js';
import { createLogger } from './logger.js';
import { $, el, fmt, toast, bar, localDayKey, segmented } from './ui.js';
import { describeProfile } from './goals.js';
import {
  SLOTS, SLOT_LABEL, WEEKDAYS, mealTotals, dayTotalsOf, planDayIndex, offLabel,
} from './plans.js';

const log = createLogger('plan');

let ctx = null;
let plans = [];
let shownDay = null;   // index of the day shown for the active plan
let draft = null;      // plan editor state, null when closed
let busy = false;

/* ---------- shared rendering ---------- */

function macroText(t) {
  return `P ${fmt(t.protein_g)} · C ${fmt(t.carbs_g)} · F ${fmt(t.fat_g)}`;
}

function mealBlock(meal) {
  const t = mealTotals(meal);
  return el('section', 'plan-meal', [
    el('header', 'plan-meal-head', [
      el('div', null, [el('p', 'plan-slot', SLOT_LABEL[meal.slot]), el('h3', 'plan-meal-name', meal.name)]),
      el('div', 'plan-meal-kcal', [el('strong', null, `${fmt(t.calories)}`), el('span', 'muted', ' kcal')]),
    ]),
    el('ul', 'plan-items', meal.items.map(i => el('li', null, [
      el('span', 'plan-item-name', [i.name, i.quantity ? el('span', 'muted', ` · ${i.quantity}`) : null]),
      el('span', 'plan-item-kcal muted', `${fmt(i.calories)}`),
    ]))),
    el('p', 'plan-meal-macros muted', macroText(t)),
  ]);
}

// Day totals with goal bars.
function dayTotalsBlock(day) {
  const t = dayTotalsOf(day);
  const goals = ctx.getGoals();
  const nodes = [el('header', 'day-head', [
    el('div', null, [el('h2', 'day-title', day.label), el('p', 'day-date', 'Planned')]),
    el('div', 'day-total', [
      el('span', 'day-kcal', fmt(t.calories)),
      el('span', 'day-of', goals.calories ? `of ${fmt(goals.calories)} kcal` : 'kcal'),
    ]),
  ])];
  if (goals.calories) nodes.push(bar('day-bar', t.calories, goals.calories));
  if (day.off) nodes.push(el('p', 'plan-off', offLabel(day.off)));
  nodes.push(el('div', 'day-macros', [['protein_g', 'Protein'], ['carbs_g', 'Carbs'], ['fat_g', 'Fat']].map(([k, name]) =>
    el('div', 'macro', [
      el('span', 'macro-name', name),
      el('span', 'macro-val', fmt(t[k])),
      el('span', 'macro-goal', goals[k] ? ` / ${goals[k]} g` : ' g'),
      goals[k] ? bar('macro-bar', t[k], goals[k]) : null,
    ].filter(Boolean)))));
  return nodes;
}

function dayView(day) {
  return [...dayTotalsBlock(day), ...day.meals.map(mealBlock)];
}

function dayChips(days, current, todayIndex, onPick) {
  const row = el('div', 'plan-chips');
  row.setAttribute('role', 'tablist');
  days.forEach((d, i) => {
    const b = el('button', `plan-chip${i === current ? ' active' : ''}`, [
      i === todayIndex ? el('span', 'chip-today', 'Today') : null, d.label,
    ].filter(Boolean));
    b.type = 'button';
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(i === current));
    b.addEventListener('click', () => onPick(i));
    row.appendChild(b);
  });
  return row;
}

/* ---------- Plan tab ---------- */

function emptyState() {
  const goals = ctx.getGoals();
  return el('div', 'plan-empty', [
    el('h2', 'empty-title', 'No meal plan yet'),
    el('p', 'muted', 'Let AI write one for your goals and diet, or type the meals you already plan to eat and AI works out the nutrition.'),
    !goals.calories ? el('p', 'plan-hint', [
      'Set your daily goals first so the plan matches them. ',
      linkButton('Open the goal calculator', () => ctx.openCalc()),
    ]) : null,
    actionButton('Create with AI', () => openPlanEditor('ai'), 'primary-btn'),
    actionButton('Write my own', () => openPlanEditor('manual'), 'secondary-btn wide'),
  ].filter(Boolean));
}

function linkButton(label, onClick) {
  const b = el('button', 'link-btn', label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

function actionButton(label, onClick, cls = 'secondary-btn', cost = null) {
  const b = el('button', cls, cost ? [el('span', null, label), ' ', costTag(cost)] : label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

function eatenToday(plan, todayIndex) {
  if (todayIndex < 0 || shownDay !== todayIndex) return null;
  const today = localDayKey();
  const eaten = ctx.getEntries()
    .filter(e => localDayKey(e.timestamp) === today && e.analysis?.status === 'done')
    .reduce((s, e) => s + (Number(e.analysis.calories) || 0), 0);
  const planned = dayTotalsOf(plan.days[todayIndex]).calories;
  return el('p', 'plan-eaten', `Eaten so far today: ${fmt(eaten)} of ${fmt(planned)} planned kcal`);
}

function activePlanView(plan) {
  const todayIndex = planDayIndex(plan, localDayKey());
  if (shownDay === null || shownDay >= plan.days.length) shownDay = Math.max(0, todayIndex);
  const n = plan.days.length;
  const meta = [
    plan.source === 'ai' ? 'Made with AI' : 'Your plan',
    `${n} day${n === 1 ? '' : 's'}`,
    plan.targets?.calories ? `built for ${fmt(plan.targets.calories)} kcal` : null,
  ].filter(Boolean).join(' · ');
  const body = el('div', 'plan-day');
  body.append(...dayView(plan.days[shownDay]));
  return el('div', 'plan-active', [
    el('header', 'plan-head', [
      el('div', null, [el('p', 'plan-kicker', 'Current plan'), el('h2', 'plan-title', plan.title), el('p', 'muted plan-meta', meta)]),
    ]),
    n > 1 ? dayChips(plan.days, shownDay, todayIndex, i => { shownDay = i; renderPlan(false); }) : null,
    eatenToday(plan, todayIndex),
    body,
    el('div', 'plan-actions', [
      actionButton('New plan', () => { $('plan-source-sheet').hidden = false; }),
      actionButton('Edit', () => openPlanEditor('manual', plan)),
      actionButton('Stop using', () => setActive(null)),
      actionButton('Delete', () => removePlan(plan), 'secondary-btn danger'),
    ]),
  ].filter(Boolean));
}

function otherPlans(list) {
  if (!list.length) return null;
  return el('section', 'plan-others', [
    el('h3', 'review-sub', 'Other plans'),
    el('ul', 'plan-list', list.map(p => el('li', null, [
      el('div', null, [
        el('div', 'plan-list-title', p.title),
        el('div', 'muted plan-list-meta', `${p.source === 'ai' ? 'AI' : 'Yours'} · ${p.days.length} day${p.days.length === 1 ? '' : 's'} · ${new Date(p.created_at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}`),
      ]),
      el('div', 'plan-list-actions', [
        actionButton('Use', () => setActive(p.id)),
        actionButton('Delete', () => removePlan(p), 'text-btn'),
      ]),
    ]))),
  ]);
}

// Fetch the plans list again (the Today screen reads the active plan from it).
export async function loadPlans() {
  plans = await FoodAPI.listPlans();
  return plans;
}

export function resetPlans() { plans = []; }

// The active plan's day for a 'YYYY-MM-DD' key, or null. Uses the last loaded list.
export function getActivePlanDay(dayKey) {
  const active = plans.find(p => p.active);
  const i = active ? planDayIndex(active, dayKey) : -1;
  return i >= 0 ? active.days[i] : null;
}

// reload: fetch plans again (false when only the shown day changed).
export async function renderPlan(reload = true) {
  if (!ctx) return;
  const root = $('plan-body');
  if (reload) {
    try {
      await loadPlans();
    } catch (err) {
      log.error(err);
      root.replaceChildren(el('p', 'muted', 'Could not load your meal plans. Check your connection.'));
      return;
    }
  }
  const active = plans.find(p => p.active);
  const others = plans.filter(p => !p.active);
  root.replaceChildren(...[
    active ? activePlanView(active) : emptyState(),
    otherPlans(others),
  ].filter(Boolean));
}

async function setActive(id) {
  try {
    await FoodAPI.activatePlan(id);
    shownDay = null;
    await renderPlan();
  } catch (err) {
    toast(`Could not update the plan: ${err.message}`, 4000);
  }
}

async function removePlan(plan) {
  if (!confirm(`Delete "${plan.title}"? This can't be undone.`)) return;
  try {
    await FoodAPI.deletePlan(plan.id);
    toast('Plan deleted');
    await renderPlan();
  } catch (err) {
    toast(`Could not delete: ${err.message}`, 4000);
  }
}

/* ---------- plan editor ---------- */

function labelsFor(n) {
  return n === 7 ? WEEKDAYS.slice() : Array.from({ length: n }, (_, i) => `Day ${i + 1}`);
}

// Typed text per slot from a saved plan, for editing.
function textFromDays(days) {
  return days.map(d => {
    const slots = Object.fromEntries(SLOTS.map(s => [s, '']));
    for (const m of d.meals) {
      const text = m.items.map(i => `${i.name}${i.quantity ? ` (${i.quantity})` : ''}`).join(', ');
      slots[m.slot] = slots[m.slot] ? `${slots[m.slot]}; ${text}` : text;
    }
    return { label: d.label, slots };
  });
}

function resizeManual(n) {
  const labels = labelsFor(n);
  const old = draft.manual;
  draft.manual = labels.map((label, i) => ({
    label,
    slots: old[i]?.slots || Object.fromEntries(SLOTS.map(s => [s, ''])),
  }));
}

export function openPlanEditor(mode, plan = null) {
  $('plan-source-sheet').hidden = true;
  draft = {
    mode,                 // 'ai' | 'manual' | 'preview'
    from: mode,           // which form the preview came from
    id: plan?.id || null,
    source: plan?.source || (mode === 'ai' ? 'ai' : 'manual'),
    title: plan?.title || (mode === 'ai' ? 'AI meal plan' : 'My meal plan'),
    dayCount: plan?.days.length || (mode === 'ai' ? 7 : 1),
    notes: plan?.notes || '',
    manual: plan ? textFromDays(plan.days) : [],
    days: null,
  };
  if (!plan) resizeManual(draft.dayCount);
  $('plan-editor').hidden = false;
  renderEditor();
}

export function closePlanEditor() {
  draft = null;
  busy = false;
  $('plan-editor').hidden = true;
  $('plan-editor-body').innerHTML = '';
}

function titleField() {
  const input = el('input', 'input');
  input.id = 'plan-title-input';
  input.maxLength = 60;
  input.value = draft.title;
  input.addEventListener('input', () => { draft.title = input.value; });
  const label = el('label', 'field-label', 'Name');
  label.htmlFor = input.id;
  return [label, input];
}

function daysField(options) {
  const label = el('div', 'field-label', 'Days');
  label.id = 'plan-days-label';
  const group = el('div', `segmented ${options.length === 2 ? 'two' : 'three'}`,
    options.map(n => {
      const b = el('button', null, n === 1 ? '1 day' : n === 7 ? '7 days (week)' : `${n} days`);
      b.type = 'button';
      b.dataset.value = String(n);
      return b;
    }));
  group.setAttribute('role', 'radiogroup');
  group.setAttribute('aria-labelledby', label.id);
  const seg = segmented(group, v => {
    draft.dayCount = Number(v);
    if (draft.mode === 'manual') { resizeManual(draft.dayCount); renderEditor(); }
  });
  seg.set(String(draft.dayCount));
  return [label, group];
}

function aiForm() {
  const goals = ctx.getGoals();
  const profile = ctx.getProfile();
  const notes = el('textarea', 'input textarea');
  notes.id = 'plan-notes';
  notes.rows = 3;
  notes.maxLength = 500;
  notes.placeholder = 'High-protein breakfasts, lunches I can pack, nothing over 30 minutes to cook';
  notes.value = draft.notes;
  notes.addEventListener('input', () => { draft.notes = notes.value; });
  const notesLabel = el('label', 'field-label', [el('span', null, 'Anything else? '), el('span', 'muted', 'optional')]);
  notesLabel.htmlFor = notes.id;

  return [
    el('div', 'plan-basis', [
      el('p', 'plan-slot', 'Built for'),
      el('p', null, goals.calories
        ? `${fmt(goals.calories)} kcal · protein ${goals.protein_g ?? '?'} g · carbs ${goals.carbs_g ?? '?'} g · fat ${goals.fat_g ?? '?'} g`
        : 'No daily goals set yet: the plan will aim for a balanced maintenance diet.'),
      el('p', 'muted', profile ? describeProfile(profile) : 'No diet preferences saved.'),
      linkButton(profile ? 'Change goals or diet' : 'Set goals and diet first', () => ctx.openCalc()),
    ]),
    ...titleField(),
    ...daysField([1, 3, 7]),
    notesLabel, notes,
    actionButton('Create plan', generate, 'primary-btn wide', 'plan'),
  ];
}

function manualForm() {
  const sections = draft.manual.map((d, di) => el('section', 'plan-input-day', [
    draft.manual.length > 1 ? el('h3', 'plan-input-title', d.label) : null,
    ...SLOTS.flatMap(slot => {
      const ta = el('textarea', 'input textarea');
      ta.id = `plan-in-${di}-${slot}`;
      ta.rows = 2;
      ta.maxLength = 600;
      ta.placeholder = {
        breakfast: '2 besan chilla, 1 cup curd',
        lunch: '2 roti, 1 katori dal, salad',
        snack: 'apple, 10 almonds',
        dinner: 'paneer bhurji 100 g, 1 roti, sautéed veg',
      }[slot];
      ta.value = d.slots[slot];
      ta.addEventListener('input', () => { d.slots[slot] = ta.value; });
      const label = el('label', 'field-label', SLOT_LABEL[slot]);
      label.htmlFor = ta.id;
      return [label, ta];
    }),
  ].filter(Boolean)));
  return [
    el('p', 'muted sheet-hint', 'Type what you plan to eat. Amounts help; AI fills in portions and nutrition for the rest.'),
    ...titleField(),
    ...daysField([1, 7]),
    ...sections,
    actionButton('Work out nutrition', estimate, 'primary-btn wide', 'plan'),
  ];
}

function previewView() {
  const days = draft.days;
  draft.previewDay = Math.min(draft.previewDay || 0, days.length - 1);
  const body = el('div', 'plan-day', dayView(days[draft.previewDay]));
  return [
    el('p', 'muted sheet-hint', draft.from === 'ai'
      ? 'Here is your plan. Save it to make it your current plan, or try again for a different one.'
      : 'Check the portions and numbers, then save.'),
    days.length > 1 ? dayChips(days, draft.previewDay, -1, i => { draft.previewDay = i; renderEditor(); }) : null,
    body,
    el('div', 'plan-actions', [
      actionButton('Back to edit', () => { draft.mode = draft.from; renderEditor(); }),
      draft.from === 'ai' ? actionButton('Try again', generate) : null,
    ].filter(Boolean)),
  ].filter(Boolean);
}

// Also called after the goal calculator saves, so the AI form shows new goals.
export function renderEditor() {
  if (!draft) return;
  const body = $('plan-editor-body');
  $('plan-editor-title').textContent = draft.mode === 'preview' ? 'Review plan'
    : draft.mode === 'ai' ? 'Create with AI' : draft.id ? 'Edit plan' : 'Write my own';
  $('plan-editor-save').hidden = draft.mode !== 'preview';
  if (busy) {
    body.replaceChildren(el('div', 'plan-busy', [
      el('div', 'spinner'),
      el('p', null, draft.from === 'ai' ? 'Writing your plan…' : 'Working out the nutrition…'),
      el('p', 'muted', 'This can take up to a minute.'),
    ]));
    return;
  }
  const nodes = draft.mode === 'ai' ? aiForm() : draft.mode === 'manual' ? manualForm() : previewView();
  body.replaceChildren(...nodes);
  body.scrollTop = 0;
}

async function runAI(request) {
  if (busy) return;
  busy = true;
  renderEditor();
  try {
    const { days } = await FoodAPI.planWithAI(request);
    if (!draft) return;
    draft.days = days;
    draft.previewDay = 0;
    draft.mode = 'preview';
  } catch (err) {
    log.error(err);
    toast(err.message, 4000);
  } finally {
    busy = false;
    renderEditor();
  }
}

function generate() {
  draft.from = 'ai';
  draft.source = 'ai';
  runAI({ action: 'generate', days: draft.dayCount, notes: draft.notes.trim() });
}

function estimate() {
  const days = draft.manual.map(d => ({
    label: d.label,
    meals: SLOTS.filter(s => d.slots[s].trim()).map(s => ({ slot: s, text: d.slots[s].trim() })),
  }));
  if (!days.some(d => d.meals.length)) {
    toast('Write at least one meal first.');
    return;
  }
  draft.from = 'manual';
  // A plan typed or edited by hand counts as the user's own.
  draft.source = 'manual';
  runAI({ action: 'estimate', days });
}

async function savePlan() {
  if (!draft?.days || busy) return;
  const btn = $('plan-editor-save');
  btn.disabled = true;
  try {
    const goals = ctx.getGoals();
    const saved = await FoodAPI.savePlan({
      id: draft.id,
      title: draft.title.trim() || 'Meal plan',
      source: draft.source,
      days: draft.days,
      targets: goals,
      notes: draft.notes.trim(),
    });
    await FoodAPI.activatePlan(saved.id);
    log.info('plan saved', saved.id.slice(0, 8));
    closePlanEditor();
    shownDay = null;
    toast('Plan saved');
    await renderPlan();
  } catch (err) {
    log.error(err);
    toast(`Could not save the plan: ${err.message}`, 4000);
  } finally {
    btn.disabled = false;
  }
}

export function initPlanner(context) {
  ctx = context;
  $('plan-new-ai').addEventListener('click', () => openPlanEditor('ai'));
  $('plan-new-manual').addEventListener('click', () => openPlanEditor('manual'));
  $('plan-new-cancel').addEventListener('click', () => { $('plan-source-sheet').hidden = true; });
  $('plan-source-sheet').addEventListener('click', e => {
    if (e.target === $('plan-source-sheet')) $('plan-source-sheet').hidden = true;
  });
  $('plan-editor-cancel').addEventListener('click', closePlanEditor);
  $('plan-editor-save').addEventListener('click', savePlan);
}
