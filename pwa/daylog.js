/*
 * "Log my day": the user types everything they ate, the AI splits it into
 * meals and foods, and the app logs one entry per meal after the user
 * confirms a preview. Pure: no DOM, no I/O. The browser uses the limits and
 * mealTimes; api/daylog.js uses the rest to check what the AI returned.
 *
 * Guardrails against made-up data (checked server-side in verifyReply,
 * with the typo-tolerant matching in grounding.js):
 *   - every food carries "said", the user's own words for it. A food the
 *     user negated ("no sugar") is left out; one whose words can't be found
 *     is held back as "unconfirmed" and only logged if the user taps Add.
 *   - an amount counts as the user's only when "amount_said" is in their
 *     text, and a weight they typed ("250 ml") overrides the model's grams;
 *     anything else is marked as assumed and shown as such.
 *   - a brand is kept only when the user typed it, so a label is never
 *     looked up for a brand they didn't name.
 *   - a nutrient the user stated ("24 g protein") is kept only when that
 *     number appears in their text.
 *   - slots, counts, lengths and numbers are clamped.
 */
import { clampGrams, scaleFood, NUTRIENT_KEYS } from './nutrition.js';
import { analyzeText, grounded, sharesWord, brandGrounded, explicitGrams } from './grounding.js';

export const DAYLOG_SLOTS = ['breakfast', 'lunch', 'snack', 'dinner'];
export const DAYLOG_MAX_TURNS = 4;       // user messages in one chat
export const DAYLOG_MAX_TEXT = 1500;     // characters per message
export const DAYLOG_MAX_MESSAGES = 2 * DAYLOG_MAX_TURNS;
const MAX_MEALS = 8;
const MAX_FOODS = 15;
const MAX_QUESTIONS = 3;
const MAX_FOOD_KCAL = 4000;
const MAX_KCAL_PER_G = 9; // pure fat

// Default local time for each slot, as [hour, minute].
export const SLOT_TIME = { breakfast: [8, 30], lunch: [13, 30], snack: [17, 0], dinner: [20, 30] };

/* ---------- request ---------- */

// Validate a chat history: [{ role: 'user' | 'assistant', text }], ending
// with the user. -> { ok, value: { messages, turns } } or { ok: false, error }.
export function parseMessages(body) {
  const raw = body?.messages;
  if (!Array.isArray(raw) || !raw.length) return { ok: false, error: 'messages required' };
  if (raw.length > DAYLOG_MAX_MESSAGES) return { ok: false, error: 'This chat is too long. Start over.' };
  const messages = [];
  for (const m of raw) {
    if (m?.role !== 'user' && m?.role !== 'assistant') return { ok: false, error: 'bad message role' };
    if (typeof m.text !== 'string') return { ok: false, error: 'bad message text' };
    const text = m.text.trim();
    if (!text) continue;
    if (text.length > DAYLOG_MAX_TEXT) return { ok: false, error: `Keep each message under ${DAYLOG_MAX_TEXT} characters` };
    messages.push({ role: m.role, text });
  }
  if (messages.at(-1)?.role !== 'user') return { ok: false, error: 'The last message must be yours' };
  const turns = messages.filter(m => m.role === 'user').length;
  if (turns > DAYLOG_MAX_TURNS) return { ok: false, error: 'This chat is too long. Start over.' };
  return { ok: true, value: { messages, turns } };
}

/* ---------- checking the AI's reply ---------- */
// All matching lives in grounding.js: forgiving about typos and form, strict
// about numbers, negation and brands.

// Is span (said to be the user's words) in text? Thin wrapper for tests.
export function saidIn(span, text) {
  return grounded(span, analyzeText(text)).ok;
}

// Numbers the user typed ("24gms" → 24, "1.5 cups" → 1.5).
export function numbersIn(text) {
  return analyzeText(text).numbers;
}

// Does the food's name keep a word of what the user said? Stops a food
// being relabelled as something else ("said": "apples", "name": "biryani").
export const nameMatchesSaid = sharesWord;

