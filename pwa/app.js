/* Food Logger — main app logic (Supabase-backed) */
import { FoodAPI } from './db.js';
import { isConfigured } from './config.js';
import { createLogger } from './logger.js';
import { scaleFood, sumFoods } from './nutrition.js';
import { isValidBarcode, decodeBarcodeFromFile } from './barcode.js';
import { $, el, fmt, toast, bar, localDayKey, addDays } from './ui.js';
import { initCalc, openCalc } from './calc.js';
import { initDiary, renderDiary, resetDiary } from './diary.js';
import { initPlanner, renderPlan, closePlanEditor, openPlanEditor, renderEditor as refreshPlanEditor, loadPlans, getActivePlanDay, resetPlans } from './planner.js';
import { pickShares, todaySlots, planMealFor, toggleSkipped } from './budgets.js';
import { learnHabits, ghostFor, historyOptions, mealKey } from './habits.js';
import { mountScene, unmountScene } from './scene3d.js';
import { initOnboarding, openOnboarding, needsOnboarding, closeOnboardingSilently } from './onboarding.js';
import { USUAL_BY_ACTIVITY } from './activity.js';
import { replay, migrateGoalHistory, upsertGoalHistory, celebrationsDue, mergeSeen, BADGES } from './game.js';
import { renderToday, slotsView, suggestHistoryRow, suggestIdeaRow, suggestSkeletons, suggestError, renderProgress, flower, icon, setFlowerPhoto, trainingCard, trainingTile, cheatCard, cheatOptions } from './screens.js';
import { queueOverlay, xpFloat } from './celebrate.js';
import { costTag } from './aicost.js';
import { openUsers, resetUsers } from './users.js';
import { mealTimes, previewText, DAYLOG_MAX_TURNS, DAYLOG_SLOTS } from './daylog.js';
import { healthExport, parseExported, rememberExported } from './healthexport.js';

const log = createLogger('app');

const els = {
  setupView: $('setup-view'),
  authView: $('auth-view'),
  authForm: $('auth-form'),
  authEmail: $('auth-email'),
  authSend: $('auth-send'),
  otpForm: $('otp-form'),
  otpCode: $('otp-code'),
  authStatus: $('auth-status'),
  signoutBtn: $('signout-btn'),
  addBtn: $('add-btn'),
  cameraInput: $('camera-input'),
  galleryInput: $('gallery-input'),
  sourceSheet: $('source-sheet'),
  editor: $('editor'),
  editorTitle: $('editor-title'),
  editorPreview: $('editor-preview'),
  editorSave: $('editor-save'),
  editorCancel: $('editor-cancel'),
  editorDelete: $('editor-delete'),
  mealType: $('meal-type'),
  tagInput: $('tag-input'),
  tagBox: $('tag-box'),
  selectedTags: $('selected-tags'),
  tagSuggestions: $('tag-suggestions'),
  noteInput: $('note-input'),
  timeInput: $('time-input'),
  aiSummary: $('ai-summary'),
  aiFoods: $('ai-foods'),
  analyzeBtn: $('analyze-btn'),
  barcodeChips: $('barcode-chips'),
  barcodeScan: $('barcode-scan'),
  barcodeType: $('barcode-type'),
  barcodeFile: $('barcode-file'),
  barcodeInput: $('barcode-input'),
  lightbox: $('lightbox'),
  lightboxImg: $('lightbox-img'),
  toast: $('toast'),
  exportBtn: $('export-btn'),
  goalsBtn: $('goals-btn'),
  goalsSheet: $('goals-sheet'),
  goalsForm: $('goals-form'),
  goalsSave: $('goals-save'),
};

const GOAL_KEYS = ['calories', 'protein_g', 'carbs_g', 'fat_g'];
let goals = {};
// Goal-calculator inputs (user_metadata.profile), or null.
let profile = null;
// All entries from the last refresh, newest first; the diary reads these.
let entriesCache = [];
// Visible tab when signed in, mirrored in location.hash.
const TABS = ['today', 'diary', 'plan', 'progress'];
const tabFromHash = () => (TABS.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'today');
let currentTab = tabFromHash();
// Game: goal history (user_metadata.goal_history, migrated if missing),
// what was celebrated (game_seen), and the last replay of all entries.
let goalHistory = [];
let gameSeenServer = null;
let lastReplay = null;
// Activity (activity_days rows, synced from Hevy), the day activity-adjusted
// judging starts (user_metadata.activity_from) and spent cheat days
// (user_metadata.cheat_days: [{ day, at }]).
let activityRows = [];
let activityFrom = null;
let flatFrom = null;
let flatPromptSeen = false;
let activityUsual = null; // U snapshot for goals saved without usual_sessions
let cheatDays = [];
// Main meals marked skipped (user_metadata.skipped_meals: { [dayKey]: slot[] }).
let skippedMeals = {};
// learnHabits result, recomputed only when the entries list or the day changes.
let habitsCache = { entries: null, day: null, habits: null };
// Hevy workouts for the Training card. enabled stays null until the server
// answers; false (any account but the one Hevy is wired to) hides the card.
let hevy = { enabled: null, workouts: null, at: 0, loading: false };
const HEVY_TTL_MS = 5 * 60 * 1000;
let thumbUrlCache = new Map();

// Editor state: null when closed.
let draft = null;
let objectUrls = [];
let session = null;
// Entry ids with an /api/analyze request running in this tab.
const analyzing = new Set();
// Top tags for the open editor, fetched once per open.
let topTags = [];

/* ---------- utils ---------- */

function revokeUrls() {
  objectUrls.forEach(URL.revokeObjectURL);
  objectUrls = [];
}

function blobUrl(blob) {
  const url = URL.createObjectURL(blob);
  objectUrls.push(url);
  return url;
}

function guessMeal(date = new Date()) {
  const h = date.getHours();
  if (h < 11) return 'breakfast';
  if (h < 15) return 'lunch';
  if (h < 18) return 'snack';
  return 'dinner';
}

function toLocalInputValue(ms) {
  const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60000);
  return d.toISOString().slice(0, 16);
}

function timeLabel(ms) {
  return new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

const MEAL_LABEL = { breakfast: 'Breakfast', lunch: 'Lunch', dinner: 'Dinner', snack: 'Snack' };


// Where a food's numbers came from (analysis.foods[].source).
const SOURCE_LABELS = {
  fndds: 'USDA', sr_legacy: 'USDA', indb: 'Indian Nutrient Databank',
  ifct: 'IFCT 2017', off: 'Open Food Facts', ai: 'AI estimate',
};
// Attribution for the databases used in an estimate.
const SOURCE_CREDITS = {
  fndds: 'USDA FoodData Central', sr_legacy: 'USDA FoodData Central',
  indb: 'Indian Nutrient Databank', ifct: 'IFCT 2017 (ICMR-NIN)', off: 'Open Food Facts (ODbL)',
};

// Status copy for an entry whose estimate isn't done.
function pendingStatus(analysis, entryId) {
  if (analysis?.status === 'error') return { text: 'Estimate failed. Open to try again.', cls: 'error' };
  if (analysis?.status === 'analyzing' || analyzing.has(entryId)) return { text: 'Estimating calories…', cls: 'working' };
  return { text: 'Not estimated yet. Open to estimate.', cls: 'error' };
}

// "620 kcal  P 24  C 90  F 14" as styled spans.
function nutritionLine(a) {
  return el('div', 'meal-nutrition', [
    el('strong', null, `${fmt(a.calories)} kcal`),
    el('span', 'm', `P ${fmt(a.protein_g)}`),
    el('span', 'm', `C ${fmt(a.carbs_g)}`),
    el('span', 'm', `F ${fmt(a.fat_g)}`),
  ]);
}

/* ---------- image processing ---------- */

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not read image')); };
    img.src = url;
  });
}

function scaleToBlob(img, maxSide, quality) {
  const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.round(img.naturalWidth * scale);
  const h = Math.round(img.naturalHeight * scale);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  canvas.getContext('2d').drawImage(img, 0, 0, w, h);
  return new Promise((resolve, reject) => {
    canvas.toBlob(b => b ? resolve(b) : reject(new Error('Image encode failed')), 'image/jpeg', quality);
  });
}

async function processFile(file) {
  log.info(`processing image: ${file.name || 'capture'} ${Math.round(file.size / 1024)}KB`);
  const img = await loadImage(file);
  const [imageBlob, thumbBlob] = await Promise.all([
    scaleToBlob(img, 1280, 0.82), // full image — sent to Groq vision
    scaleToBlob(img, 200, 0.7),   // list thumbnail
  ]);
  log.debug(`resized ${img.naturalWidth}x${img.naturalHeight} → ${Math.round(imageBlob.size / 1024)}KB + ${Math.round(thumbBlob.size / 1024)}KB thumb`);
  return { imageBlob, thumbBlob };
}

/* ---------- view switching ---------- */

function showView(name) {
  log.debug('view:', name);
  const signedIn = name === 'app';
  els.setupView.hidden = name !== 'setup';
  els.authView.hidden = name !== 'auth';
  if (name === 'auth') mountScene(els.authView); else unmountScene(els.authView);
  $('tabs').hidden = !signedIn;
  $('header-game').hidden = !signedIn;
  if (signedIn) loadCredits();
  else { credits = null; renderCredits(); }
  document.body.classList.toggle('signed-in', signedIn);
  if (signedIn) {
    setTab(currentTab, false);
  } else {
    for (const t of TABS) $(`${t}-view`).hidden = true;
  }
}

function setTab(tab, animate = true) {
  const swap = () => {
    currentTab = tab;
    for (const t of TABS) $(`${t}-view`).hidden = t !== tab;
    for (const b of $('tabs').querySelectorAll('button[data-tab]')) {
      const on = b.dataset.tab === tab;
      b.classList.toggle('active', on);
      if (on) b.setAttribute('aria-current', 'page');
      else b.removeAttribute('aria-current');
    }
    if (location.hash.slice(1) !== tab) history.replaceState(null, '', `#${tab}`);
    window.scrollTo(0, 0);
    renderTab();
    syncGhostClock();
  };
  if (animate && document.startViewTransition && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    document.startViewTransition(swap);
  } else {
    swap();
  }
}

function renderTab() {
  if (currentTab === 'diary') renderDiary();
  if (currentTab === 'plan') renderPlan();
  if (currentTab === 'today') renderTodayTab();
  if (currentTab === 'progress') renderProgressTab();
}

$('tabs').addEventListener('click', e => {
  const b = e.target.closest('button[data-tab]');
  if (b && b.dataset.tab !== currentTab) setTab(b.dataset.tab);
});
window.addEventListener('hashchange', () => {
  const t = tabFromHash();
  if (t !== currentTab && session) setTab(t);
});

/* ---------- profile sheet ---------- */

function openProfile() {
  $('profile-email').textContent = session?.user?.email || '';
  const g = goals;
  $('profile-goals').replaceChildren(...(g.calories
    ? [['Calories', g.calories, 'kcal'], ['Protein', g.protein_g, 'g'], ['Carbs', g.carbs_g, 'g'], ['Fat', g.fat_g, 'g']]
      .filter(([, v]) => v)
      .map(([n, v, u]) => el('div', 'pg', [el('span', 'pg-val', `${fmt(v)}`), el('span', 'muted', `${n} ${u}`)]))
    : [el('p', 'muted', 'No goals yet. Set a calorie goal to start your streak.')]));
  renderThemeChoice();
  renderCredits();
  $('profile-sheet').hidden = false;
  loadCredits();
}

/* ---------- AI credits ---------- */

// { unlimited, balance, pending }, or null until loaded.
let credits = null;

