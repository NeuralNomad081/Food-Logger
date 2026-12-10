/*
 * Diary tab: a month calendar (calories and review score per day) and the
 * selected day's totals, AI review and meals.
 */
import { costTag } from './aicost.js';
import { FoodAPI } from './db.js';
import { createLogger } from './logger.js';
import { $, el, fmt, toast, localDayKey, dateFromKey, addDays } from './ui.js';

const log = createLogger('diary');

let ctx = null;
let month = null;          // Date: first day of the shown month
let selected = null;       // 'YYYY-MM-DD'
const reviews = new Map(); // day -> review row, for months viewed so far
const reviewing = new Set(); // days with a review request running
let renderSeq = 0;

function scoreClass(score) {
  if (score >= 8) return 'good';
  if (score >= 5) return 'ok';
  return 'low';
}

function byDay(entries) {
  const map = new Map();
  for (const e of entries) {
    const k = localDayKey(e.timestamp);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(e);
  }
  return map;
}

function measuredCalories(entries) {
  return entries.reduce((sum, e) => sum + (e.analysis?.status === 'done' ? Number(e.analysis.calories) || 0 : 0), 0);
}

// Always refetched: the nightly run may have added one since.
async function loadReviews() {
  const first = localDayKey(month);
  const last = localDayKey(new Date(month.getFullYear(), month.getMonth() + 1, 0));
  const map = await FoodAPI.listReviews(first, last);
  for (const [d, r] of map) reviews.set(d, r);
}

function dayTitle(key) {
  const today = localDayKey();
  const d = dateFromKey(key);
  const weekday = d.toLocaleDateString(undefined, { weekday: 'long' });
  const sameYear = d.getFullYear() === new Date().getFullYear();
  const date = d.toLocaleDateString(undefined, { day: 'numeric', month: 'long', ...(sameYear ? {} : { year: 'numeric' }) });
  if (key === today) return { title: 'Today', date: `${weekday} ${date}` };
  if (key === addDays(today, -1)) return { title: 'Yesterday', date: `${weekday} ${date}` };
  return { title: weekday, date };
}

function renderCalendar(days) {
  $('cal-title').textContent = month.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  const today = localDayKey();
  const grid = $('cal-grid');
  grid.innerHTML = '';
  const lead = (month.getDay() + 6) % 7; // Monday first
  for (let i = 0; i < lead; i++) grid.appendChild(el('span', 'cal-cell blank'));
  const count = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  for (let d = 1; d <= count; d++) {
    const key = localDayKey(new Date(month.getFullYear(), month.getMonth(), d));
    const entries = days.get(key) || [];
    const review = reviews.get(key);
    const kcal = measuredCalories(entries);
    const state = ctx.getDayState?.(key);
    const cell = el('button', `cal-cell${state ? ` st-${state}` : ''}`, [
      el('span', 'cal-num', String(d)),
      el('span', 'cal-kcal', entries.length ? (kcal >= 1000 ? `${(kcal / 1000).toFixed(1)}k` : fmt(kcal)) : ''),
      review ? el('span', `dot ${scoreClass(review.score)}`) : el('span', 'dot none'),
    ]);
    cell.type = 'button';
    cell.dataset.day = key;
    if (key === today) cell.classList.add('today');
    if (key === selected) cell.classList.add('selected');
    if (!entries.length) cell.classList.add('empty');
    if (key > today) cell.disabled = true;
    cell.setAttribute('aria-pressed', String(key === selected));
    cell.setAttribute('aria-label', [
      dateFromKey(key).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' }),
      entries.length ? `${fmt(kcal)} kcal` : 'nothing logged',
      review ? `score ${review.score} of 10` : null,
      { hit: 'goals hit', frozen: 'streak freeze used', miss: 'goals missed', unresolved: 'a meal needs fixing', cheat: 'cheat day' }[state],
    ].filter(Boolean).join(', '));
    grid.appendChild(cell);
  }
  // No browsing past the current month.
  const now = new Date();
  $('cal-next').disabled = month.getFullYear() === now.getFullYear() && month.getMonth() === now.getMonth();
}

