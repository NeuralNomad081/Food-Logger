/*
 * "Log my day": the user types everything they ate, the AI splits it into
 * meals and foods, and the app logs one entry per meal after the user
 * confirms a preview. Pure: no DOM, no I/O. The browser uses the limits and
 * mealTimes; api/daylog.js uses the rest to check what the AI returned.
 *
 * Guardrails against made-up data (checked server-side in verifyReply):
 *   - every food carries "said", the user's own words for it; a food whose
 *     words are not in what the user typed, or that the user negated
 *     ("no sugar"), is dropped and reported back.
 *   - an amount counts as the user's only when "amount_said" is in their
 *     text; anything else is marked as assumed and shown as such.
 *   - a brand is kept only when the user typed it (spacing aside:
 *     "super you" = SuperYou), so a label is never looked up for a brand
 *     they didn't name.
 *   - a nutrient the user stated ("24 g protein") is kept only when that
 *     number appears in their text.
 *   - slots, counts, lengths and numbers are clamped.
 */
import { clampGrams, scaleFood, NUTRIENT_KEYS } from './nutrition.js';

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

// Lowercase words and numbers only, single-spaced, padded for whole-word search.
export function normWords(s) {
  return ` ${String(s ?? '').toLowerCase().replace(/(?<!\d)\.|\.(?!\d)/g, ' ').replace(/[^a-z0-9.]+/g, ' ').trim().replace(/\s+/g, ' ')} `;
}

const NEGATIONS = new Set(['no', 'without', 'zero', 'nil', 'skip', 'skipped', 'minus', 'not', 'except']);
const FILLERS = new Set(['any', 'added', 'extra', 'the', 'a']);

// Words that join a phrase but don't name food or amount.
const LINKS = new Set(['with', 'and', 'of', 'in', 'on', 'for', 'some', 'my', 'had', 'ate', 'eat', 'the', 'a', 'an']);
const tokensOf = s => normWords(s).trim().split(' ').filter(Boolean);

// Same word, allowing plurals and small endings (skin/skins, apple/apples,
// protien/protein is NOT the same). Numbers must match exactly.
export function sameWord(a, b) {
  if (a === b) return true;
  if (/\d/.test(a) || /\d/.test(b)) return false;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (long === `${short}s` || long === `${short}es`) return true;
  return short.length >= 4 && long.startsWith(short) && long.length - short.length <= 2;
}

// Is the word at index i of toks negated ("no sugar", "without any sugar")?
function negatedAt(toks, i) {
  const w1 = toks[i - 1], w2 = toks[i - 2];
  return NEGATIONS.has(w1) || (FILLERS.has(w1) && NEGATIONS.has(w2));
}

/*
 * Are these the user's own words? Either the phrase appears (word by word,
 * plurals allowed: "apples with skin" ~ "apples with skins"), or every
 * meaningful word of it appears somewhere in their messages ("apples" in one,
 * "skins" in a correction). Negated words ("no sugar") never count.
 */
export function saidIn(span, text) {
  const needle = tokensOf(span);
  if (!needle.length || needle.join('').length < 2) return false;
  if (needle.some(w => NEGATIONS.has(w))) return false; // "no sugar" is not sugar
  const hay = tokensOf(text);
  for (let i = 0; i + needle.length <= hay.length; i++) {
    if (needle.every((w, j) => sameWord(w, hay[i + j])) && !negatedAt(hay, i)) return true;
  }
  const content = needle.filter(w => !LINKS.has(w) && !NEGATIONS.has(w) && !FILLERS.has(w));
  return content.length > 0 && content.every(w =>
    hay.some((h, i) => sameWord(w, h) && !negatedAt(hay, i)));
}

// Numbers the user typed ("24gms" → 24, "1.5 cups" → 1.5).
export function numbersIn(text) {
  return new Set((String(text ?? '').match(/\d+(?:\.\d+)?/g) || []).map(Number));
}

const words = s => normWords(s).trim().split(' ').filter(w => w.length >= 3 && !/^\d/.test(w));
const related = (a, b) => a === b || (Math.min(a.length, b.length) >= 4 && (a.startsWith(b) || b.startsWith(a)));

// Does the food's name share a word with what the user said? Stops a food
// being relabelled as something else ("said": "apples", "name": "biryani").
export function nameMatchesSaid(name, said) {
  const s = words(said);
  return words(name).some(w => s.some(x => related(w, x)));
}

const str = (v, max) => {
  const t = String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
  return t && t.toLowerCase() !== 'null' ? t : null;
};
const num = (x, max) => {
  const n = Number(x);
  return Number.isFinite(n) ? Math.min(max, Math.max(0, Math.round(n * 10) / 10)) : 0;
};

/*
 * Check the model's JSON against what the user typed (userText: all their
 * messages joined). -> { questions, meals: [{ slot, title, items }], assumptions, dropped }
 * items are ready for _lookup.js, plus { said, amount: 'user' | 'assumed', stated }.
 * With final, questions are dropped: the model had its last chance to ask.
 */
export function verifyReply(parsed, userText, { final = false } = {}) {
  const numbers = numbersIn(userText);
  const squashed = normWords(userText).replace(/ /g, '');
  const dropped = [];
  const meals = [];
  for (const m of (Array.isArray(parsed?.meals) ? parsed.meals : []).slice(0, MAX_MEALS)) {
    const slot = DAYLOG_SLOTS.includes(m?.slot) ? m.slot : 'snack';
    const items = [];
    for (const f of (Array.isArray(m?.foods) ? m.foods : []).slice(0, MAX_FOODS)) {
      const name = str(f?.name, 80);
      const said = str(f?.said, 120);
      if (!name) continue;
      if (!said || !saidIn(said, userText) || !nameMatchesSaid(name, said)) {
        dropped.push(name);
        continue;
      }
      const amountSaid = str(f?.amount_said, 60);
      const amount = amountSaid && saidIn(amountSaid, userText) ? 'user' : 'assumed';
      const grams = clampGrams(f?.grams);
      const item = {
        name,
        quantity: str(f?.quantity, 60) || '',
        grams,
        usda_query: str(f?.usda_query, 80),
        brand: brandSaid(str(f?.brand, 80), squashed),
        said,
        amount,
        units: unitsOf(f?.units),
      };
      for (const k of NUTRIENT_KEYS) item[k] = num(f?.[k], MAX_FOOD_KCAL);
      if (grams && item.calories > grams * MAX_KCAL_PER_G) item.calories = Math.round(grams * MAX_KCAL_PER_G);
      // A stated number must be one the user actually typed.
      item.stated = (Array.isArray(f?.stated) ? f.stated : [])
        .filter(k => NUTRIENT_KEYS.includes(k) && numbers.has(item[k]));
      items.push(item);
    }
    if (items.length) meals.push({ slot, title: str(m?.title, 60) || '', items });
  }
  const questions = final ? [] : (Array.isArray(parsed?.questions) ? parsed.questions : [])
    .map(q => str(q, 200)).filter(Boolean).slice(0, MAX_QUESTIONS);
  const assumptions = (Array.isArray(parsed?.assumptions) ? parsed.assumptions : [])
    .map(a => str(a, 160)).filter(Boolean).slice(0, 10);
  return { questions, meals, assumptions, dropped };
}

// The brand, if the user typed it; else null.
function brandSaid(brand, squashedText) {
  const b = normWords(brand).replace(/ /g, '');
  return b.length >= 2 && squashedText.includes(b) ? brand : null;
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