async function loadCredits() {
  try {
    credits = await FoodAPI.creditStatus();
  } catch (err) {
    log.warn('could not load AI credits:', err.message);
  }
  renderCredits();
}

// Every AI call reports the new balance (db.js noteCredits).
window.addEventListener('ai-credits', e => {
  credits = { pending: false, ...credits, ...e.detail };
  renderCredits();
});

function renderCredits() {
  const pill = $('hdr-credits');
  const box = $('profile-credits');
  // Unlimited means the admin: no cost tags, and the user dashboard.
  document.body.classList.toggle('ai-unlimited', !!credits?.unlimited);
  $('users-btn').hidden = !credits?.unlimited;
  if (!credits || credits.unlimited) {
    pill.hidden = true;
    box.hidden = true;
    return;
  }
  const n = credits.balance;
  const empty = n <= 0;
  pill.hidden = false;
  pill.classList.toggle('empty', empty);
  pill.querySelector('.n').textContent = String(n);
  const label = `${n} AI credit${n === 1 ? '' : 's'} left`;
  pill.title = label;
  pill.setAttribute('aria-label', label);

  const action = credits.pending
    ? el('p', 'credits-note', 'Request sent. You’ll get more credits once it’s approved.')
    : empty ? el('button', 'secondary-btn', 'Request more credits') : null;
  if (action?.tagName === 'BUTTON') {
    action.type = 'button';
    action.addEventListener('click', () => requestMoreCredits(action));
  }
  box.replaceChildren(
    el('div', 'credits-head', [
      el('span', 'credits-count', `${n}`),
      el('span', '', [el('b', '', empty ? 'Out of AI credits' : label), el('small', 'muted',
        empty ? 'Photo estimates, reviews, plans and meal ideas need a credit.'
          : 'Each photo estimate, day review, plan or meal idea uses one.')]),
    ]),
    ...(action ? [action] : []),
  );
  box.hidden = false;
}

async function requestMoreCredits(btn) {
  btn.disabled = true;
  btn.textContent = 'Sending…';
  try {
    credits = await FoodAPI.requestCredits();
    toast('Request sent');
  } catch (err) {
    toast(`Could not send the request: ${err.message}`, 4000);
  }
  renderCredits();
}

$('hdr-credits').addEventListener('click', openProfile);
$('users-btn').addEventListener('click', () => { closeProfile(); openUsers(); });

function renderThemeChoice() {
  const current = window.foodlogTheme?.get() || 'system';
  $('theme-choice').querySelectorAll('button').forEach(b => {
    const on = b.dataset.theme === current;
    b.classList.toggle('active', on);
    b.setAttribute('aria-checked', String(on));
  });
}
$('theme-choice').addEventListener('click', e => {
  const b = e.target.closest('button[data-theme]');
  if (!b) return;
  window.foodlogTheme?.set(b.dataset.theme);
  renderThemeChoice();
});
const closeProfile = () => { $('profile-sheet').hidden = true; };
$('profile-btn').addEventListener('click', openProfile);
$('profile-close').addEventListener('click', closeProfile);
$('profile-sheet').addEventListener('click', e => { if (e.target === $('profile-sheet')) closeProfile(); });

/* ---------- auth ---------- */

/* Resend cooldown — Supabase enforces 60s between login emails; surface it
 * instead of letting users trip the rate limiter. Persists across reloads. */
const RESEND_COOLDOWN_S = 60;
let cooldownTimer = null;

function cooldownRemaining() {
  const last = Number(localStorage.getItem('foodlog:lastEmailSent') || 0);
  return Math.max(0, RESEND_COOLDOWN_S - Math.floor((Date.now() - last) / 1000));
}

function refreshCooldownUI() {
  clearInterval(cooldownTimer);
  const sentBefore = !!localStorage.getItem('foodlog:lastEmailSent');
  const tick = () => {
    const left = cooldownRemaining();
    if (left > 0) {
      els.authSend.disabled = true;
      els.authSend.textContent = `Resend in ${left}s`;
    } else {
      clearInterval(cooldownTimer);
      els.authSend.disabled = false;
      els.authSend.textContent = sentBefore ? 'Resend sign-in link' : 'Email me a sign-in link';
    }
  };
  tick();
  if (cooldownRemaining() > 0) cooldownTimer = setInterval(tick, 1000);
}

function restoreAuthFormState() {
  const lastEmail = localStorage.getItem('foodlog:lastEmail');
  const sentRecently = Date.now() - Number(localStorage.getItem('foodlog:lastEmailSent') || 0) < 3600000;
  if (lastEmail && sentRecently) {
    els.authEmail.value = lastEmail;
    els.otpForm.hidden = false; // code from the last email is still valid
  }
  refreshCooldownUI();
}

