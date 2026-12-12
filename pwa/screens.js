/*
 * Today and Progress screens, plus the widgets they share with the rest of
 * the app (calorie gauge, macro bars, week strip, streak flame).
 * Renderers take data and return or fill nodes; app.js owns loading.
 */
import { costTag } from './aicost.js';
import { el, fmt, localDayKey, addDays, dateFromKey } from './ui.js';
import { BADGES, dayTotals } from './game.js';
import { foodShares } from './nutrition.js';
import { countUp, reducedMotion } from './celebrate.js';
import { burnArcPct } from './budgets.js';
import { mealTotals } from './plans.js';

const SVG = 'http://www.w3.org/2000/svg';

function svg(tag, attrs = {}, children = []) {
  const n = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  n.append(...children);
  return n;
}

export function icon(id, cls = 'icon') {
  return svg('svg', { class: cls, 'aria-hidden': 'true' }, [svg('use', { href: `#${id}` })]);
}

// Animate a value in on the next frame so CSS transitions run from the start state.
function later(fn) {
  if (reducedMotion()) fn();
  else requestAnimationFrame(() => requestAnimationFrame(fn));
}

/* ---------- widgets ---------- */

// 240° arc, calories eaten against the goal; the number counts what's left.
// With burn > 0 a thinner arc inside it shows today's workout burn against
// burnGoal (the base goal, also on a cheat day when `goal` is the ceiling).
export function gauge(eaten, goal, burn = 0, burnGoal = goal) {
  const pct = goal ? Math.min(100, (eaten / goal) * 100) : 0;
  const over = goal && eaten > goal * 1.1;
  const arc = 'M30.7 140 A80 80 0 1 1 169.3 140';
  const fill = svg('path', { d: arc, class: `gauge-fill${over ? ' over' : ''}`, pathLength: '100', 'stroke-dasharray': '0 100' });
  const burnPct = burnArcPct(burn, burnGoal);
  // Same 240° span, radius 64, so it sits just inside the track.
  const innerArc = 'M44.57 132 A64 64 0 1 1 155.43 132';
  const burnFill = burnPct > 0
    ? svg('path', { d: innerArc, class: 'gauge-burn', pathLength: '100', 'stroke-dasharray': '0 100' })
    : null;
  const art = svg('svg', { viewBox: '0 0 200 160', class: 'gauge-art', 'aria-hidden': 'true' }, [
    svg('defs', {}, [svg('linearGradient', { id: 'gauge-grad', x1: '0', x2: '1', y1: '0', y2: '0' }, [
      svg('stop', { offset: '0', 'stop-color': 'var(--basil-bright)' }),
      svg('stop', { offset: '1', 'stop-color': 'var(--basil)' }),
    ])]),
    svg('path', { d: arc, class: 'gauge-track', pathLength: '100' }),
    fill,
    ...(burnFill ? [burnFill] : []),
  ]);
  later(() => {
    fill.setAttribute('stroke-dasharray', `${pct} 100`);
    burnFill?.setAttribute('stroke-dasharray', `${burnPct} 100`);
  });

  const left = Math.round(goal - eaten);
  const num = el('span', 'gauge-num', '0');
  countUp(num, 0, Math.abs(left));
  const center = el('div', 'gauge-center', [
    icon('i-flame', 'icon gauge-flame'),
    num,
    el('span', 'gauge-label', left >= 0 ? 'kcal left' : 'kcal over'),
  ]);
  const wrap = el('div', 'gauge', [art, center]);
  wrap.setAttribute('role', 'img');
  wrap.setAttribute('aria-label', `${fmt(eaten)} of ${fmt(goal)} kcal eaten, ${fmt(Math.abs(left))} ${left >= 0 ? 'left' : 'over'}${burn > 0 ? `, ${fmt(burn)} burned` : ''}`);
  return wrap;
}

const MACROS = [['protein_g', 'Protein', 'protein'], ['carbs_g', 'Carbs', 'carbs'], ['fat_g', 'Fat', 'fat']];

export function macroBars(totals, goals) {
  return el('div', 'macro-bars', MACROS.map(([k, name, cls]) => {
    const goal = goals?.[k];
    const val = totals[k] || 0;
    const fill = el('div', 'mbar-fill');
    const track = el('div', `mbar ${cls}`, [fill]);
    if (goal) {
      track.setAttribute('role', 'progressbar');
      track.setAttribute('aria-label', `${name} against daily goal`);
      track.setAttribute('aria-valuemin', '0');
      track.setAttribute('aria-valuemax', String(goal));
      track.setAttribute('aria-valuenow', String(Math.round(val)));
      if (val * 10 > goal * 11 && k !== 'protein_g') track.classList.add('over');
      later(() => { fill.style.width = `${Math.min(100, (val / goal) * 100)}%`; });
    }
    return el('div', 'mbar-item', [
      el('span', 'mbar-name', name),
      track,
      el('span', 'mbar-val', [el('strong', null, fmt(val)), goal ? el('span', 'muted', `/${fmt(goal)}g`) : el('span', 'muted', 'g')]),
    ]);
  }));
}