const str = (v, max) => {
  const t = String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
  return t && t.toLowerCase() !== 'null' ? t : null;
};
const num = (x, max) => {
  const n = Number(x);
  return Number.isFinite(n) ? Math.min(max, Math.max(0, Math.round(n * 10) / 10)) : 0;
};

// One food from the model, cleaned and clamped, checked against the user's text.
function cleanFood(f, a) {
  const name = str(f?.name, 80);
  if (!name) return null;
  const said = str(f?.said, 120);
  const amountSaid = str(f?.amount_said, 60);
  const amount = amountSaid && grounded(amountSaid, a).ok ? 'user' : 'assumed';
  let grams = clampGrams(f?.grams);
  const item = {
    name,
    quantity: str(f?.quantity, 60) || '',
    grams,
    usda_query: str(f?.usda_query, 80),
    brand: (() => { const b = str(f?.brand, 80); return b && brandGrounded(b, a) ? b : null; })(),
    said,
    amount,
    units: unitsOf(f?.units),
  };
  for (const k of NUTRIENT_KEYS) item[k] = num(f?.[k], MAX_FOOD_KCAL);
  // A weight the user typed ("250 ml") wins over the model's grams; its
  // numbers are rescaled to match.
  const typed = amount === 'user' ? explicitGrams(amountSaid) : null;
  if (typed && typed !== grams) {
    const factor = grams ? typed / grams : null;
    grams = item.grams = clampGrams(typed);
    for (const k of NUTRIENT_KEYS) item[k] = factor ? Math.round(item[k] * factor * 10) / 10 : item[k];
    if (!/\d/.test(item.quantity)) item.quantity = amountSaid;
  }
  physicalLimits(item);
  // A stated number must be one the user actually typed.
  // (Checked after the limits: an impossible stated number is not kept.)
  item.stated = (Array.isArray(f?.stated) ? f.stated : [])
    .filter(k => NUTRIENT_KEYS.includes(k) && a.numbers.has(item[k]));
  // Where it stands: in the user's words, negated by them, or not found.
  const g = said ? grounded(said, a) : { ok: false, reason: 'unmatched' };
  const status = g.ok ? (sharesWord(name, said) ? 'ok' : 'unmatched') : g.reason === 'negated' ? 'negated' : 'unmatched';
  return { item, status };
}

// What a food can physically hold: protein, carbs and fat weigh no more
// than the food, and energy is at most 9 kcal per gram.
export function physicalLimits(item) {
  const g = Number(item.grams);
  if (!(g > 0)) return item;
  const macros = ['protein_g', 'carbs_g', 'fat_g'];
  const total = macros.reduce((s, k) => s + item[k], 0);
  if (total > g) for (const k of macros) item[k] = Math.round(item[k] * g / total * 10) / 10;
  if (item.calories > g * MAX_KCAL_PER_G) item.calories = Math.round(g * MAX_KCAL_PER_G);
  return item;
}

/*
 * Check the model's JSON against what the user typed (userText: all their
 * messages joined). -> { questions, meals, unconfirmed, leftOut, assumptions }
 *   meals        [{ slot, title, items }] grounded in the user's words
 *   unconfirmed  [{ slot, item }] foods the matcher could not place: shown
 *                to the user to add with one tap, never logged on their own
 *   leftOut      [{ slot, item, reason: 'negated' }] foods under a negation in the
 *                user's text ("no sugar"): also only logged if the user adds them
 * items are ready for _lookup.js, plus { said, amount: 'user' | 'assumed', units, stated }.
 * With final, questions are dropped: the model had its last chance to ask.
 */