function friendlyAuthError(err) {
  let msg = err?.message;
  if (!msg || typeof msg !== 'string') {
    try { msg = JSON.stringify(err); } catch { msg = String(err); }
  }
  if (err?.status >= 500 || /sending.*email|unexpected_failure|server error \(5/i.test(msg)) {
    return 'Supabase could not send the email — its email service is misconfigured. '
      + 'Project owner: check Project Settings → Authentication → SMTP Settings '
      + '(sender address must be on a domain verified with your SMTP provider).';
  }
  if (/rate limit/i.test(msg)) {
    return 'Email rate limit reached — Supabase\'s built-in mailer allows only a few emails per hour. '
      + 'A code from an earlier email still works for 1 hour. '
      + 'For reliable delivery, set up custom SMTP (see README).';
  }
  if (/security purposes/i.test(msg)) {
    return 'Please wait a minute before requesting another email.';
  }
  return msg;
}

els.authForm.addEventListener('submit', async e => {
  e.preventDefault();
  const email = els.authEmail.value.trim();
  if (!email || cooldownRemaining() > 0) return;
  els.authSend.disabled = true;
  els.authStatus.hidden = true;
  try {
    await FoodAPI.sendLoginEmail(email);
    localStorage.setItem('foodlog:lastEmailSent', String(Date.now()));
    localStorage.setItem('foodlog:lastEmail', email);
    els.otpForm.hidden = false;
    els.otpCode.focus();
  } catch (err) {
    log.error('sendLoginEmail:', err);
    els.authStatus.textContent = friendlyAuthError(err);
    els.authStatus.hidden = false;
  } finally {
    refreshCooldownUI();
  }
});

els.otpForm.addEventListener('submit', async e => {
  e.preventDefault();
  const code = els.otpCode.value.trim();
  if (code.length < 6) return;
  try {
    await FoodAPI.verifyCode(els.authEmail.value.trim(), code);
    localStorage.removeItem('foodlog:lastEmailSent');
    // onAuthChange takes it from here.
  } catch (err) {
    log.error('verifyCode:', err);
    els.authStatus.textContent = /expired|invalid/i.test(err.message)
      ? 'That code is wrong or expired. Request a new sign-in email.'
      : err.message;
    els.authStatus.hidden = false;
  }
});

els.signoutBtn.addEventListener('click', async () => {
  try {
    await FoodAPI.signOut();
  } catch (err) {
    log.error(err);
    toast(`Could not sign out: ${err.message}`, 4000);
  }
});

// Drop everything belonging to the signed-out user.
function resetSignedOutUI() {
  closeOnboardingSilently();
  resetUsers();
  daylog.messages = [];
  daylog.preview = null;
  closeEditor();
  closePlanEditor();
  for (const sheet of [els.sourceSheet, els.goalsSheet, $('cheat-sheet'), $('flat-sheet'), $('detail-sheet'), $('suggest-sheet'), $('daylog-sheet'), els.lightbox, $('calc'), $('plan-source-sheet'), $('profile-sheet')]) sheet.hidden = true;
  suggestState = null;
  clearPinned();
  entriesCache = [];
  profile = null;
  currentTab = 'today';
  goalHistory = [];
  gameSeenServer = null;
  activityRows = [];
  activityFrom = null;
  flatFrom = null;
  flatPromptSeen = false;
  activityUsual = null;
  cheatDays = [];
  skippedMeals = {};
  habitsCache = { entries: null, day: null, habits: null };
  resetPlans();
  lastReplay = null;
  syncGhostClock(); // session is gone: stops the clock
  thumbUrlCache = new Map();
  $('today-body').innerHTML = '';
  $('progress-body').innerHTML = '';
  $('overlay-root').innerHTML = '';
  afterSignInDone = false;
  hevy = { enabled: null, workouts: null, at: 0, loading: false };
  resetDiary();
  $('diary-day').innerHTML = '';
  $('plan-body').innerHTML = '';
  els.lightboxImg.removeAttribute('src');
  revokeUrls();
  analyzing.clear();
}

/* ---------- loading and the game ---------- */

// Reload entries, replay the game, redraw the visible tab and header.
async function refresh() {
  revokeUrls();
  let entries;
  const activityLoad = FoodAPI.listActivity().catch(err => {
    log.warn('could not load activity, keeping previous rows:', err.message);
    return null;
  });
  // The active meal plan sets today's meal budgets.
  const plansLoad = loadPlans().catch(err => {
    log.warn('could not load meal plans, keeping previous list:', err.message);
  });
  try {
    entries = await FoodAPI.listEntries();
  } catch (err) {
    log.error(err);
    toast('Could not load meals. Check your connection and reopen the app.', 4000);
    return;
  }
  entriesCache = entries;
  const rows = await activityLoad;
  if (rows) activityRows = rows;
  await plansLoad;

  // Activity-adjusted judging starts the day the first activity shows up.
  // activityFrom is only set in memory once the server has it, so a failed
  // save can't make this session judge days the next one won't.
  let usualForReplay = activityUsual;
  if (activityRows.length) {
    try {
      if (!activityFrom) {
        // Re-read first: another device may already have set an earlier day.
        const meta = await FoodAPI.getUserMetadata();
        const stored = validDayKey(meta.activity_from);
        if (stored) {
          activityFrom = stored;
          activityUsual = validUsual(meta.activity_usual);
        } else {
          const key = localDayKey();
          const usual = USUAL_BY_ACTIVITY[(meta.profile || profile)?.activity] ?? 0;
          await FoodAPI.saveActivityFrom(key, usual);
          activityFrom = key;
          activityUsual = usual;
          log.info('activity_from set:', key);
        }
      }
      // Accounts from before the snapshot existed: freeze it once.
      if (activityFrom && activityUsual === null) {
        const usual = USUAL_BY_ACTIVITY[profile?.activity] ?? 0;
        usualForReplay = usual;
        await FoodAPI.saveActivityUsual(usual);
        activityUsual = usual;
      }
    } catch (err) {
      log.warn('could not save activity_from:', err.message);
    }
    if (usualForReplay === null) usualForReplay = activityUsual;
  }

  // Flat targets (workouts bank instead of adjusting the goal) start the day
  // workout data first shows up. Same rule as activityFrom: in memory only
  // once the server has it.
  if (activityRows.length && !flatFrom) {
    try {
      const meta = await FoodAPI.getUserMetadata();
      flatPromptSeen = Boolean(meta.flat_prompt_seen);
      const stored = validDayKey(meta.flat_from);
      if (stored) {
        flatFrom = stored;
      } else {
        const key = localDayKey();
        await FoodAPI.saveFlatFrom(key);
        flatFrom = key;
        log.info('flat_from set:', key);
      }
    } catch (err) {
      log.warn('could not save flat_from:', err.message);
    }
  }

  // Users who set goals before the game: count them from their first meal.
  if (!goalHistory.length) {
    const migrated = migrateGoalHistory({ goals }, entries, Date.now());
    if (migrated.length) {
      goalHistory = migrated;
      FoodAPI.saveGoalHistory(migrated).then(() => log.info('goal history migrated from', migrated[0].from))
        .catch(err => log.warn('could not save goal history:', err.message));
    }
  }

  const prevStatus = lastReplay?.today.status;
  lastReplay = replay(entries, goalHistory, Date.now(), {
    activityRows, activityFrom, fallbackUsual: usualForReplay ?? undefined, cheatDays, flatFrom,
  });
  log.debug('replay', { streak: lastReplay.streak, freezes: lastReplay.freezes, xp: lastReplay.xp, level: lastReplay.level, today: lastReplay.today.status });
  renderHeader(prevStatus);

  const today = lastReplay.today.key;
  const todays = entries.filter(e => localDayKey(e.timestamp) === today);
  thumbUrlCache = await FoodAPI.signUrls(todays.map(e => e.thumbPath).filter(Boolean)).catch(() => new Map());
  renderTab();
  checkCelebrations();
  loadWorkouts();
  maybeShowFlatPrompt();
}

/* ---------- flat-target prompt (once) ---------- */

function closeFlatSheet() { $('flat-sheet').hidden = true; }

function maybeShowFlatPrompt() {
  if (!flatFrom || flatPromptSeen) return;
  if (!profile?.activity || profile.activity === 'sedentary') return;
  flatPromptSeen = true; // once per session even if marking it seen fails
  $('flat-sheet').hidden = false;
}
async function dismissFlatPrompt() {
  closeFlatSheet();
  try { await FoodAPI.markFlatPromptSeen(); } catch (err) { log.warn('could not mark prompt seen:', err.message); }
}
$('flat-recalc').addEventListener('click', async () => { await dismissFlatPrompt(); openCalc(); });
$('flat-later').addEventListener('click', dismissFlatPrompt);
$('flat-sheet').addEventListener('click', e => { if (e.target === $('flat-sheet')) dismissFlatPrompt(); });

// Put the Training tile into the drawn Today screen without redrawing it
// (a full redraw would replay the gauge animation).
function placeTrainingCard() {
  const root = $('today-body');
  const tile = trainingTile(hevy.workouts, lastReplay.today.key, openTrainingDetail);
  const old = root.querySelector('.glance-training');
  if (old) { old.replaceWith(tile); return; }
  let row = root.querySelector('.glance-row');
  if (!row) {
    row = el('div', 'glance-row');
    root.querySelector('.section-head')?.before(row);
  }
  const cheat = row.querySelector('.glance-cheat');
  if (cheat) cheat.before(tile); else row.append(tile);
}

/* ---------- detail sheet (full card behind a glance tile) ---------- */

function openDetail(label, node) {
  $('detail-sheet').querySelector('.sheet').setAttribute('aria-label', label);
  $('detail-body').replaceChildren(node);
  $('detail-sheet').hidden = false;
}
function closeDetail() { $('detail-sheet').hidden = true; }
$('detail-close').addEventListener('click', closeDetail);
$('detail-sheet').addEventListener('click', e => { if (e.target === $('detail-sheet')) closeDetail(); });

function openTrainingDetail() {
  if (!lastReplay) return;
  openDetail('Training', trainingCard(hevy.workouts || [], lastReplay.today.key, lastReplay.sessionUsual));
}

function openCheatDetail() {
  if (!lastReplay) return;
  openDetail('Cheat days', cheatCard(lastReplay, {
    onUse: () => { closeDetail(); openCheatSheet(); },
    onCancel: day => { closeDetail(); cancelCheatDay(day); },
  }));
}

// Fetch recent Hevy workouts in the background, at most every 5 minutes.
async function loadWorkouts() {
  if (hevy.enabled === false || hevy.loading || Date.now() - hevy.at < HEVY_TTL_MS) return;
  hevy.loading = true;
  try {
    const out = await FoodAPI.hevyWorkouts(7);
    hevy.enabled = Boolean(out.enabled);
    hevy.workouts = out.enabled ? out.workouts || [] : null;
    hevy.at = Date.now();
    log.debug('hevy', hevy.enabled ? `${hevy.workouts.length} workouts` : 'not enabled');
    if (hevy.workouts && lastReplay) placeTrainingCard();
    if (hevy.enabled) await reloadActivityAfterSync();
  } catch (err) {
    log.warn('could not load Hevy workouts:', err.message);
  } finally {
    hevy.loading = false;
  }
}

const activitySignature = rows => rows.map(r => `${r.day}:${r.burn_kcal}`).join('|');

// The Hevy call syncs activity_days on the server; if that changed the rows,
// replay with them. The TTL on loadWorkouts keeps this from looping.
async function reloadActivityAfterSync() {
  try {
    const rows = await FoodAPI.listActivity();
    if (activitySignature(rows) === activitySignature(activityRows)) return;
    log.debug('activity changed after sync', rows.length);
    await refresh();
  } catch (err) {
    log.warn('could not reload activity after sync:', err.message);
  }
}

async function saveCheatDays(next) {
  const prev = cheatDays;
  cheatDays = next;
  try {
    await FoodAPI.saveCheatDays(next);
  } catch (err) {
    cheatDays = prev;
    throw err;
  }
  await refresh();
}

// Spend a cheat token on a day (one entry per day; entries are never pruned,
// the replay re-judges every past cheat day from them).
// Only today and tomorrow can be set.
async function useCheatDay(day) {
  const today = localDayKey();
  if (day !== today && day !== addDays(today, 1)) return;
  const next = cheatDays.filter(c => c.day !== day).concat({ day, at: Date.now() });
  try {
    await saveCheatDays(next);
    toast('Cheat day set');
  } catch (err) {
    log.error(err);
    toast(`Could not set the cheat day: ${err.message}`, 4000);
  }
}

async function cancelCheatDay(day) {
  const next = cheatDays.filter(c => c.day !== day);
  try {
    await saveCheatDays(next);
    toast('Cheat day cancelled');
  } catch (err) {
    log.error(err);
    toast(`Could not cancel the cheat day: ${err.message}`, 4000);
  }
}

function renderHeader(prevStatus) {
  const r = lastReplay;
  const streak = $('hdr-streak');
  streak.querySelector('.n').textContent = String(r.streak);
  streak.classList.toggle('cold', !r.streak);
  streak.classList.toggle('pending', r.today.status === 'on_track');
  streak.title = r.today.status === 'on_track'
    ? `${r.streak}-day streak · on track for ${r.streak + 1}` : `${r.streak}-day streak`;
  const level = shownLevel();
  $('hdr-level').querySelector('.n').textContent = String(level);
  $('hdr-level').title = `Level ${level} · ${fmt(r.xp)} XP`;
  if (prevStatus && prevStatus !== r.today.status) {
    streak.classList.add('pop');
    streak.addEventListener('animationend', () => streak.classList.remove('pop'), { once: true });
  }
}

// A level already celebrated stays, even if an edited meal lowers XP.
function shownLevel() {
  return Math.max(lastReplay?.level || 1, readSeen()?.level || 1);
}

// Habits learned from all entries; hit days come from the last replay.
function currentHabits(today) {
  if (habitsCache.entries !== entriesCache || habitsCache.day !== today) {
    const hitDays = new Set([...lastReplay.days].filter(([, st]) => st === 'hit').map(([k]) => k));
    habitsCache = { entries: entriesCache, day: today, habits: learnHabits(entriesCache, Date.now(), { hitDays }) };
  }
  return habitsCache.habits;
}

// Today's slot rows: budgets (plan day, else learned split, else default),
// entries, skips and ghost meals.
function buildTodaySlots() {
  const today = lastReplay.today.key;
  const now = Date.now();
  const planDay = getActivePlanDay(today);
  const habits = currentHabits(today);
  const { shares } = pickShares({ planDay, learned: habits.split });
  return todaySlots({
    goals: lastReplay.today.goals,
    entries: entriesCache.filter(e => localDayKey(e.timestamp) === today),
    skipped: skippedMeals[today] || [],
    shares,
    ghostOf: slot => ghostFor(habits, slot, now, planMealFor(planDay, slot)),
  });
}

// What a ghost (or pinned idea) logs as: a copy of the usual entry, or the plan/idea meal.
function ghostCopy(slot, ghost) {
  return ghost.kind === 'usual'
    ? { meal: slot, analysis: copyAnalysis(ghost.entry, 'copy'), tags: ghost.entry.tags || [], note: '' }
    : { meal: slot, analysis: ideaAnalysis(ghost.meal), tags: [], note: ghost.meal.name || '' };
}

async function logGhost(slot, ghost) {
  try {
    await logCopy(ghostCopy(slot, ghost));
    if (ghost.kind === 'idea') unpinIdea(slot);
  } catch (err) {
    log.error(err);
    toast(`Could not log the meal: ${err.message}`, 4000);
  }
}

function editGhost(slot, ghost) {
  const { meal, analysis, tags } = ghostCopy(slot, ghost);
  openEditor('new', null, { prefill: { meal, analysis, tags } });
}

// Skip / un-skip a main meal today: shown at once, saved, rolled back on failure.
async function toggleSkip(slot) {
  if (!lastReplay) return;
  const prev = skippedMeals;
  skippedMeals = toggleSkipped(prev, lastReplay.today.key, slot);
  redrawSlots();
  try {
    await FoodAPI.saveSkippedMeals(skippedMeals);
  } catch (err) {
    log.error(err);
    skippedMeals = prev;
    redrawSlots();
    toast(`Could not save that: ${err.message}`, 4000);
  }
}

/* ---------- "What should I eat?" ---------- */

const PINNED_KEY = 'foodlog.pinned';
let pinnedIdeas = null; // { [dayKey]: { [slot]: meal } }, only today's key is kept
let suggestState = null; // the open sheet: { slot, budget, seq, shown: [names] }

const todayKey = () => lastReplay?.today.key || localDayKey();

function readPinned() {
  if (!pinnedIdeas) {
    try { pinnedIdeas = JSON.parse(localStorage.getItem(PINNED_KEY) || '{}') || {}; } catch { pinnedIdeas = {}; }
  }
  return pinnedIdeas;
}

function pinnedToday() {
  return readPinned()[todayKey()] || {};
}

function writePinned(slots) {
  const day = todayKey();
  pinnedIdeas = Object.keys(slots).length ? { [day]: slots } : {};
  try { localStorage.setItem(PINNED_KEY, JSON.stringify(pinnedIdeas)); } catch (err) { log.warn('could not save pinned ideas:', err.message); }
}

function pinIdea(slot, meal) {
  writePinned({ ...pinnedToday(), [slot]: meal });
  redrawSlots();
}

function unpinIdea(slot) {
  const { [slot]: _gone, ...rest } = pinnedToday();
  writePinned(rest);
}

function clearPinned() {
  pinnedIdeas = {};
  localStorage.removeItem(PINNED_KEY);
}

function closeSuggestSheet() {
  suggestState = null;
  $('suggest-sheet').hidden = true;
}
$('suggest-close').addEventListener('click', closeSuggestSheet);
$('suggest-sheet').addEventListener('click', e => { if (e.target === $('suggest-sheet')) closeSuggestSheet(); });

// "Day ends at 98 % kcal · protein met" if this meal is eaten, from today's eaten totals.
function dayOutcome(kcal, protein) {
  const goals = lastReplay.today.goals;
  const today = todayKey();
  const eaten = sumFoods(entriesCache
    .filter(e => localDayKey(e.timestamp) === today && e.analysis?.status === 'done')
    .map(e => e.analysis));
  const pct = Math.round((eaten.calories + kcal) / goals.calories * 100);
  let line = `Day ends at ${pct} % kcal`;
  if (goals.protein_g > 0) {
    const left = Math.ceil(goals.protein_g - eaten.protein_g - protein);
    line += ` · protein ${left <= 0 ? 'met' : `${left} g short`}`;
  }
  return line;
}

function suggestBudgetLine(budget, label) {
  const protein = budget.protein_g > 0 ? ` · ${fmt(budget.protein_g)} g protein` : '';
  return `${fmt(budget.calories)} kcal${protein} left for ${label}`;
}

async function logHistoryOption(slot, entry) {
  const label = MEAL_LABEL[slot].toLowerCase();
  if (!confirm(`Log this as ${label} now?`)) return;
  closeSuggestSheet();
  try {
    await logCopy({ meal: slot, analysis: copyAnalysis(entry, 'copy'), tags: entry.tags || [], note: '' });
  } catch (err) {
    log.error(err);
    toast(`Could not log the meal: ${err.message}`, 4000);
  }
}

function suggestFor(slot) {
  if (!lastReplay) return;
  const budget = buildTodaySlots().find(r => r.slot === slot)?.budget;
  if (!budget || !(budget.calories > 0)) {
    toast(`No calories left for ${MEAL_LABEL[slot].toLowerCase()}`);
    return;
  }
  const label = MEAL_LABEL[slot].toLowerCase();
  const state = { slot, budget, seq: 0, shown: [], history: [], count: 0, box: null };
  suggestState = state;
  $('suggest-title').textContent = `What should I eat for ${label}?`;
  $('suggest-budget').textContent = suggestBudgetLine(budget, label);
  $('suggest-more').hidden = true;

  const todayKeys = new Set(entriesCache.filter(e => localDayKey(e.timestamp) === todayKey()).map(mealKey));
  const history = historyOptions(entriesCache, slot, budget, Date.now(), { exclude: todayKeys });
  state.history = history.map(h => (h.entry.analysis?.foods || []).map(f => f?.name).filter(Boolean).join(', ')).filter(Boolean);
  const historyBox = el('div', 'suggest-group');
  const ideasBox = el('div', 'suggest-group');
  const drawHistory = (urls = new Map()) => {
    historyBox.replaceChildren(...(history.length ? [el('div', 'suggest-head', 'From your meals')] : []),
      ...history.map(({ entry }) => suggestHistoryRow(entry, {
        thumbUrl: urls.get(entry.thumbPath),
        outcome: dayOutcome(Number(entry.analysis.calories) || 0, Number(entry.analysis.protein_g) || 0),
        onPick: () => logHistoryOption(slot, entry),
      })));
  };
  drawHistory();
  $('suggest-body').replaceChildren(historyBox, ideasBox);
  $('suggest-sheet').hidden = false;

  const paths = history.map(h => h.entry.thumbPath).filter(Boolean);
  if (paths.length) {
    FoodAPI.signUrls(paths).then(urls => { if (suggestState === state) drawHistory(urls); }).catch(() => {});
  }
  state.box = ideasBox;
  state.count = 4 - history.length;
  loadIdeas(state);
}

// Ask the AI for `count` ideas; the names already shown go in `avoid`.
async function loadIdeas(state) {
  const { box, count } = state;
  const seq = ++state.seq;
  const slot = state.slot;
  $('suggest-more').hidden = true;
  box.replaceChildren(el('div', 'suggest-head', 'New ideas'), ...suggestSkeletons(count));
  try {
    const { ideas } = await FoodAPI.suggestMeals({ slot, budget: state.budget, avoid: [...state.history, ...state.shown].map(n => String(n).slice(0, 80)).slice(-12), count });
    if (suggestState !== state || state.seq !== seq) return;
    state.shown.push(...ideas.map(m => m.name));
    box.replaceChildren(el('div', 'suggest-head', 'New ideas'), ...ideas.map(meal => {
      const t = sumFoods(meal.items);
      return suggestIdeaRow(meal, {
        outcome: dayOutcome(t.calories, t.protein_g),
        onPick: () => {
          pinIdea(slot, meal);
          closeSuggestSheet();
          toast(`Pinned for ${MEAL_LABEL[slot].toLowerCase()}`);
        },
      });
    }));
    $('suggest-more').hidden = false;
  } catch (err) {
    if (suggestState !== state || state.seq !== seq) return;
    log.warn('suggest failed:', err.message);
    box.replaceChildren(el('div', 'suggest-head', 'New ideas'), suggestError(() => loadIdeas(state)));
  }
}

$('suggest-more').append(' ', costTag('suggest'));
$('suggest-more').addEventListener('click', () => { if (suggestState) loadIdeas(suggestState); });

function slotHandlers() {
  return {
    thumbUrls: thumbUrlCache,
    mealRow,
    pinned: pinnedToday(),
    onSkip: toggleSkip,
    onGhostLog: logGhost,
    onGhostEdit: editGhost,
    onSuggest: suggestFor,
    onSnap: () => { els.sourceSheet.hidden = false; },
  };
}

// Swap only the slot rows (keeps the gauge from replaying its animation).
function redrawSlots() {
  if (!lastReplay || currentTab !== 'today') return;
  const old = $('today-body').querySelector('.slots');
  if (!old) { renderTodayTab(); return; }
  const slots = buildTodaySlots();
  ghostSig = ghostSignature(slots);
  old.replaceWith(slotsView(slots, { goals: lastReplay.today.goals, ...slotHandlers() }));
}

function renderTodayTab() {
  if (!lastReplay) return;
  const slots = buildTodaySlots();
  ghostSig = ghostSignature(slots);
  syncGhostClock();
  renderToday($('today-body'), {
    r: lastReplay,
    slots,
    ...slotHandlers(),
    openGoals: openGoalsSheet,
    logMeal: () => els.addBtn.click(),
    onType: () => openDaylog(),
    workouts: hevy.workouts,
    showCheat: activityRows.length > 0,
    onStreak: () => setTab('progress'),
    onTraining: openTrainingDetail,
    onCheat: openCheatDetail,
  });
}

function renderProgressTab() {
  if (!lastReplay) return;
  renderProgress($('progress-body'), {
    r: { ...lastReplay, level: shownLevel() }, seen: readSeen(), entries: entriesCache,
    showCheat: activityRows.length > 0,
    onCheat: openCheatDetail,
  });
}

/* ---------- cheat-day sheet ---------- */

function closeCheatSheet() { $('cheat-sheet').hidden = true; }

function openCheatSheet() {
  if (!lastReplay) return;
  const r = lastReplay;
  $('cheat-options').replaceChildren(...cheatOptions(r, {
    onPick: key => { closeCheatSheet(); useCheatDay(key); },
  }));
  $('cheat-sheet').hidden = false;
}
$('cheat-cancel').addEventListener('click', closeCheatSheet);
$('cheat-sheet').addEventListener('click', e => { if (e.target === $('cheat-sheet')) closeCheatSheet(); });

// Goal history with today's goals set. If entries never loaded (offline
// start), load them first so the migration isn't lost.
async function goalHistoryWith(next) {
  if (!lastReplay) await refresh();
  return upsertGoalHistory(goalHistory, localDayKey(), next);
}

/* ---------- celebrations ---------- */

const seenKey = () => `foodlog:game_seen:${session?.user?.id}`;

function readSeen() {
  let local = null;
  try { local = JSON.parse(localStorage.getItem(seenKey()) || 'null'); } catch { /* corrupt: ignore */ }
  return mergeSeen(gameSeenServer, local);
}

let celebrating = false;
async function checkCelebrations() {
  if (!lastReplay || !session || celebrating) return;
  const due = celebrationsDue(lastReplay, readSeen());
  const any = due.firstRun || due.streakGain || due.streakLost || due.levelUps.length || due.newBadges.length || due.newTokens;
  if (!any) return;
  // Local copy first, so a failed server save can't replay these.
  localStorage.setItem(seenKey(), JSON.stringify(due.nextSeen));
  gameSeenServer = due.nextSeen;
  FoodAPI.saveGameSeen(due.nextSeen).catch(err => log.warn('could not save game_seen:', err.message));
  celebrating = true;
  try {
    if (due.firstRun) {
      if (lastReplay.mealsLogged) {
        await queueOverlay('welcome', { streak: lastReplay.streak, level: lastReplay.level, badges: lastReplay.badges.size });
      }
      return;
    }
    if (due.streakGain) await queueOverlay('streak', { ...due.streakGain, freezes: lastReplay.freezes });
    else if (due.streakLost) await queueOverlay('reset', { to: due.streakNow });
    for (const level of due.levelUps) await queueOverlay('level', { level });
    for (const id of due.newBadges) {
      const b = BADGES.find(x => x.id === id);
      if (b) await queueOverlay('badge', b);
    }
    for (let i = 0; i < due.newTokens; i++) await queueOverlay('token', { tokens: lastReplay.tokens });
  } finally {
    celebrating = false;
    if (currentTab === 'progress') renderProgressTab();
  }
}

// Back in the app on a new day: yesterday may have just become a flame.
let lastVisibleDay = localDayKey();
document.addEventListener('visibilitychange', () => {
  syncGhostClock();
  if (document.visibilityState !== 'visible' || !session) return;
  const today = localDayKey();
  if (today !== lastVisibleDay) {
    lastVisibleDay = today;
    refresh();
  } else {
    redrawSlots(); // a ghost meal may have come due while the app was hidden
  }
});

// Ghost meals come due by the clock: while Today is on screen, check once a
// minute and redraw the slot rows only when the set of ghosts changed.
let ghostClock = null;
let ghostSig = '';
const ghostSignature = slots => slots.map(s => (s.ghost ? `${s.slot}:${s.ghost.kind}` : '')).join('|');
function syncGhostClock() {
  const want = document.visibilityState === 'visible' && session && currentTab === 'today';
  if (!want) { clearInterval(ghostClock); ghostClock = null; return; }
  if (ghostClock) return;
  ghostClock = setInterval(() => {
    if (!lastReplay || currentTab !== 'today') return;
    if (lastReplay.today.key !== localDayKey()) { refresh(); return; }
    if (ghostSignature(buildTodaySlots()) !== ghostSig) redrawSlots();
  }, 60 * 1000);
}

/* ---------- daily totals ---------- */

function dayTotals(entries) {
  const t = { calories: 0, protein_g: 0, carbs_g: 0, fat_g: 0, pending: 0 };
  for (const e of entries) {
    if (e.analysis?.status !== 'done') { t.pending++; continue; }
    for (const k of GOAL_KEYS) t[k] += Number(e.analysis[k]) || 0;
  }
  return t;
}

// Day heading, calorie total + goal bar, macro row. Returns nodes.
function daySummary(day) {
  const t = dayTotals(day.entries);
  const n = day.entries.length;
  const nodes = [];

  const head = el('header', 'day-head', [
    el('div', null, [el('h2', 'day-title', day.title), el('p', 'day-date', day.date)]),
    el('div', 'day-total', [
      el('span', 'day-kcal', fmt(t.calories)),
      el('span', 'day-of', goals.calories ? `of ${fmt(goals.calories)} kcal` : 'kcal'),
    ]),
  ]);
  const state = day.key && lastReplay?.days.get(day.key);
  const VERDICT = { hit: ['Goals hit', 'i-flame'], frozen: ['Freeze used', 'i-ice'], miss: ['Missed', 'i-target'], unresolved: ['Fix a meal', 'i-pencil'], cheat: ['Cheat day', 'b-treat'] };
  if (VERDICT[state]) {
    head.firstChild.appendChild(el('span', `verdict v-${state}`, [icon(VERDICT[state][1]), el('span', null, VERDICT[state][0])]));
  }
  nodes.push(head);

  const status = el('div', 'day-status', [el('span', null, `${n} meal${n === 1 ? '' : 's'}`)]);
  if (goals.calories) {
    const bigBar = bar('day-bar', t.calories, goals.calories);
    bigBar.setAttribute('aria-label', 'Calories against daily goal');
    nodes.push(bigBar);
    const left = Math.round(goals.calories - t.calories);
    status.appendChild(left >= 0
      ? el('span', 'left', `${fmt(left)} left`)
      : el('span', 'over', `${fmt(-left)} over`));
  }
  nodes.push(status);

  const macros = el('div', 'day-macros');
  for (const [key, name] of [['protein_g', 'Protein'], ['carbs_g', 'Carbs'], ['fat_g', 'Fat']]) {
    const val = el('span', 'macro-val', `${fmt(t[key])}`);
    const line = goals[key]
      ? [val, el('span', 'macro-goal', ` / ${goals[key]} g`)]
      : [val, el('span', 'macro-goal', ' g')];
    const m = el('div', 'macro', [el('span', 'macro-name', name), ...line]);
    if (goals[key]) {
      const b = bar('macro-bar', t[key], goals[key]);
      b.setAttribute('aria-label', `${name} against daily goal`);
      m.appendChild(b);
    }
    macros.appendChild(m);
  }
  nodes.push(macros);

  if (t.pending) {
    nodes.push(el('p', 'day-pending', `${t.pending} meal${t.pending === 1 ? '' : 's'} not counted yet`));
  }
  return nodes;
}

/* ---------- goals sheet ---------- */

function sanitizeGoals(raw) {
  const out = {};
  // fiber_g comes from the goal calculator; it informs reviews and plans.
  for (const k of [...GOAL_KEYS, 'fiber_g']) {
    const n = Math.round(Number(raw?.[k]));
    if (Number.isFinite(n) && n > 0) out[k] = n;
  }
  // Usual training sessions a week: an integer 0-14 (0 means none, so keep it).
  const u = Number(raw?.usual_sessions);
  if (raw?.usual_sessions != null && Number.isInteger(u) && u >= 0 && u <= 14) out.usual_sessions = u;
  return out;
}

function openGoalsSheet() {
  for (const k of GOAL_KEYS) els.goalsForm.elements[k].value = goals[k] ?? '';
  closeProfile();
  els.goalsSheet.hidden = false;
}
els.goalsBtn.addEventListener('click', openGoalsSheet);
$('goals-cancel').addEventListener('click', () => { els.goalsSheet.hidden = true; });
$('goals-calc').addEventListener('click', () => {
  els.goalsSheet.hidden = true;
  openCalc();
});
els.goalsSheet.addEventListener('click', e => {
  if (e.target === els.goalsSheet) els.goalsSheet.hidden = true;
});
els.goalsForm.addEventListener('submit', async e => {
  e.preventDefault();
  const next = sanitizeGoals(Object.fromEntries(
    GOAL_KEYS.map(k => [k, els.goalsForm.elements[k].value])
  ));
  els.goalsSave.disabled = true;
  try {
    if (goals.fiber_g) next.fiber_g = goals.fiber_g;
    if (goals.usual_sessions != null) next.usual_sessions = goals.usual_sessions;
    const history = await goalHistoryWith(next);
    goals = sanitizeGoals(await FoodAPI.saveGoals(next, history));
    goalHistory = history;
    els.goalsSheet.hidden = true;
    toast('Goals saved');
    await refresh();
  } catch (err) {
    log.error(err);
    toast(`Could not save goals: ${err.message}`, 4000);
  } finally {
    els.goalsSave.disabled = false;
  }
});

function mealRow(entry, thumbUrl) {
  const row = el('li', 'meal');
  row.tabIndex = 0;
  row.setAttribute('role', 'button');
  row.setAttribute('aria-label', `Edit ${MEAL_LABEL[entry.meal] || 'meal'} at ${timeLabel(entry.timestamp)}`);

  const time = el('time', 'meal-time', timeLabel(entry.timestamp));
  time.dateTime = new Date(entry.timestamp).toISOString();

  const photo = el('button', 'meal-photo');
  photo.type = 'button';
  if (thumbUrl) {
    photo.setAttribute('aria-label', 'View photo full size');
    const img = el('img');
    img.src = thumbUrl;
    img.alt = '';
    img.loading = 'lazy';
    photo.appendChild(img);
    photo.addEventListener('click', e => {
      e.stopPropagation();
      openLightbox(entry.imagePath);
    });
  } else {
    // No photo (a copied or suggested meal): a placeholder, and the tap opens the editor.
    photo.classList.add('meal-photo-empty');
    photo.tabIndex = -1;
    photo.setAttribute('aria-hidden', 'true');
    photo.appendChild(icon('i-list'));
  }

  const body = el('div', 'meal-body', [el('div', 'meal-name', MEAL_LABEL[entry.meal] || entry.meal)]);
  if (entry.tags.length) body.appendChild(el('div', 'meal-tags', entry.tags.join(', ')));
  if (entry.note) body.appendChild(el('div', 'meal-note', entry.note));
  if (entry.analysis?.status === 'done') {
    body.appendChild(nutritionLine(entry.analysis));
  } else {
    const s = pendingStatus(entry.analysis, entry.id);
    body.appendChild(el('div', `meal-status ${s.cls}`, s.text));
  }

  row.append(time, photo, body);
  const open = () => openEditor('edit', entry);
  row.addEventListener('click', open);
  row.addEventListener('keydown', e => {
    if (e.target === row && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); open(); }
  });
  return row;
}