const STATE_LABEL = {
  hit: 'goals hit', frozen: 'streak freeze used', miss: 'goals missed', unresolved: 'a meal needs fixing',
  paused: 'no calorie goal', before: 'before goals', today: 'today', cheat: 'cheat day',
};

// The last 7 days ending today, each showing its streak state.
export function weekStrip(r) {
  const today = r.today.key;
  const cells = [];
  for (let i = 6; i >= 0; i--) {
    const key = addDays(today, -i);
    const state = r.days.get(key) || (r.firstKey && key >= r.firstKey ? 'miss' : 'none');
    const d = dateFromKey(key);
    let mark;
    if (state === 'hit') mark = icon('i-flame', 'icon wk-icon');
    else if (state === 'frozen') mark = icon('i-ice', 'icon wk-icon');
    else if (state === 'cheat') mark = icon('b-treat', 'icon wk-icon');
    else if (state === 'today' && r.today.status === 'cheat') mark = icon('b-treat', 'icon wk-icon');
    else if (state === 'today' && r.today.status === 'on_track') mark = icon('i-flame', 'icon wk-icon');
    else mark = el('span', 'wk-dot');
    const cell = el('li', `wk wk-${state}${state === 'today' ? ` wk-${r.today.status}` : ''}`, [
      el('span', 'wk-day', d.toLocaleDateString(undefined, { weekday: 'narrow' })),
      el('span', 'wk-mark', [mark]),
      el('span', 'wk-num', String(d.getDate())),
    ]);
    cell.setAttribute('aria-label', `${d.toLocaleDateString(undefined, { weekday: 'long' })}: ${STATE_LABEL[state] || 'nothing logged'}`);
    cells.push(cell);
  }
  return el('ol', 'week-strip', cells);
}

const STATUS = {
  on_track: ['On track', 'i-check'],
  over: ['Over goal', 'i-flame'],
  under: ['Under goal', 'i-target'],
  needs_fix: ['Fix a meal', 'i-pencil'],
  cheat: ['Cheat day', 'b-treat'],
};

export function statusChip(status, cheatPlanned = false) {
  if (cheatPlanned && (status === 'on_track' || status === 'under')) status = 'cheat';
  const [label, ic] = STATUS[status] || ['', 'i-target'];
  const chip = el('span', `status-chip st-${status}`, [icon(ic), el('span', null, label)]);
  chip.dataset.status = status;
  return chip;
}

function freezeChips(n) {
  return el('span', 'freezes', [0, 1].map(i => {
    const c = el('span', `freeze${i < n ? ' have' : ''}`, [icon('i-ice')]);
    c.title = i < n ? 'Streak freeze ready' : 'Earn a freeze every 7 days';
    return c;
  }));
}

/* ---------- Today ---------- */

function greeting(now = new Date()) {
  const h = now.getHours();
  return h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
}

/* ---------- glance tiles ----------
 * Small tappable summaries that keep Today short. Each opens its full
 * detail: a sheet (training, cheat days) or a tab (streak -> Progress). */

function glanceTile(cls, { art, value, label, aria, onClick }) {
  const b = el('button', `glance ${cls}`, [
    el('span', 'glance-art', [art]),
    el('span', 'glance-go', [icon('i-arrow')]),
    el('strong', 'glance-value', value),
    el('span', 'glance-label', label),
  ]);
  b.type = 'button';
  b.setAttribute('aria-label', aria);
  b.addEventListener('click', onClick);
  return b;
}

export function streakTile(r, onClick) {
  return glanceTile(`glance-streak${r.streak ? '' : ' cold'}`, {
    art: icon('i-flame'),
    value: String(r.streak),
    label: 'day streak',
    aria: `${r.streak}-day streak. Open progress`,
    onClick,
  });
}

export function trainingTile(workouts, todayKey, onClick) {
  const today = workouts.find(w => localDayKey(Date.parse(w.start_time)) === todayKey);
  return glanceTile('glance-training', {
    art: icon('i-dumbbell'),
    value: today ? (today.duration_min ? `${today.duration_min} min` : 'Done') : String(workouts.length),
    label: today ? today.title : workouts.length === 1 ? 'workout this week' : 'workouts this week',
    aria: `Training: ${today ? `${today.title} today` : `${workouts.length} workouts this week`}. Show workouts`,
    onClick,
  });
}