export function verifyReply(parsed, userText, { final = false } = {}) {
  const a = analyzeText(userText);
  const meals = [];
  const unconfirmed = [];
  const leftOut = [];
  for (const m of (Array.isArray(parsed?.meals) ? parsed.meals : []).slice(0, MAX_MEALS)) {
    const slot = DAYLOG_SLOTS.includes(m?.slot) ? m.slot : 'snack';
    const items = [];
    for (const f of (Array.isArray(m?.foods) ? m.foods : []).slice(0, MAX_FOODS)) {
      const c = cleanFood(f, a);
      if (!c) continue;
      if (c.status === 'ok') items.push(c.item);
      else if (c.status === 'negated') { if (leftOut.length < MAX_FOODS) leftOut.push({ slot, item: c.item, reason: 'negated' }); }
      else if (unconfirmed.length < MAX_FOODS) unconfirmed.push({ slot, item: c.item });
    }
    if (items.length) meals.push({ slot, title: str(m?.title, 60) || '', items });
  }
  const questions = final ? [] : (Array.isArray(parsed?.questions) ? parsed.questions : [])
    .map(q => str(q, 200)).filter(Boolean).slice(0, MAX_QUESTIONS);
  const assumptions = (Array.isArray(parsed?.assumptions) ? parsed.assumptions : [])
    .map(x => str(x, 160)).filter(Boolean).slice(0, 10);
  return { questions, meals, unconfirmed, leftOut, assumptions };
}

// Count of packaged units (bars, scoops, bottles…), 0.25-20, else null.
function unitsOf(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0.25 && n <= 20 ? Math.round(n * 4) / 4 : null;
}

/*
 * After the database lookup: a branded product with a label serving size
 * takes its grams from the label (serving × units) when the amount was
 * given in units ("2 scoops") or not given at all, instead of the AI's guess.
 */
export function applyServing(food, item) {
  const serving = Number(food?.serving_g);
  if (food?.source !== 'off' || !food.per100 || !(serving > 0)) return food;
  if (!item.units && item.amount !== 'assumed') return food;
  const n = item.units || 1;
  const grams = Math.round(serving * n * 10) / 10;
  const out = scaleFood(food, grams);
  return { ...out, quantity: `${n} label serving${n === 1 ? '' : 's'} (${grams} g)`, serving_from: 'label' };
}

/*
 * After the database lookup: put back the nutrients the user stated and keep
 * per100 in step, so a later grams edit scales from the user's numbers.
 */
export function applyStated(food, item) {
  const out = { ...food, said: item.said, amount: item.amount };
  if (!item.stated?.length) return out;
  out.stated = item.stated;
  const g = Number(out.grams) || null;
  if (out.per100 && g) out.per100 = { ...out.per100 };
  for (const k of item.stated) {
    out[k] = item[k];
    if (out.per100 && g) out.per100[k] = Math.round(item[k] * 1000 / g) / 10;
  }
  return out;
}

/* ---------- logging ---------- */

/*
 * Timestamps (ms) for meals on dayKey ('YYYY-MM-DD', device time), in the
 * order given: each slot's usual time, always later than the meal before,
 * and never in the future when the day is today.
 */
export function mealTimes(dayKey, slots, now = Date.now()) {
  const [y, mo, d] = dayKey.split('-').map(Number);
  const out = [];
  for (const slot of slots) {
    const [h, mi] = SLOT_TIME[slot] || SLOT_TIME.snack;
    let t = new Date(y, mo - 1, d, h, mi).getTime();
    if (out.length && t <= out.at(-1)) t = out.at(-1) + 30 * 60_000;
    out.push(t);
  }
  // Pull anything past `now` back, keeping the order one minute apart.
  for (let i = out.length - 1; i >= 0; i--) {
    const cap = i === out.length - 1 ? now : out[i + 1] - 60_000;
    if (out[i] > cap) out[i] = cap;
  }
  return out;
}

// One line per meal for the chat history, so the model can revise its own
// preview when the user sends a correction.
export function previewText(meals) {
  return meals.map(m => `${m.slot}: ${m.foods.map(f => `${f.name} ${f.quantity || ''}`.trim()).join(', ')}`).join('\n');
}