/* ---------- lightbox ---------- */

async function openLightbox(imagePath) {
  if (!imagePath) return;
  try {
    const urls = await FoodAPI.signUrls([imagePath]);
    els.lightboxImg.src = urls.get(imagePath);
    els.lightbox.hidden = false;
  } catch {
    toast('Could not load the photo. Check your connection.');
  }
}
els.lightbox.addEventListener('click', () => { els.lightbox.hidden = true; });

// Escape closes the topmost sheet or editor, the same way its Cancel button does.
// Ordered by z-index, highest first.
const ESC_CLOSERS = [
  ['lightbox', () => { els.lightbox.hidden = true; }],
  ['flat-sheet', dismissFlatPrompt],
  ['cheat-sheet', closeCheatSheet],
  ['detail-sheet', closeDetail],
  ['suggest-sheet', closeSuggestSheet],
  ['daylog-sheet', () => closeDaylog()],
  ['goals-sheet', () => $('goals-cancel').click()],
  ['source-sheet', () => $('source-cancel').click()],
  ['plan-source-sheet', () => $('plan-new-cancel').click()],
  ['profile-sheet', () => $('profile-close').click()],
  ['calc', () => $('calc-cancel').click()],
  ['plan-editor', () => $('plan-editor-cancel').click()],
  ['editor', () => $('editor-cancel').click()],
];
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || e.defaultPrevented) return;
  const hit = ESC_CLOSERS.find(([id]) => !$(id).hidden);
  if (hit) { e.preventDefault(); hit[1](); }
});