export function cheatTile(r, onClick, wide = false) {
  const planned = (r.cheatPlan || []).find(p => p.day === r.today.key && p.valid);
  return glanceTile(`glance-cheat${wide ? ' wide' : ''}`, {
    art: icon('b-treat'),
    value: planned ? 'Today' : `${r.tokens}/${MAX_TOKENS}`,
    label: planned ? 'cheat day' : 'cheat days',
    aria: `Cheat days: ${r.tokens} of ${MAX_TOKENS} held. Show details`,
    onClick,
  });
}

// Hevy workouts from the last week (only for the account Hevy is wired to).
// sessionPlan: Map<workoutId, boolean> (true = a usual session, false = extra).
export function trainingCard(workouts, todayKey, sessionPlan = null) {
  const head = el('div', 'gauge-head', [
    el('h3', 'card-title', 'Training'),
    el('span', 'muted', workouts.length ? `${workouts.length} this week` : 'via Hevy'),
  ]);
  if (!workouts.length) {
    return el('section', 'card training-card', [head, el('p', 'muted', 'No workouts logged in Hevy this week.')]);
  }
  const list = el('ul', 'workouts');
  for (const w of workouts) {
    const t = Date.parse(w.start_time);
    const isToday = localDayKey(t) === todayKey;
    const when = isToday ? 'Today' : new Date(t).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
    const stats = [
      w.duration_min ? `${w.duration_min} min` : null,
      w.burn_kcal ? `~${fmt(w.burn_kcal)} kcal` : null,
      `${w.sets} sets`,
      w.volume_kg ? `${fmt(w.volume_kg)} kg` : null,
    ].filter(Boolean).join(' · ');
    const row = el('li', `workout${isToday ? ' today' : ''}`, [
      el('div', 'workout-head', [
        el('span', 'workout-title', w.title),
        sessionPlan?.has(w.id)
          ? el('span', `session-tag ${sessionPlan.get(w.id) ? 'usual' : 'extra'}`, sessionPlan.get(w.id) ? 'usual' : 'extra')
          : null,
        el('span', 'workout-when muted', when),
      ]),
      el('p', 'workout-stats muted', stats),
    ]);
    if (isToday && w.exercises.length) {
      row.appendChild(el('ul', 'workout-ex', w.exercises.map(ex => el('li', null, [
        el('span', null, ex.title),
        el('span', 'muted', [`${ex.sets} ${ex.sets === 1 ? 'set' : 'sets'}`, ex.best].filter(Boolean).join(' · ')),
      ]))));
    }
    list.appendChild(row);
  }
  return el('section', 'card training-card', [head, list]);
}

// Hold-to-act on a tappable node: a press of LONG_PRESS_MS (without moving
// more than LONG_PRESS_MOVE px) calls onLong and swallows the click that
// follows; a plain tap (or Enter/Space on the button) calls onTap.
const LONG_PRESS_MS = 500;
const LONG_PRESS_MOVE = 10;
function pressable(node, { onTap, onLong }) {
  let timer = null;
  let start = null;
  let longFired = false;
  const cancel = () => { clearTimeout(timer); timer = null; };
  node.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    longFired = false;
    start = [e.clientX, e.clientY];
    cancel();
    timer = setTimeout(() => { timer = null; longFired = true; onLong(); }, LONG_PRESS_MS);
  });
  node.addEventListener('pointermove', e => {
    if (timer && Math.hypot(e.clientX - start[0], e.clientY - start[1]) > LONG_PRESS_MOVE) cancel();
  });
  for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) node.addEventListener(ev, cancel);
  node.addEventListener('contextmenu', e => e.preventDefault());
  node.addEventListener('click', e => {
    if (longFired) { longFired = false; e.preventDefault(); return; }
    node.disabled = true; // one tap, one copy
    Promise.resolve(onTap()).finally(() => { node.disabled = false; });
  });
}

