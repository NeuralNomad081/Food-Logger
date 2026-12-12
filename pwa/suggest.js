/*
 * "What should I eat?" request handling for api/plan.js. Pure: no env, no I/O,
 * so tests can import it. Server-side only (the app shell never loads it).
 */
import { MAIN_SLOTS } from './budgets.js';
import { SLOT_LABEL } from './plans.js';
import { NUTRIENT_KEYS } from './nutrition.js';
import { fencedInline } from './api/_guard.js';

export const SUGGEST_MAX_COUNT = 4;
export const SUGGEST_MAX_AVOID = 12;
export const SUGGEST_AVOID_LEN = 80;
export const SUGGEST_MAX_CALORIES = 5000;

// Validate a suggest request body. -> { ok: true, value: { slot, budget, avoid, count } }
// or { ok: false, error }. `count` is rounded and clamped to 1-4 (3 when absent).
export function parseSuggest(body) {
  const slot = body?.slot;
  if (!MAIN_SLOTS.includes(slot)) return { ok: false, error: `slot must be one of ${MAIN_SLOTS.join(', ')}` };

  const budget = {};
  for (const k of NUTRIENT_KEYS) {
    const raw = body?.budget?.[k];
    const n = raw == null ? 0 : Number(raw);
    if (!Number.isFinite(n) || n < 0) return { ok: false, error: `budget.${k} must be a number of 0 or more` };
    budget[k] = n;
  }
  if (!(budget.calories > 0)) return { ok: false, error: 'budget.calories must be above 0' };
  if (budget.calories > SUGGEST_MAX_CALORIES) return { ok: false, error: `budget.calories must be ${SUGGEST_MAX_CALORIES} or less` };

  const rawAvoid = body?.avoid ?? [];
  if (!Array.isArray(rawAvoid) || rawAvoid.length > SUGGEST_MAX_AVOID
    || rawAvoid.some(a => typeof a !== 'string' || a.length > SUGGEST_AVOID_LEN)) {
    return { ok: false, error: `avoid must be up to ${SUGGEST_MAX_AVOID} names of ${SUGGEST_AVOID_LEN} characters or fewer` };
  }
  const avoid = rawAvoid.map(a => a.trim()).filter(Boolean);

  const n = Math.round(Number(body?.count));
  const count = Number.isFinite(n) ? Math.min(SUGGEST_MAX_COUNT, Math.max(1, n)) : 3;
  return { ok: true, value: { slot, budget, avoid, count } };
}

// The user prompt: what to write, the size, and what not to repeat.
// `contextLines` are the person/targets lines shared with the plan prompts.
export function suggestPrompt({ slot, budget, avoid, count }, contextLines = []) {
  const size = [`${Math.round(budget.calories)} kcal`];
  if (budget.protein_g > 0) size.push(`at least ${Math.round(budget.protein_g)} g protein`);
  if (budget.carbs_g > 0) size.push(`about ${Math.round(budget.carbs_g)} g carbs`);
  if (budget.fat_g > 0) size.push(`about ${Math.round(budget.fat_g)} g fat`);
  return [
    ...contextLines,
    `Write ${count} different ${slot} (${SLOT_LABEL[slot]}) meal${count > 1 ? 's' : ''} for one sitting, each sized to ${size.join(', ')}.`,
    `Return one day labelled "idea" holding all ${count} meals, each with "slot": "${slot}".`,
    avoid.length ? `Already suggested, don't repeat: ${fencedInline(avoid.join('; '), 1200)}` : null,
  ].filter(Boolean).join('\n');
}