/* ---------- capture flow ---------- */

els.addBtn.addEventListener('click', () => { els.sourceSheet.hidden = false; });
$('source-cancel').addEventListener('click', () => { els.sourceSheet.hidden = true; });
els.sourceSheet.addEventListener('click', e => {
  if (e.target === els.sourceSheet) els.sourceSheet.hidden = true;
});
$('source-camera').addEventListener('click', () => {
  els.sourceSheet.hidden = true;
  els.cameraInput.click();
});
$('source-gallery').addEventListener('click', () => {
  els.sourceSheet.hidden = true;
  els.galleryInput.click();
});

async function onFilePicked(input) {
  const file = input.files[0];
  input.value = '';
  if (!file) return;
  try {
    const { imageBlob, thumbBlob } = await processFile(file);
    openEditor('new', null, { imageBlob, thumbBlob });
  } catch (err) {
    log.error(err);
    toast('Could not read that photo. Try a JPEG or PNG.');
  }
}
els.cameraInput.addEventListener('change', () => onFilePicked(els.cameraInput));
els.galleryInput.addEventListener('change', () => onFilePicked(els.galleryInput));

/* ---------- editor ---------- */

// opts: { imageBlob, thumbBlob } for a photo, or { prefill: { meal, analysis, tags } }
// for a photo-less new entry (a copied or suggested meal; never analysed).
async function openEditor(mode, entry, opts = {}) {
  const now = Date.now();
  const prefill = opts.prefill;
  draft = mode === 'new'
    ? {
        mode, id: crypto.randomUUID(),
        imageBlob: opts.imageBlob, thumbBlob: opts.thumbBlob,
        tags: prefill?.tags ? [...prefill.tags] : [], barcodes: [],
        meal: prefill?.meal || guessMeal(), timestamp: now, note: '',
        ...(prefill?.analysis ? { analysis: structuredClone(prefill.analysis) } : {}),
      }
    : { mode, ...structuredClone(entry), existing: entry };

  els.editorTitle.textContent = mode === 'new' ? 'New meal' : 'Edit meal';
  els.editorDelete.hidden = mode === 'new';
  els.noteInput.value = draft.note;
  els.timeInput.value = toLocalInputValue(draft.timestamp);
  els.tagInput.value = '';
  setMeal(draft.meal);
  renderSelectedTags();
  draft.barcodes ??= [];
  draft.swapIndex = null;
  els.barcodeInput.value = '';
  els.barcodeInput.hidden = true;
  renderBarcodes();
  setPreview(mode === 'new' && draft.imageBlob ? blobUrl(draft.imageBlob) : '');
  renderAiBox();
  els.editor.hidden = false;

  if (mode !== 'new') {
    FoodAPI.signUrls([entry.thumbPath, entry.imagePath].filter(Boolean)).then(urls => {
      if (!draft || draft.id !== entry.id) return;
      setPreview(urls.get(entry.thumbPath) || urls.get(entry.imagePath) || '');
      if (urls.get(entry.imagePath)) els.editorPreview.src = urls.get(entry.imagePath);
    }).catch(() => {});
  }
  topTags = [];
  renderSuggestions();
  const openedId = draft.id;
  topTags = await FoodAPI.getTopTags(14).catch(() => []);
  if (draft?.id === openedId) renderSuggestions();
}

// The open meal's photo, shared by the editor preview and the flower chart.
// Set when the editor opens, so a previous meal's (revoked) URL is never used.
let previewSrc = '';
function setPreview(url) {
  previewSrc = url;
  els.editorPreview.src = url;
  const center = els.editor.querySelector('.flower-center');
  if (center) setFlowerPhoto(center, url);
}

// A photo-less draft (copied or suggested meal) is never sent to /api/analyze.
function hasImage(d) { return !!(d?.imageBlob || d?.imagePath); }