// "8:40 AM" (in the user's locale) for minutes after local midnight.
function clockLabel(minutes) {
  const d = new Date();
  d.setHours(Math.floor(minutes / 60), minutes % 60, 0, 0);
  return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

// What a ghost or pinned meal is called and how much it is.
function ghostInfo(ghost) {
  if (ghost.kind === 'usual') {
    const foods = (ghost.entry.analysis?.foods || []).map(f => f?.name).filter(Boolean);
    return { name: foods.join(', ') || ghost.entry.tags?.join(', ') || 'Your usual', kcal: Number(ghost.entry.analysis?.calories) || 0 };
  }
  return { name: ghost.meal.name, kcal: mealTotals(ghost.meal).calories };
}

// A dimmed card for the meal they usually have now: tap logs it, hold edits first.
function ghostCard(row, ghost, { onGhostLog, onGhostEdit }) {
  const { name, kcal } = ghostInfo(ghost);
  const b = el('button', 'ghost-card ghost', [
    el('span', 'ghost-main', [el('span', 'ghost-name', name), el('span', 'ghost-kcal', `${fmt(kcal)} kcal`)]),
    el('span', 'ghost-when muted', `Usually around ${clockLabel(ghost.at)}`),
  ]);
  b.type = 'button';
  b.setAttribute('aria-label', `Log ${name} as ${row.label.toLowerCase()} now, ${fmt(kcal)} kcal. Press and hold to edit first`);
  pressable(b, { onTap: () => onGhostLog(row.slot, ghost), onLong: () => onGhostEdit(row.slot, ghost) });
  return b;
}

// An AI idea pinned on the slot: log it, or snap the real meal instead.
function pinnedCard(row, meal, { onGhostLog, onSnap = () => {} }) {
  const { name, kcal } = ghostInfo({ kind: 'idea', meal });
  const log = el('button', 'secondary-btn', 'Log it');
  log.type = 'button';
  log.addEventListener('click', () => {
    log.disabled = true;
    Promise.resolve(onGhostLog(row.slot, { kind: 'idea', meal })).finally(() => { log.disabled = false; });
  });
  const snap = el('button', 'secondary-btn', 'Snap instead');
  snap.type = 'button';
  snap.addEventListener('click', onSnap);
  return el('div', 'pinned-card', [
    el('span', 'ghost-main', [el('span', 'ghost-name', name), el('span', 'ghost-kcal', `${fmt(kcal)} kcal`)]),
    el('div', 'pinned-actions', [log, snap]),
  ]);
}

/* ---------- "What should I eat?" sheet rows ---------- */

function suggestRow(lead, name, sub, nums, outcome, onPick) {
  const b = el('button', 'suggest-opt', [
    lead,
    el('span', 'suggest-opt-body', [
      el('span', 'suggest-opt-name', name),
      sub ? el('span', 'suggest-opt-sub muted', sub) : null,
      el('span', 'suggest-opt-nums', nums),
      outcome ? el('span', 'suggest-opt-outcome muted', outcome) : null,
    ]),
  ]);
  b.type = 'button';
  b.addEventListener('click', onPick);
  return b;
}

// A past meal that fits: thumbnail, foods, numbers and how the day would end.
export function suggestHistoryRow(entry, { thumbUrl, outcome, onPick }) {
  const a = entry.analysis;
  const foods = (a.foods || []).map(f => f?.name).filter(Boolean).join(', ');
  const lead = el('span', 'suggest-thumb');
  if (thumbUrl) {
    const img = el('img');
    img.src = thumbUrl;
    img.alt = '';
    lead.appendChild(img);
  } else {
    lead.classList.add('suggest-thumb-empty');
    lead.appendChild(icon('i-list'));
  }
  return suggestRow(lead, foods || 'Your meal', null,
    `${fmt(a.calories)} kcal · ${fmt(a.protein_g)} g protein`, outcome, onPick);
}

// An AI idea: name, its foods, numbers and how the day would end.
export function suggestIdeaRow(meal, { outcome, onPick }) {
  const t = mealTotals(meal);
  const lead = el('span', 'suggest-thumb suggest-thumb-empty', [icon('i-spark')]);
  return suggestRow(lead, meal.name, meal.items.map(i => i.name).join(', '),
    `${fmt(t.calories)} kcal · ${fmt(t.protein_g)} g protein`, outcome, onPick);
}

export function suggestSkeletons(n) {
  return Array.from({ length: n }, () => {
    const row = el('div', 'suggest-skeleton', [el('span', 'suggest-thumb'), el('span', 'suggest-skel-lines', [el('span'), el('span')])]);
    row.setAttribute('aria-hidden', 'true');
    return row;
  });
}

export function suggestError(onRetry) {
  const retry = el('button', 'secondary-btn', 'Try again');
  retry.type = 'button';
  retry.addEventListener('click', onRetry);
  return el('div', 'suggest-error', [el('p', 'muted', "Couldn't get new ideas"), retry]);
}

function slotMeta(row, goals) {
  if (row.state === 'skipped') return null;
  if (!goals?.calories) return row.eaten.calories ? `${fmt(row.eaten.calories)} kcal` : null;
  let text = `${fmt(row.eaten.calories)} / ${fmt(row.budget.calories)} kcal`;
  if (goals.protein_g) text += ` · ${fmt(row.eaten.protein_g)} / ${fmt(row.budget.protein_g)} g protein`;
  return text;
}

// One meal slot: header with eaten / budget, then its meals, a pinned idea,
// the ghost meal or "Nothing yet", then the Skipped chip and the suggest button.
function slotSection(row, ctx) {
  const { goals, thumbUrls, mealRow, pinned, onSkip, onSuggest } = ctx;
  const meta = slotMeta(row, goals);
  const nodes = [el('div', 'slot-head', [
    el('h4', 'slot-title', row.label),
    meta ? el('span', 'slot-meta muted', meta) : null,
  ])];

  const idea = pinned?.[row.slot];
  if (row.entries.length) {
    nodes.push(el('ol', 'meals slot-meals', row.entries.map(e => mealRow(e, thumbUrls.get(e.thumbPath)))));
  } else if (row.state === 'open' && idea) {
    nodes.push(pinnedCard(row, idea, ctx));
  } else if (row.ghost) {
    nodes.push(ghostCard(row, row.ghost, ctx));
  } else if (row.state === 'open') {
    nodes.push(el('p', 'slot-empty muted', 'Nothing yet'));
  }

  const actions = [];
  if (row.slot !== 'snack' && row.state !== 'logged') {
    const skipped = row.state === 'skipped';
    const chip = el('button', `skip-chip${skipped ? ' on' : ''}`, skipped ? 'Skipped · undo' : 'Skipped');
    chip.type = 'button';
    chip.setAttribute('aria-pressed', String(skipped));
    chip.setAttribute('aria-label', skipped ? `${row.label} skipped. Undo` : `Mark ${row.label.toLowerCase()} as skipped`);
    chip.addEventListener('click', () => onSkip(row.slot));
    actions.push(chip);
  }
  if (row.showSuggest) {
    const b = el('button', 'suggest-btn', [icon('i-spark'), el('span', null, 'What should I eat?'), costTag('suggest')]);
    b.type = 'button';
    b.addEventListener('click', () => onSuggest(row.slot));
    actions.push(b);
  }
  if (actions.length) nodes.push(el('div', 'slot-actions', actions));
  return el('section', `slot slot-${row.slot} is-${row.state}`, nodes);
}

// The four slot rows. app.js swaps this node alone after a skip so the gauge
// doesn't replay its animation.
export function slotsView(slots, { goals, thumbUrls, mealRow, pinned = {}, onSkip, onGhostLog, onGhostEdit, onSuggest = () => {}, onSnap = () => {} }) {
  const ctx = { goals, thumbUrls, mealRow, pinned, onSkip, onGhostLog, onGhostEdit, onSuggest, onSnap };
  return el('div', 'slots', slots.map(row => slotSection(row, ctx)));
}

export function renderToday(root, {
  r, slots, thumbUrls, mealRow, openGoals, logMeal, workouts, showCheat, onStreak, onTraining, onCheat,
  onSkip, onGhostLog, onGhostEdit, onSuggest = () => {}, onSnap = () => {}, onType = null, pinned = {},
}) {
  const now = new Date();
  const nodes = [
    el('header', 'today-head', [
      el('p', 'today-hello', greeting(now)),
      el('h2', 'today-date', now.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })),
    ]),
    weekStrip(r),
  ];

  const g = r.today.goals;
  const t = r.today.totals;
  const burn = Number(r.today.burn) || 0;
  if (!g?.calories) {
    const btn = el('button', 'primary-btn', 'Set goals');
    btn.type = 'button';
    btn.addEventListener('click', openGoals);
    nodes.push(el('section', 'card setup-card', [
      icon('i-flame', 'icon big-flame'),
      el('h3', 'card-title', 'Set a calorie goal to start your streak'),
      el('p', 'muted', 'Each day you eat within your goals adds a flame. Miss a day and the streak resets, unless you have a freeze.'),
      btn,
    ]));
  } else {
    const kcalGoal = r.today.cheat ? r.today.cheat.ceiling : g.calories;
    const sub = `${fmt(t.calories)} eaten of ${fmt(kcalGoal)} kcal${burn > 0 ? ` · ${fmt(burn)} burned${r.today.adjust == null ? ' → bank' : ''}` : ''}`;
    nodes.push(el('section', `card gauge-card${r.today.cheat ? ' cheat' : ''}`, [
      el('div', 'gauge-head', [el('h3', 'card-title', 'Calories'), statusChip(r.today.status, Boolean(r.today.cheat))]),
      gauge(t.calories, kcalGoal, burn, g.calories),
      el('p', 'gauge-sub muted', sub),
      r.today.cheat ? el('p', 'adjust-line cheat-line', `Cheat day: up to ${fmt(kcalGoal)} kcal`) : null,
      macroBars(t, g),
    ].filter(Boolean)));
  }
  const tiles = [
    g?.calories ? streakTile(r, onStreak) : null,
    workouts ? trainingTile(workouts, r.today.key, onTraining) : null,
    showCheat ? cheatTile(r, onCheat) : null,
  ].filter(Boolean);
  if (tiles.length) nodes.push(el('div', 'glance-row', tiles));

  const logged = slots.reduce((n, s) => n + s.entries.length, 0);
  nodes.push(el('div', 'section-head', [
    el('h3', 'section-title', "Today's meals"),
    logged ? el('span', 'muted', `${logged} logged · ${fmt(t.calories)} kcal`) : null,
  ]));
  // "Log by typing": looks like a chat box, opens the chat sheet.
  if (onType) {
    const chat = el('button', 'type-bar', [
      icon('i-spark'),
      el('span', 'type-bar-text', logged ? 'Ate something else? Type it here' : 'Tell me what you ate today…'),
      el('span', 'type-bar-go', [icon('i-arrow')]),
    ]);
    chat.type = 'button';
    chat.setAttribute('aria-label', 'Log meals by typing what you ate');
    chat.addEventListener('click', onType);
    nodes.push(chat);
  }
  // With goals set, the meal rows below carry the empty state.
  if (!logged && !g?.calories) {
    const b = el('button', 'secondary-btn', [icon('i-camera'), el('span', null, 'Log your first meal')]);
    b.type = 'button';
    b.addEventListener('click', logMeal);
    nodes.push(el('div', 'card empty-card', [
      el('p', 'muted', 'Snap a photo of your next meal. Calories and macros are estimated after you save it.'),
      b,
    ]));
  }
  nodes.push(slotsView(slots, { goals: g, thumbUrls, mealRow, pinned, onSkip, onGhostLog, onGhostEdit, onSuggest, onSnap }));
  root.replaceChildren(...nodes);
  stagger(root);
}