function reviewCard(key, entries) {
  const review = reviews.get(key);
  const today = localDayKey();
  const card = el('section', 'review');
  card.setAttribute('aria-label', 'Day review');

  if (reviewing.has(key)) {
    card.append(el('p', 'review-working', 'Reviewing the day…'));
    return card;
  }
  if (!review) {
    if (!entries.length) return null;
    const isToday = key === today;
    card.classList.add('review-empty');
    card.append(
      el('p', 'muted', isToday
        ? 'Your day is reviewed and scored automatically at 11 PM.'
        : 'This day has no review yet.'),
      reviewButton(key, isToday ? 'Review my day so far' : 'Review this day'),
    );
    return card;
  }

  const cls = scoreClass(review.score);
  card.append(el('header', 'review-head', [
    el('div', `score ${cls}`, [el('span', 'score-num', String(review.score)), el('span', 'score-of', '/10')]),
    el('div', null, [el('p', 'review-label', 'Day score'), el('h3', 'review-headline', review.headline)]),
  ]));
  if (review.summary) card.appendChild(el('p', 'review-summary', review.summary));
  const list = (title, items, tag = 'ul') => items?.length
    ? [el('h4', 'review-sub', title), el(tag, 'review-list', items)]
    : [];
  card.append(
    ...list('What went well', review.went_well.map(t => el('li', null, t))),
    ...list('Suggested changes', review.suggestions.map(t => el('li', null, t))),
    ...list('To score 8 or more', review.improvements.map(i =>
      el('li', null, [el('strong', null, i.title), el('span', null, ` ${i.detail}`)])), 'ol'),
  );
  const when = new Date(review.created_at);
  const label = review.trigger === 'nightly' ? 'Nightly review' : 'Reviewed';
  const pending = review.totals?.uncounted
    ? ` · ${review.totals.uncounted} meal${review.totals.uncounted === 1 ? '' : 's'} weren't measured` : '';
  card.appendChild(el('footer', 'review-foot', [
    el('span', 'muted', `${label} ${when.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}${pending}`),
    reviewButton(key, 'Review again', true),
  ]));
  return card;
}

function reviewButton(key, label, quiet = false) {
  const b = el('button', quiet ? 'text-btn primary' : 'secondary-btn', [el('span', null, label), ' ', costTag('review')]);
  b.type = 'button';
  b.addEventListener('click', () => runReview(key));
  return b;
}

async function runReview(key) {
  if (reviewing.has(key)) return;
  reviewing.add(key);
  renderDay();
  try {
    const r = await FoodAPI.requestReview(key, 'manual');
    if (r.skipped) toast('Nothing logged that day to review.');
    else reviews.set(key, r);
  } catch (err) {
    log.error(err);
    toast(`Could not review: ${err.message}`, 4000);
  } finally {
    reviewing.delete(key);
    renderDiary();
  }
}

async function renderDay() {
  const seq = ++renderSeq;
  const section = $('diary-day');
  const entries = (byDay(ctx.getEntries()).get(selected) || []).slice().reverse(); // oldest first
  const t = dayTitle(selected);
  const nodes = [...ctx.daySummary({ ...t, key: selected, entries })];
  const card = reviewCard(selected, entries);
  if (card) nodes.push(card);
  if (!entries.length) nodes.push(el('p', 'muted diary-none', 'Nothing logged on this day.'));
  const list = el('ol', 'meals');
  nodes.push(list);
  section.replaceChildren(...nodes);

  if (!entries.length) return;
  const urls = await FoodAPI.signUrls(entries.map(e => e.thumbPath).filter(Boolean)).catch(() => new Map());
  if (seq !== renderSeq) return; // a newer render took over
  list.replaceChildren(...entries.map(e => ctx.mealRow(e, urls.get(e.thumbPath))));
}

export async function renderDiary() {
  if (!ctx) return;
  if (!month) month = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
  if (!selected) selected = localDayKey();
  const days = byDay(ctx.getEntries());
  renderCalendar(days);
  renderDay();
  try {
    await loadReviews();
    renderCalendar(days);
    renderDay();
  } catch (err) {
    log.warn('could not load reviews:', err.message);
  }
}

function shiftMonth(n) {
  month = new Date(month.getFullYear(), month.getMonth() + n, 1);
  renderDiary();
}

export function resetDiary() {
  month = null;
  selected = null;
  reviews.clear();
}

export function initDiary(context) {
  ctx = context;
  $('cal-prev').addEventListener('click', () => shiftMonth(-1));
  $('cal-next').addEventListener('click', () => shiftMonth(1));
  $('cal-grid').addEventListener('click', e => {
    const cell = e.target.closest('button[data-day]');
    if (!cell || cell.disabled) return;
    selected = cell.dataset.day;
    for (const c of $('cal-grid').querySelectorAll('.cal-cell.selected')) {
      c.classList.remove('selected');
      c.setAttribute('aria-pressed', 'false');
    }
    cell.classList.add('selected');
    cell.setAttribute('aria-pressed', 'true');
    renderDay();
    // On a phone the day details sit below the calendar.
    if (window.innerHeight < 900) $('diary-day').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
}