function renderAiBox() {
  const a = draft?.analysis;
  const busy = a?.status === 'analyzing' || analyzing.has(draft?.id);
  els.analyzeBtn.hidden = draft?.mode === 'new' || busy || !hasImage(draft);
  els.analyzeBtn.replaceChildren(el('span', 'label', a?.status === 'done' ? 'Estimate again' : 'Estimate calories'), costTag('estimate'));
  els.aiFoods.hidden = true;
  els.aiSummary.innerHTML = '';
  $('ai-box').querySelector('.flower')?.remove();
  if (draft?.mode === 'new' && !draft.analysis) {
    els.aiSummary.replaceChildren(
      el('span', null, hasImage(draft) ? 'Calories and macros are estimated from the photo after you save. ' : 'Calories and macros are estimated from the photo after you save.'),
      ...(hasImage(draft) ? [costTag('estimate')] : []));
    return;
  }
  if (busy) {
    els.aiSummary.textContent = 'Estimating calories…';
    return;
  }
  if (a?.status === 'error' && a.error) {
    els.aiSummary.textContent = `Estimate failed: ${a.error.replace(/[.,\s]+$/, '')}. Try again below.`;
    return;
  }
  if (a?.status !== 'done') {
    els.aiSummary.textContent = pendingStatus(a, draft.id).text
      .replace('Open to try again.', 'Try again below.')
      .replace('Open to estimate.', 'Estimate it below.');
    return;
  }
  if (draft.barcodesChanged && hasImage(draft)) {
    els.aiSummary.append(el('span', 'ai-hint', 'Barcodes changed. The estimate updates when you save. '));
  }
  els.aiSummary.append(
    el('span', 'ai-kcal', `${fmt(a.calories)} kcal`),
    el('span', 'ai-macros', `Protein ${fmt(a.protein_g)} g, carbs ${fmt(a.carbs_g)} g, fat ${fmt(a.fat_g)} g`),
    el('span', null, `. Estimate confidence: ${a.confidence}.`),
  );
  const petals = a.foods?.length ? flower(a.foods, previewSrc) : null;
  if (petals) els.aiSummary.before(petals);
  if (a.foods?.length) {
    els.aiFoods.innerHTML = '';
    // Foods from before database lookups have no source: show them read-only.
    const editable = a.foods.some(f => 'source' in f);
    els.aiFoods.classList.toggle('editable', editable);
    a.foods.forEach((f, i) => els.aiFoods.append(editable ? foodRow(f, i) : legacyFoodRow(f)));
    const credits = [...new Set(a.foods.map(f => SOURCE_CREDITS[f.source]).filter(Boolean))];
    if (credits.length) els.aiFoods.append(el('div', 'ai-credits', `Data: ${credits.join(', ')}`));
    els.aiFoods.hidden = false;
  }
}

function legacyFoodRow(f) {
  const frag = document.createDocumentFragment();
  frag.append(
    el('div', null, [f.name, f.quantity ? el('span', 'q', ` ${f.quantity}`) : '']),
    el('div', 'k', `${fmt(f.calories)} kcal`),
  );
  return frag;
}

function foodRow(f, index) {
  const label = f.source === 'ai' || !f.matched_name
    ? SOURCE_LABELS.ai
    : `${SOURCE_LABELS[f.source] || f.source}: ${f.matched_name}`;
  const row = el('div', 'ai-food', [
    el('div', 'ai-food-name', [
      el('span', null, f.name),
      f.quantity ? el('span', 'q', ` ${f.quantity}`) : '',
      el('div', 'ai-food-src', label),
    ]),
    el('div', 'k', `${fmt(f.calories)} kcal`),
  ]);
  if (f.per100) {
    const input = Object.assign(document.createElement('input'), {
      type: 'number', inputMode: 'decimal', min: '1', max: '2000', step: '1',
      className: 'grams-input', value: f.grams ?? '',
    });
    input.setAttribute('aria-label', `Grams of ${f.name}`);
    input.addEventListener('change', () => {
      const scaled = scaleFood(f, input.value);
      if (scaled === f) { input.value = f.grams ?? ''; return; }
      draft.analysis.foods[index] = scaled;
      recomputeDraftAnalysis();
    });
    row.append(el('label', 'ai-food-grams', [input, el('span', 'q', 'g')]));
  }
  const change = el('button', 'text-btn ai-food-change', draft.swapIndex === index ? 'Close' : 'Change');
  change.type = 'button';
  change.setAttribute('aria-label', `Change the match for ${f.name}`);
  change.addEventListener('click', () => {
    draft.swapIndex = draft.swapIndex === index ? null : index;
    renderAiBox();
  });
  row.querySelector('.ai-food-name').append(change);
  if (draft.swapIndex !== index) return row;
  const frag = document.createDocumentFragment();
  frag.append(row, swapPanel(f, index));
  return frag;
}

// Inline search to replace a food's database match.
function swapPanel(food, index) {
  const input = Object.assign(document.createElement('input'), {
    type: 'search', className: 'input swap-input', value: food.matched_name ?? food.name,
    placeholder: 'Search foods', autocomplete: 'off', enterKeyHint: 'search',
  });
  input.setAttribute('aria-label', `Search foods to replace ${food.name}`);
  const results = el('div', 'swap-results');
  const panel = el('div', 'swap-panel', [input, results]);
  let timer = null;
  let seq = 0;
  const search = async () => {
    const mine = ++seq;
    results.textContent = 'Searching…';
    let rows;
    try {
      rows = await FoodAPI.searchFoods(input.value, 8);
    } catch (err) {
      log.error('food search failed:', err.message);
      if (mine === seq) results.textContent = '';
      toast('Search failed, try again');
      return;
    }
    if (mine !== seq || !draft) return;
    results.innerHTML = '';
    if (!rows.length) { results.textContent = 'No matches'; return; }
    for (const r of rows) {
      const name = r.brand ? `${r.brand} ${r.name}` : r.name;
      const pick = el('button', 'swap-result', [
        el('span', null, name),
        el('span', 'q', `${SOURCE_LABELS[r.source] || r.source} · ${fmt(r.calories)} kcal/100 g`),
      ]);
      pick.type = 'button';
      pick.addEventListener('click', () => {
        const per100 = Object.fromEntries(['calories', 'protein_g', 'carbs_g', 'fat_g'].map(k => [k, Number(r[k]) || 0]));
        draft.analysis.foods[index] = scaleFood(
          { ...food, per100, source: r.source, food_id: r.id, matched_name: name },
          food.grams ?? r.serving_g ?? 100,
        );
        draft.swapIndex = null;
        recomputeDraftAnalysis();
      });
      results.append(pick);
    }
  };
  input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(search, 300); });
  input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); clearTimeout(timer); search(); } });
  setTimeout(search, 0);
  return panel;
}

// After the user edits foods: new totals, mark for saving, redraw.
function recomputeDraftAnalysis() {
  const a = draft.analysis;
  draft.analysis = { ...a, ...sumFoods(a.foods), edited_at: new Date().toISOString() };
  draft.analysisDirty = true;
  renderAiBox();
}

function closeEditor() {
  els.editor.hidden = true;
  draft = null;
}

function setMeal(meal) {
  draft.meal = meal;
  for (const btn of els.mealType.querySelectorAll('button')) {
    btn.classList.toggle('active', btn.dataset.meal === meal);
  }
}
els.mealType.addEventListener('click', e => {
  const btn = e.target.closest('button[data-meal]');
  if (btn) setMeal(btn.dataset.meal);
});

/* --- tags --- */

function normalizeTag(raw) {
  return raw.trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 40);
}

function addTag(raw) {
  const tag = normalizeTag(raw);
  if (!tag || draft.tags.includes(tag)) return;
  draft.tags.push(tag);
  renderSelectedTags();
  renderSuggestions();
}

function removeTag(tag) {
  draft.tags = draft.tags.filter(t => t !== tag);
  renderSelectedTags();
  renderSuggestions();
}

function renderSelectedTags() {
  els.selectedTags.innerHTML = '';
  els.tagInput.placeholder = draft.tags.length ? 'Add another' : 'dal, rice, salad';
  for (const tag of draft.tags) {
    const chip = document.createElement('span');
    chip.className = 'selected-tag';
    chip.append(tag, Object.assign(document.createElement('span'), { className: 'x', textContent: '✕' }));
    chip.addEventListener('click', () => removeTag(tag));
    els.selectedTags.appendChild(chip);
  }
}

function renderSuggestions() {
  if (!draft) return;
  const typed = normalizeTag(els.tagInput.value);
  els.tagSuggestions.innerHTML = '';
  topTags
    .filter(t => !draft.tags.includes(t))
    .filter(t => !typed || t.includes(typed))
    .slice(0, 8)
    .forEach(t => {
      const chip = document.createElement('button');
      chip.className = 'suggestion-chip';
      chip.textContent = `+ ${t}`;
      chip.addEventListener('click', () => {
        els.tagInput.value = '';
        addTag(t);
        els.tagInput.focus();
      });
      els.tagSuggestions.appendChild(chip);
    });
}

els.tagInput.addEventListener('input', renderSuggestions);
els.tagInput.addEventListener('keydown', e => {
  if (e.key === 'Enter' || e.key === ',') {
    e.preventDefault();
    addTag(els.tagInput.value);
    els.tagInput.value = '';
    renderSuggestions();
  } else if (e.key === 'Backspace' && !els.tagInput.value && draft.tags.length) {
    removeTag(draft.tags[draft.tags.length - 1]);
  }
});
// Commit whatever's typed when leaving the field (mobile keyboards rarely send Enter).
els.tagInput.addEventListener('blur', () => {
  if (els.tagInput.value.trim()) {
    addTag(els.tagInput.value);
    els.tagInput.value = '';
    renderSuggestions();
  }
});
els.tagBox.addEventListener('click', () => els.tagInput.focus());

/* --- barcodes (packaged items, looked up on Open Food Facts) --- */

const MAX_BARCODES = 5;

function renderBarcodes() {
  els.barcodeChips.innerHTML = '';
  for (const code of draft.barcodes) {
    const chip = el('button', 'selected-tag', [code, el('span', 'x', '✕')]);
    chip.type = 'button';
    chip.setAttribute('aria-label', `Remove barcode ${code}`);
    chip.addEventListener('click', () => {
      draft.barcodes = draft.barcodes.filter(c => c !== code);
      barcodesChanged();
    });
    els.barcodeChips.appendChild(chip);
  }
  const full = draft.barcodes.length >= MAX_BARCODES;
  els.barcodeScan.disabled = full;
  els.barcodeType.disabled = full;
}

function barcodesChanged() {
  if (draft.mode !== 'new') draft.barcodesChanged = true;
  renderBarcodes();
  renderAiBox();
}

function addBarcode(code) {
  if (draft.barcodes.includes(code)) { toast('That barcode is already added'); return false; }
  if (draft.barcodes.length >= MAX_BARCODES) { toast(`Up to ${MAX_BARCODES} barcodes per meal`); return false; }
  draft.barcodes = [...draft.barcodes, code];
  barcodesChanged();
  return true;
}

els.barcodeScan.addEventListener('click', () => els.barcodeFile.click());
els.barcodeFile.addEventListener('change', async () => {
  const file = els.barcodeFile.files?.[0];
  els.barcodeFile.value = '';
  if (!file || !draft) return;
  const forId = draft.id;
  els.barcodeScan.disabled = true;
  els.barcodeScan.textContent = 'Reading…';
  let code = null;
  try {
    code = await decodeBarcodeFromFile(file);
  } catch (err) {
    log.warn('barcode decode failed:', err.message);
  } finally {
    els.barcodeScan.textContent = 'Scan barcode';
    if (draft) renderBarcodes();
  }
  if (!draft || draft.id !== forId) return;
  if (!code) { toast('No barcode found. Try a closer, sharper photo or type the number.', 4000); return; }
  if (addBarcode(code)) toast(`Barcode ${code} added`);
});

els.barcodeType.addEventListener('click', () => {
  els.barcodeInput.hidden = false;
  els.barcodeInput.focus();
});
function commitTypedBarcode() {
  const code = els.barcodeInput.value.replace(/\D/g, '');
  if (!code) return;
  if (!isValidBarcode(code)) { toast('That barcode number isn’t valid. Check the digits.', 4000); return; }
  if (addBarcode(code)) {
    els.barcodeInput.value = '';
    els.barcodeInput.hidden = true;
  }
}
els.barcodeInput.addEventListener('keydown', e => {
  if (e.key === 'Enter') { e.preventDefault(); commitTypedBarcode(); }
});
els.barcodeInput.addEventListener('blur', commitTypedBarcode);