/* ---------- Progress ---------- */

export function badgeTile(b, earned) {
  const t = el('li', `badge${earned ? ' earned' : ''}`, [
    el('span', 'badge-art', [icon(b.icon)]),
    el('span', 'badge-name', b.name),
    el('span', 'badge-desc', b.desc),
  ]);
  t.setAttribute('aria-label', `${b.name}: ${b.desc}${earned ? ', earned' : ', locked'}`);
  return t;
}

const MAX_TOKENS = 3;
const HITS_PER_TOKEN = 10;
const dayName = (key, todayKey) => key === todayKey ? 'Today' : key === addDays(todayKey, 1) ? 'Tomorrow'
  : dateFromKey(key).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });

// Progress: cheat-day tokens, hit-day progress, this week's sessions and the bank.
export function cheatCard(r, { onUse, onCancel }) {
  const tiles = el('div', 'token-tiles', Array.from({ length: MAX_TOKENS }, (_, i) => {
    const held = i < r.tokens;
    const tile = el('span', `token-tile${held ? ' held' : ''}`, [icon('b-treat')]);
    tile.setAttribute('aria-label', held ? 'Cheat day held' : 'Empty slot');
    return tile;
  }));
  const full = r.tokens >= MAX_TOKENS;
  const rows = [
    el('div', 'gauge-head', [
      el('h3', 'card-title', 'Cheat days'),
      el('span', 'muted', `${r.tokens} of ${MAX_TOKENS} held`),
    ]),
    tiles,
    el('p', 'muted cheat-line-sub', full ? 'Collection full. Use one to keep earning.'
      : `${r.hitsTowardToken}/${HITS_PER_TOKEN} hit days to the next`),
  ];
  if (r.week?.usual > 0) {
    rows.push(el('p', 'muted cheat-line-sub', `This week: ${r.week.sessions}/${r.week.usual} sessions \u00b7 ${r.week.hits}/5 hit days`));
  }
  rows.push(el('p', 'muted cheat-line-sub', `Bank: ${fmt(r.bank)} kcal`));
  for (const p of r.cheatPlan || []) {
    const cancel = el('button', 'secondary-btn cheat-cancel', 'Cancel');
    cancel.type = 'button';
    cancel.addEventListener('click', () => onCancel(p.day));
    rows.push(el('div', `cheat-planned${p.valid ? '' : ' invalid'}`, [
      icon('b-treat'),
      el('span', null, [
        el('strong', null, `${dayName(p.day, r.today.key)}: cheat day`),
        el('small', 'muted', p.valid ? `up to ${fmt(p.ceiling)} kcal` : 'not enough tokens or bank, it will not count'),
      ]),
      cancel,
    ]));
  }
  const use = el('button', 'primary-btn', 'Use a cheat day');
  use.type = 'button';
  use.addEventListener('click', onUse);
  rows.push(use);
  return el('section', 'card cheat-card', rows);
}