/* --- analysis --- */

async function runAnalysis(entryId) {
  if (analyzing.has(entryId)) return;
  analyzing.add(entryId);
  let result;
  try {
    result = await FoodAPI.analyze(entryId);
    toast(`Estimated ${fmt(result.calories)} kcal`);
  } catch (err) {
    log.error(err);
    toast(err.message);
    // Already running elsewhere: keep what the entry shows and pick up the result on refresh.
    result = err.code === 'in_progress' ? null : { status: 'error', error: err.message };
  } finally {
    analyzing.delete(entryId);
  }
  if (result && draft && draft.id === entryId) {
    draft.analysis = result;
    draft.analysisDirty = false; // a fresh estimate replaces any edits
    renderAiBox();
  }
  await refresh();
}

els.analyzeBtn.addEventListener('click', () => {
  if (!draft || draft.mode === 'new') return;
  const id = draft.id;
  draft.analysisDirty = false; // the new estimate replaces any unsaved edits
  runAnalysis(id);
  renderAiBox();
});

/* --- save / cancel / delete --- */

els.editorSave.addEventListener('click', async () => {
  if (els.tagInput.value.trim()) {
    addTag(els.tagInput.value);
    els.tagInput.value = '';
  }
  const ts = els.timeInput.value ? new Date(els.timeInput.value).getTime() : draft.timestamp;
  const record = {
    id: draft.id,
    timestamp: Number.isFinite(ts) ? ts : draft.timestamp,
    meal: draft.meal,
    tags: draft.tags,
    barcodes: draft.barcodes,
    note: els.noteInput.value.trim(),
  };
  const isNew = draft.mode === 'new';
  const { imageBlob, thumbBlob } = draft;
  const photo = hasImage(draft);
  if (isNew && !photo && draft.analysis) record.analysis = draft.analysis;
  const editedAnalysis = draft.analysisDirty ? draft.analysis : null;
  const reestimate = draft.mode !== 'new' && draft.barcodesChanged && hasImage(draft);
  els.editorSave.disabled = true;
  els.editorSave.textContent = 'Saving…';
  try {
    if (isNew) {
      toast('Saving meal…', 8000);
      await FoodAPI.createEntry(record, imageBlob, thumbBlob);
    } else {
      await FoodAPI.updateEntry(record);
      // Skip when an estimate is running: it would race the fresh result.
      if (editedAnalysis && !reestimate && !analyzing.has(record.id)) {
        await FoodAPI.saveAnalysis(record.id, editedAnalysis);
      }
    }
    if (draft?.id === record.id) closeEditor();
    toast((isNew && photo) || reestimate ? 'Meal saved. Estimating calories…' : 'Meal saved');
    if (isNew) {
      const day = localDayKey(record.timestamp);
      if (entriesCache.filter(e => localDayKey(e.timestamp) === day).length < 4) xpFloat(els.addBtn, 10);
    }
    // fire-and-forget; card updates when done
    if ((isNew && photo) || reestimate) runAnalysis(record.id);
    await refresh();
  } catch (err) {
    log.error(err);
    toast(`Meal not saved: ${err.message}`, 4000);
  } finally {
    els.editorSave.disabled = false;
    els.editorSave.textContent = 'Save';
  }
});

els.editorCancel.addEventListener('click', closeEditor);

els.editorDelete.addEventListener('click', async () => {
  if (!confirm('Delete this meal and its photo? This can’t be undone.')) return;
  try {
    await FoodAPI.deleteEntry(draft.existing);
    closeEditor();
    toast('Meal deleted');
    await refresh();
  } catch (err) {
    log.error(err);
    toast(`Meal not deleted: ${err.message}`, 4000);
  }
});

/* ---------- image-less copies ---------- */

// Analysis for a copy of a logged meal: same foods and macros, marked as a copy.
export function copyAnalysis(source, kind = 'copy') {
  return { ...source.analysis, status: 'done', model: kind, analyzed_at: new Date().toISOString(), copied_from: source.id };
}

// Analysis for an AI meal idea { name, items[] }: totals summed from its items.
export function ideaAnalysis(meal) {
  return {
    status: 'done', model: 'suggestion', foods: meal.items, ...sumFoods(meal.items),
    confidence: 'medium', analyzed_at: new Date().toISOString(),
  };
}

// Log a photo-less meal now. meal is a slot ('breakfast' ...).
export async function logCopy({ meal, analysis, tags = [], note = '' }) {
  const entry = await FoodAPI.createEntry(
    { id: crypto.randomUUID(), timestamp: Date.now(), meal, tags, note, barcodes: [], analysis },
    null, null,
  );
  await refresh();
  toast('Logged');
  return entry;
}

/* ---------- log by typing ---------- */
// The user types what they ate; /api/daylog asks follow-ups or returns
// meals; nothing is saved until "Log" on the preview. Guardrails (foods
// and amounts must come from the user's words) are checked server-side.

const daylog = { messages: [], preview: null, busy: false, offset: 0 };

function daylogDayKey() {
  return addDays(localDayKey(), daylog.offset);
}

function openDaylog() {
  els.sourceSheet.hidden = true;
  if (!daylog.messages.length) resetDaylog();
  $('daylog-sheet').hidden = false;
  setTimeout(() => $('daylog-input').focus(), 60);
}

function closeDaylog() {
  if (daylog.busy) return;
  $('daylog-sheet').hidden = true;
}

function resetDaylog() {
  daylog.messages = [];
  daylog.preview = null;
  $('daylog-input').value = '';
  drawDaylog();
}

function setDaylogDay(offset) {
  daylog.offset = offset;
  for (const b of document.querySelectorAll('.daylog-day')) {
    b.setAttribute('aria-checked', String(Number(b.dataset.offset) === offset));
  }
}

function bubble(who, children) {
  return el('div', `daylog-msg ${who}`, children);
}

// One food line in the preview: name, amount, where the numbers came from.
function previewFood(f, action = null) {
  return el('li', null, [
    el('span', 'daylog-food-name', [
      el('span', null, f.name),
      el('small', 'muted', [f.quantity || (f.grams ? `${fmt(f.grams)} g` : ''),
        f.serving_from === 'label' ? el('span', 'daylog-assumed', 'label serving')
          : f.amount === 'assumed' ? el('span', 'daylog-assumed', 'typical serving') : null]),
      f.matched_name ? el('small', 'muted daylog-src', `${SOURCE_LABELS[f.source] || f.source}: ${f.matched_name}`) : null,
    ]),
    el('span', 'daylog-food-kcal', [`${fmt(f.calories)} kcal · ${fmt(f.protein_g)} g P`, action]),
  ]);
}

// Move a held-back food into its meal (made if missing) once the user taps Add.
function addHeld(list, i) {
  const p = daylog.preview;
  const [u] = p[list].splice(i, 1);
  if (!u) return;
  let meal = p.meals.findLast(m => m.slot === u.slot);
  if (!meal) {
    meal = { slot: u.slot, title: '', foods: [] };
    const after = p.meals.findLastIndex(m => DAYLOG_SLOTS.indexOf(m.slot) <= DAYLOG_SLOTS.indexOf(u.slot));
    p.meals.splice(after + 1, 0, meal);
  }
  meal.foods.push(u.food);
  Object.assign(meal, sumFoods(meal.foods));
  drawDaylog();
}

function previewCard(p) {
  const total = sumFoods(p.meals);
  const meals = p.meals.map(m => el('div', 'daylog-meal', [
    el('div', 'daylog-meal-head', [
      el('span', null, `${MEAL_LABEL[m.slot]}${m.title ? ` · ${m.title}` : ''}`),
      el('span', 'muted', `${fmt(m.calories)} kcal`),
    ]),
    el('ul', 'daylog-foods', m.foods.map(f => previewFood(f))),
  ]));
  const notes = [];
  // Held back by the guardrails: shown, never logged unless the user adds them.
  const heldNote = (list, cls, title, text) => {
    if (!p[list]?.length) return;
    notes.push(el('div', `daylog-note ${cls}`, [
      el('strong', null, title),
      el('p', null, text),
      el('ul', 'daylog-foods', p[list].map((u, i) => {
        const add = el('button', 'daylog-add', `+ ${MEAL_LABEL[u.slot]}`);
        add.type = 'button';
        add.setAttribute('aria-label', `Add ${u.food.name} to ${MEAL_LABEL[u.slot].toLowerCase()}`);
        add.addEventListener('click', () => addHeld(list, i));
        return previewFood(u.food, add);
      })),
    ]));
  };
  heldNote('unconfirmed', 'warn', 'Not sure about these', "I couldn't match them to your words, so they're not included. Add any you did have.");
  heldNote('leftOut', '', 'Left out', 'You said no to these. Add any you did have.');
  if (p.assumptions?.length) {
    notes.push(el('div', 'daylog-note', [el('strong', null, 'Assumed'), el('ul', null, p.assumptions.map(a => el('li', null, a)))]));
  }
  const n = p.meals.length;
  const logBtn = el('button', 'primary-btn daylog-log', n ? `Log ${n} meal${n === 1 ? '' : 's'}` : 'Nothing to log yet');
  logBtn.type = 'button';
  logBtn.disabled = !n;
  logBtn.addEventListener('click', logDaylog);
  return el('div', 'daylog-preview', [
    ...meals,
    n ? el('div', 'daylog-total', `Total ${fmt(total.calories)} kcal · P ${fmt(total.protein_g)} · C ${fmt(total.carbs_g)} · F ${fmt(total.fat_g)} g`) : null,
    ...notes,
    el('p', 'muted daylog-hint', 'Something off? Type a correction below, or log now and edit any meal later.'),
    logBtn,
  ]);
}

function drawDaylog(state = null) {
  const thread = $('daylog-thread');
  const kids = [];
  if (!daylog.messages.length) {
    kids.push(bubble('bot', [el('p', null, 'Tell me what you ate, meal by meal. Amounts help; where you leave them out I\'ll use a typical serving and show it.')]));
  }
  for (const m of daylog.messages) {
    if (m.role === 'user') kids.push(bubble('user', [el('p', null, m.text)]));
    else if (m.questions) kids.push(bubble('bot', [el('p', null, 'A quick check before I log this:'), el('ul', null, m.questions.map(q => el('li', null, q)))]));
  }
  if (daylog.preview) kids.push(previewCard(daylog.preview));
  if (state?.working) kids.push(bubble('bot working', [el('p', null, 'Reading your meals…')]));
  if (state?.error) kids.push(bubble('bot error', [el('p', null, state.error)]));
  thread.replaceChildren(...kids);
  thread.scrollTop = thread.scrollHeight;

  const turns = daylog.messages.filter(m => m.role === 'user').length;
  const full = turns >= DAYLOG_MAX_TURNS;
  $('daylog-input').disabled = daylog.busy || full;
  $('daylog-send').disabled = daylog.busy || full;
  $('daylog-input').placeholder = full ? 'Start over to change more' : daylog.preview ? 'Type a correction, e.g. "only 1 apple"' : turns ? 'Your answer' : 'breakfast – 1 cup coffee with toned milk, no sugar; lunch – …; dinner – 2 apples';
  $('daylog-send').firstChild.textContent = turns ? 'Send' : 'Read my meals';
  $('daylog-reset').hidden = !daylog.messages.length || daylog.busy;
}

async function sendDaylog(text) {
  if (daylog.busy) return;
  const sent = { role: 'user', text };
  daylog.messages.push(sent);
  const before = daylog.preview;
  daylog.preview = null;
  daylog.busy = true;
  drawDaylog({ working: true });
  try {
    // Assistant turns go back as plain text: the questions asked, or the
    // preview, so a correction can revise it.
    const history = daylog.messages.map(m => ({
      role: m.role,
      text: m.role === 'user' ? m.text : m.questions ? m.questions.join('\n') : m.text,
    }));
    const out = await FoodAPI.dayLog(history);
    if (out.questions?.length) {
      daylog.messages.push({ role: 'assistant', questions: out.questions });
    } else {
      daylog.preview = { meals: out.meals || [], unconfirmed: out.unconfirmed || [], leftOut: out.leftOut || [], assumptions: out.assumptions || [] };
      daylog.messages.push({ role: 'assistant', text: previewText(out.meals) });
    }
    daylog.busy = false;
    drawDaylog();
  } catch (err) {
    log.warn('daylog failed:', err.message);
    daylog.messages = daylog.messages.filter(m => m !== sent); // let them resend it
    daylog.preview = before;
    $('daylog-input').value = text;
    daylog.busy = false;
    drawDaylog({ error: err.message });
  }
}

async function logDaylog() {
  const p = daylog.preview;
  if (!p || daylog.busy) return;
  daylog.busy = true;
  drawDaylog();
  const times = mealTimes(daylogDayKey(), p.meals.map(m => m.slot));
  let logged = 0;
  try {
    for (const [i, m] of p.meals.entries()) {
      await FoodAPI.createEntry({
        id: crypto.randomUUID(),
        timestamp: times[i],
        meal: m.slot,
        tags: [],
        // The user's own words, so the entry shows what they wrote.
        note: m.foods.map(f => f.said).filter(Boolean).join(', ').slice(0, 300),
        barcodes: [],
        analysis: {
          status: 'done', model: 'text', foods: m.foods, ...sumFoods(m.foods),
          confidence: m.foods.every(f => f.amount === 'user') ? 'high' : 'medium',
          analyzed_at: new Date().toISOString(),
        },
      }, null, null);
      logged++;
    }
  } catch (err) {
    log.error(err);
    p.meals = p.meals.slice(logged);
    daylog.busy = false;
    drawDaylog({ error: logged
      ? `Logged ${logged}, but the rest failed: ${err.message}. Tap Log to try the rest again.`
      : `Could not log: ${err.message}` });
    if (logged) refresh();
    return;
  }
  daylog.busy = false;
  resetDaylog();
  $('daylog-sheet').hidden = true;
  toast(`Logged ${logged} meal${logged === 1 ? '' : 's'}`);
  await refresh();
}

$('source-daylog').addEventListener('click', openDaylog);
$('daylog-close').addEventListener('click', closeDaylog);
$('daylog-reset').addEventListener('click', resetDaylog);
$('daylog-sheet').addEventListener('click', e => { if (e.target === $('daylog-sheet')) closeDaylog(); });
for (const b of document.querySelectorAll('.daylog-day')) {
  b.addEventListener('click', () => setDaylogDay(Number(b.dataset.offset)));
}
$('daylog-send').append(' ', costTag('daylog'));
$('daylog-form').addEventListener('submit', e => {
  e.preventDefault();
  const text = $('daylog-input').value.trim();
  if (!text) return;
  $('daylog-input').value = '';
  sendDaylog(text);
});
$('daylog-input').addEventListener('keydown', e => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); $('daylog-form').requestSubmit(); }
});

/* ---------- export ---------- */

els.exportBtn.addEventListener('click', async () => {
  let entries;
  try {
    entries = await FoodAPI.listEntries();
  } catch {
    toast('Could not load meals to export. Check your connection.', 4000);
    return;
  }
  if (!entries.length) { toast('No meals to export yet'); return; }
  toast('Preparing export…', 15000);
  const out = [];
  for (const e of entries) {
    let image = null;
    if (e.imagePath) {
      try {
        image = await blobToDataUrl(await FoodAPI.downloadImage(e.imagePath));
      } catch { /* image missing — export metadata anyway */ }
    }
    out.push({
      id: e.id,
      timestamp: new Date(e.timestamp).toISOString(),
      meal: e.meal,
      tags: e.tags,
      note: e.note,
      analysis: e.analysis,
      image,
    });
  }
  const blob = new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `food-log-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  toast('Export downloaded');
});

/* ---------- Apple Health export ---------- */

const HEALTH_EXPORTED_KEY = 'foodlog:healthExported';

$('health-export-btn').addEventListener('click', async () => {
  let entries;
  try {
    entries = await FoodAPI.listEntries();
  } catch {
    toast('Could not load meals to export. Check your connection.', 4000);
    return;
  }
  const done = parseExported(localStorage.getItem(HEALTH_EXPORTED_KEY));
  let data = healthExport(entries, done);
  if (!data.samples.length) {
    if (!healthExport(entries).samples.length) { toast('No analysed meals to export yet'); return; }
    if (!confirm('Every meal has already been exported to Health. Export them all again? If you imported the last file, Health will count them twice.')) return;
    data = healthExport(entries);
  }
  const name = `food-log-health-${new Date().toISOString().slice(0, 10)}.json`;
  const file = new File([JSON.stringify(data, null, 2)], name, { type: 'application/json' });
  try {
    if (navigator.canShare?.({ files: [file] })) {
      await navigator.share({ files: [file], title: 'Food Logger → Apple Health' });
    } else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(file);
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    }
  } catch (err) {
    if (err?.name !== 'AbortError') { log.warn('health export share failed:', err?.message); toast('Could not share the export', 3000); }
    return;
  }
  const kept = rememberExported(done, data.samples, entries.map(e => e.id));
  try { localStorage.setItem(HEALTH_EXPORTED_KEY, JSON.stringify(kept)); } catch (err) { log.warn('could not save health export ids:', err.message); }
  toast(`${data.samples.length} meal${data.samples.length === 1 ? '' : 's'} exported for Apple Health`, 3000);
});

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

/* ---------- service worker ---------- */

// On local dev hosts the cache-first worker would keep serving Food Logger on
// that port after another app takes it over, and would hide local edits.
// Add ?sw=1 to the URL to test the worker locally anyway.
const isLocalHost = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)
  || location.hostname.endsWith('.localhost');
const swForced = new URLSearchParams(location.search).has('sw');

if ('serviceWorker' in navigator && isLocalHost && !swForced) {
  // Remove our worker and caches left by an earlier visit; leave other apps'
  // workers on this origin alone.
  const ourWorker = new URL('sw.js', location.href).href;
  navigator.serviceWorker.getRegistrations()
    .then(regs => Promise.all(regs
      .filter(r => [r.active, r.waiting, r.installing].some(w => w?.scriptURL === ourWorker))
      .map(r => r.unregister())))
    .then(() => caches.keys())
    .then(keys => Promise.all(keys.filter(k => k.startsWith('food-logger-')).map(k => caches.delete(k))))
    .then(() => log.info('service worker skipped on local host'))
    .catch(err => log.warn('could not remove old service worker:', err));
} else if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js')
      .then(reg => log.info('service worker registered, scope:', reg.scope))
      .catch(err => log.warn('SW registration failed:', err));
  });
}

/* ---------- signed-in setup ---------- */

const validDayKey = v => (/^\d{4}-\d{2}-\d{2}$/.test(v || '') ? v : null);
const validUsual = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function applyMetadata(meta) {
  goals = sanitizeGoals(meta?.goals);
  profile = meta?.profile || null;
  if (Array.isArray(meta?.goal_history) && meta.goal_history.length) goalHistory = meta.goal_history;
  gameSeenServer = meta?.game_seen || null;
  activityFrom = validDayKey(meta?.activity_from);
  flatFrom = validDayKey(meta?.flat_from);
  flatPromptSeen = Boolean(meta?.flat_prompt_seen);
  activityUsual = validUsual(meta?.activity_usual);
  cheatDays = Array.isArray(meta?.cheat_days)
    ? meta.cheat_days.filter(c => c && typeof c.day === 'string' && Number.isFinite(Number(c.at)))
    : [];
  skippedMeals = meta?.skipped_meals && typeof meta.skipped_meals === 'object' && !Array.isArray(meta.skipped_meals)
    ? Object.fromEntries(Object.entries(meta.skipped_meals).filter(([k, v]) => validDayKey(k) && Array.isArray(v)))
    : {};
}

// Keep the server's copy of this device's time zone current (the nightly
// review runs at 11 PM there), and review yesterday if the nightly run
// missed it.
let afterSignInDone = false;
async function afterSignIn() {
  if (afterSignInDone || !session) return;
  afterSignInDone = true;
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (tz && session.user?.user_metadata?.tz !== tz) {
    FoodAPI.saveTimeZone(tz).then(() => log.info('time zone saved:', tz))
      .catch(err => log.warn('could not save time zone:', err.message));
  }
  const yesterday = addDays(localDayKey(), -1);
  if (!entriesCache.some(e => localDayKey(e.timestamp) === yesterday)) return;
  try {
    const have = await FoodAPI.listReviews(yesterday, yesterday);
    if (have.has(yesterday)) return;
    log.info('catching up on review for', yesterday);
    await FoodAPI.requestReview(yesterday, 'catchup');
    if (currentTab === 'diary') renderDiary();
  } catch (err) {
    log.warn('catch-up review failed:', err.message);
  }
}

initCalc({
  getProfile: () => profile,
  getGoals: () => goals,
  hasActivity: () => activityRows.length > 0,
  getActivityUsual: () => activityUsual,
  goalHistoryWith,
  onSaved(meta) {
    applyMetadata(meta);
    refreshPlanEditor();
    refresh();
  },
});

initDiary({
  getEntries: () => entriesCache,
  getGoals: () => goals,
  daySummary,
  mealRow,
  getDayState: key => lastReplay?.days.get(key) || null,
});

initPlanner({
  getEntries: () => entriesCache,
  getGoals: () => goals,
  getProfile: () => profile,
  openCalc,
});

initOnboarding({
  goalHistoryWith,
  onSaved(meta) {
    applyMetadata(meta);
    refreshPlanEditor();
    refresh();
  },
  onSkipped: applyMetadata,
  // Where onboarding ends: the Diary, with the AI meal planner on top if asked.
  land(wantPlan) {
    setTab('diary');
    if (wantPlan) openPlanEditor('ai');
  },
});

// New accounts (no profile, never onboarded) get the first-run flow.
function maybeOnboard(user) {
  if (needsOnboarding(user?.user_metadata || {})) openOnboarding();
}

/* ---------- init ---------- */

async function init() {
  log.info('init — debug logs:', localStorage.getItem('foodlog:debug') === '1' ? 'on' : 'off (enable with ?debug=1)');
  if (!isConfigured()) {
    log.warn('Supabase not configured — showing setup screen');
    showView('setup');
    return;
  }
  session = await FoodAPI.getSession();
  FoodAPI.onAuthChange(s => {
    const wasSignedIn = !!session;
    session = s;
    applyMetadata(s?.user?.user_metadata);
    if (s && !wasSignedIn) {
      showView('app');
      maybeOnboard(s.user);
      refresh().then(afterSignIn);
    } else if (!s) {
      resetSignedOutUI();
      showView('auth');
      restoreAuthFormState();
    }
  });
  if (session) {
    applyMetadata(session.user?.user_metadata);
    showView('app');
    maybeOnboard(session.user);
    refresh().then(afterSignIn);
  } else {
    showView('auth');
    restoreAuthFormState();
  }
}

init();