// Today / Tomorrow choices for the "Use a cheat day" sheet.
export function cheatOptions(r, { onPick }) {
  const planned = new Set((r.cheatPlan || []).map(p => p.day));
  return [['today', r.today.key], ['tomorrow', addDays(r.today.key, 1)]].map(([which, key]) => {
    const reason = planned.has(key) ? 'Already set' : r.canCheat?.[which];
    const ceil = reason ? null : r.cheatOffer?.[which];
    const label = which === 'today' ? 'Today' : 'Tomorrow';
    const b = el('button', 'sheet-option', [
      icon('b-treat'),
      el('span', null, [label, el('small', 'muted', reason || (ceil ? `Eat up to about ${fmt(ceil)} kcal` : 'Spend a cheat token'))]),
    ]);
    b.type = 'button';
    b.disabled = Boolean(reason);
    b.addEventListener('click', () => onPick(key));
    return b;
  });
}

export function renderProgress(root, { r, seen, entries, showCheat, onCheat }) {
  const earned = new Set([...r.badges, ...(seen?.badges || [])]);

  const lvFill = el('div', 'xp-fill');
  later(() => { lvFill.style.width = `${(r.levelInto / r.levelNeeded) * 100}%`; });
  const hero = el('section', 'card progress-hero', [
    el('div', 'hero-flame', [icon('i-flame', 'icon hero-flame-icon')]),
    el('div', 'hero-num', [el('span', 'hero-count', '0'), el('span', 'hero-label', 'day streak')]),
    el('div', 'hero-stats', [
      el('span', null, [el('strong', null, String(r.best)), el('span', 'muted', ' best')]),
      el('span', null, [freezeChips(r.freezes), el('span', 'muted', ` ${r.freezes} of 2 freezes`)]),
    ]),
    weekStrip(r),
    el('div', 'hero-level', [
      el('span', 'level-badge', [icon('i-star'), el('span', null, String(r.level))]),
      el('div', 'level-body', [
        el('div', 'level-line', [
          el('strong', null, `Level ${r.level}`),
          el('span', 'muted', `${fmt(r.levelInto)} / ${fmt(r.levelNeeded)} XP`),
        ]),
        el('div', 'xp-bar', [lvFill]),
      ]),
    ]),
  ]);
  countUp(hero.querySelector('.hero-count'), 0, r.streak);

  // Last 7 finished days.
  const today = r.today.key;
  let hits = 0, kcal = 0, logged = 0;
  const byDay = new Map();
  for (const e of entries) {
    const k = localDayKey(e.timestamp);
    if (!byDay.has(k)) byDay.set(k, []);
    byDay.get(k).push(e);
  }
  for (let i = 1; i <= 7; i++) {
    const k = addDays(today, -i);
    if (r.days.get(k) === 'hit') hits++;
    const list = byDay.get(k);
    if (list) { kcal += dayTotals(list).calories; logged++; }
  }
  const week = el('section', 'card week-card', [
    el('p', 'card-title', 'Last 7 days'),
    el('div', 'week-stats', [
      el('div', 'stat', [el('span', 'stat-num', `${hits}/7`), el('span', 'muted', 'goal days')]),
      el('div', 'stat', [el('span', 'stat-num', logged ? fmt(kcal / logged) : '–'), el('span', 'muted', 'avg kcal')]),
      el('div', 'stat', [el('span', 'stat-num', fmt(r.mealsLogged)), el('span', 'muted', 'meals logged')]),
    ]),
  ]);

  // Earned first; the rest stay folded until asked for.
  const SHOWN = 6;
  const ordered = [...BADGES].sort((x, y) => Number(earned.has(y.id)) - Number(earned.has(x.id)));
  const grid = el('ul', 'badge-grid', ordered.map((b, i) => {
    const tile = badgeTile(b, earned.has(b.id));
    if (i >= SHOWN) tile.classList.add('folded');
    return tile;
  }));
  const more = ordered.length > SHOWN ? el('button', 'secondary-btn more-btn', `Show all ${ordered.length} badges`) : null;
  more?.addEventListener('click', () => {
    const open = grid.classList.toggle('all');
    more.textContent = open ? 'Show fewer' : `Show all ${ordered.length} badges`;
  });
  if (more) more.type = 'button';
  const badges = el('section', 'badges-section', [
    el('div', 'section-head', [el('h3', 'section-title', 'Badges'), el('span', 'muted', `${earned.size} of ${BADGES.length}`)]),
    grid,
    more,
  ]);

  const how = el('details', 'card how-card', [
    el('summary', null, 'How streaks work'),
    el('ul', 'how-list', [
      el('li', null, 'A day counts when calories land within 10% of your goal, protein reaches 90% of its goal, and carbs and fat stay under 110%. Goals you leave empty are ignored.'),
      el('li', null, 'Days are judged once they end, so a new flame shows up the next morning.'),
      el('li', null, 'Every 7 days in a row earns a streak freeze (you can hold 2). A missed day uses one instead of resetting your streak.'),
      el('li', null, 'If a photo estimate fails, fix it within 3 days or the day is judged on the meals that were measured.'),
      el('li', null, 'XP: 10 per meal (up to 4 a day), 50 per goal day, plus 5 per streak day (up to 50).'),
    ]),
  ]);

  root.replaceChildren(...[
    el('header', 'today-head', [el('p', 'today-hello', 'Your progress'), el('h2', 'today-date', 'Keep the flame going')]),
    hero, week, showCheat ? cheatTile(r, onCheat, true) : null, badges, how,
  ].filter(Boolean));
  stagger(root);
}

/* ---------- meal breakdown flower ---------- */

const PETAL_COLORS = ['var(--flame)', 'var(--protein)', 'var(--basil-bright)', 'var(--carbs)', 'var(--fat)', 'var(--ice)'];

// Petals around the meal photo, one per food, sized and labelled by its
// share of the meal's calories (reference: "Vegetable Salad" flower).
export function flower(foods, thumbUrl) {
  const shares = foodShares(foods);
  if (shares.length < 2) return null;
  const n = shares.length;
  const art = svg('svg', { viewBox: '-150 -150 300 300', class: 'flower-art', 'aria-hidden': 'true' });
  const defs = svg('defs');
  art.appendChild(defs);
  shares.forEach((s, i) => {
    const id = `petal-grad-${i}`;
    defs.appendChild(svg('radialGradient', { id, cx: '0', cy: '0', r: '1', gradientUnits: 'userSpaceOnUse', gradientTransform: 'scale(140)' }, [
      svg('stop', { offset: '.25', 'stop-color': PETAL_COLORS[i % PETAL_COLORS.length], 'stop-opacity': '.55' }),
      svg('stop', { offset: '1', 'stop-color': PETAL_COLORS[i % PETAL_COLORS.length], 'stop-opacity': '.08' }),
    ]));
    const angle = (360 / n) * i - 90;
    const reach = 92 + Math.min(40, s.pct * 0.6);
    const w = Math.min(64, 300 / n);
    const petal = svg('path', {
      d: `M0 0 C ${w} -18, ${w} -${reach}, 0 -${reach} C -${w} -${reach}, -${w} -18, 0 0 Z`,
      fill: `url(#${id})`,
      class: 'petal',
      transform: `rotate(${angle + 90})`,
      style: `--i:${i}`,
    });
    art.appendChild(petal);
  });
  const labels = shares.map((s, i) => {
    const a = ((360 / n) * i - 90) * Math.PI / 180;
    const rr = 98;
    const lab = el('span', 'petal-label', [el('strong', null, `${s.pct}%`), el('span', null, s.name)]);
    lab.style.left = `${50 + (Math.cos(a) * rr) / 3}%`;
    lab.style.top = `${50 + (Math.sin(a) * rr) / 3}%`;
    lab.style.setProperty('--i', i);
    return lab;
  });
  const center = el('div', 'flower-center');
  setFlowerPhoto(center, thumbUrl);
  const wrap = el('figure', 'flower', [art, center, ...labels]);
  wrap.setAttribute('aria-label', `Calories by food: ${shares.map(s => `${s.name} ${s.pct}%`).join(', ')}`);
  return wrap;
}

// The meal photo in the flower's middle; a flame when there is none or it fails to load.
export function setFlowerPhoto(center, url) {
  const fallback = () => center.replaceChildren(icon('i-flame'));
  if (!url) return fallback();
  const img = el('img');
  img.alt = '';
  img.decoding = 'async';
  img.onerror = fallback;
  img.src = url;
  center.replaceChildren(img);
}

/* ---------- motion helpers ---------- */

// Cards rise in one after another (first 8 only).
export function stagger(root) {
  if (reducedMotion()) return;
  [...root.children].slice(0, 8).forEach((c, i) => {
    c.classList.add('rise');
    c.style.setProperty('--d', `${i * 30}ms`);
  });
}
