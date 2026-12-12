/*
 * POST /api/plan
 * Auth: Supabase user JWT in Authorization: Bearer <token>.
 *
 *   { action: 'generate', days: 1-7, notes? }
 *     AI writes a meal plan for the user's goals and profile.
 *   { action: 'estimate', days: [{ label, meals: [{ slot, text }] }] }
 *     AI turns a plan the user typed into foods with portions and macros.
 *   { action: 'suggest', slot, budget, avoid?, count? }
 *     AI meal ideas for one main meal, sized to the slot budget. Returns { ideas }.
 *
 * Returns { days } (or { ideas } for suggest) in the plans.js shape. Nothing is saved here: the app
 * shows the plan and saves it to meal_plans (RLS) when the user keeps it.
 */
import { describeProfile } from '../goals.js';
import { normalizeDays, stripOff, betterFit, fitDayToTarget, dayTotalsOf, retryPrompt, SLOTS, SLOT_LABEL, WEEKDAYS, MAX_DAYS } from '../plans.js';
import { parseSuggest, suggestPrompt } from '../suggest.js';
import { newRid, makeLogger, missingEnv, serviceClient, verifyUser, groqJSON } from './_shared.js';
import { chargeCredit, noCredits } from './_credits.js';
import { GUARD_RULE, fenced } from './_guard.js';

const SHAPE = `Respond with ONLY a JSON object, exactly:
{"days": [{"label": "string", "meals": [{"slot": "breakfast" | "lunch" | "snack" | "dinner", "name": "dish or meal name", "items": [{"name": "food", "quantity": "household measure and grams, e.g. 1 katori (150 g)", "calories": number, "protein_g": number, "carbs_g": number, "fat_g": number}]}]}]}
Numbers are for the stated quantity. Use realistic values from food-composition data (IFCT/INDB for Indian foods, USDA otherwise).
${GUARD_RULE}`;

const DIET_RULE = `- Strictly follow the diet preference (vegetarian: no meat, fish or egg; eggetarian: eggs allowed; vegan: no dairy, egg or honey; jain: also no onion, garlic or root vegetables) and avoid anything listed as avoided or allergic.`;
const CUISINE_RULE = `- Use the preferred cuisine, everyday ingredients and simple home cooking; vary meals across days.`;

const GENERATE = `You are a registered dietitian writing a practical home meal plan.
Rules:
- Hit the daily targets. Each day must total exactly the calorie target; protein at or above target; carbs and fat close.
${DIET_RULE}
${CUISINE_RULE}
- Include vegetables or fruit in most meals and enough fibre; spread protein across meals.
- 3 main meals plus 1-2 snacks unless the notes say otherwise.
${SHAPE}`;

const SUGGEST = `You are a registered dietitian suggesting what one person could eat for their next meal.
Rules:
- Each meal must total the calorie budget you are given; protein at or above its target when one is given.
${DIET_RULE}
${CUISINE_RULE}
- Make the meals clearly different from each other (different main food), each a single sitting.
${SHAPE}`;

const ESTIMATE = `You are a dietitian converting a meal plan someone typed into structured foods.
Rules:
- Keep their foods and meals; do not add or replace anything.
- Split each meal into its separate foods. Where no amount is given, assume a typical single adult portion and say so in "quantity".
- Keep each day's label and each meal's slot as given.
${SHAPE}`;

function targetsLine(goals) {
  const g = goals || {};
  if (!g.calories) return 'No targets set: plan for a balanced maintenance diet for this person.';
  return `${g.calories} kcal, protein ${g.protein_g ?? '?'} g, carbs ${g.carbs_g ?? '?'} g, fat ${g.fat_g ?? '?'} g`
    + (g.fiber_g ? `, fibre ${g.fiber_g} g` : '');
}

export default async function handler(req, res) {
  const rid = newRid();
  const log = makeLogger(rid, 'plan');
  const fail = (status, error, meta) => {
    log.error('request failed', { status, error, ...meta });
    return res.status(status).json({ error, requestId: rid });
  };

  if (req.method !== 'POST') return fail(405, 'Method not allowed');
  const missing = missingEnv();
  if (missing.length) return fail(500, 'Server not configured (missing env vars)', { missing });

  const supabase = serviceClient();
  const user = await verifyUser(supabase, req);
  if (!user) return fail(401, 'Invalid auth token');
  const meta = user.user_metadata || {};
  const action = req.body?.action;
  log.info('request', { user: user.id.slice(0, 8), action });

  let system, prompt, maxTokens, suggest, contextLines = [];
  if (action === 'generate') {
    const n = Math.min(MAX_DAYS, Math.max(1, Math.round(Number(req.body?.days)) || 1));
    const labels = n === 7 ? WEEKDAYS : Array.from({ length: n }, (_, i) => `Day ${i + 1}`);
    system = GENERATE;
    contextLines = [
      fenced('Person', describeProfile(meta.profile), 600),
      `Daily targets: ${targetsLine(meta.goals)}`,
      req.body?.notes ? fenced('Their notes', req.body.notes, 500) : null,
    ].filter(Boolean);
    prompt = [
      ...contextLines.slice(0, 2),
      `Write ${n} day${n > 1 ? 's' : ''}, labelled: ${labels.join(', ')}.`,
      ...contextLines.slice(2),
    ].join('\n');
    maxTokens = 1800 * n + 500;
  } else if (action === 'estimate') {
    const days = (Array.isArray(req.body?.days) ? req.body.days : []).slice(0, MAX_DAYS);
    const text = days.map((d, i) => {
      const meals = (Array.isArray(d?.meals) ? d.meals : [])
        .filter(m => SLOTS.includes(m?.slot) && String(m?.text ?? '').trim())
        .map(m => `  ${m.slot} (${SLOT_LABEL[m.slot]}): ${String(m.text).slice(0, 600)}`);
      return meals.length ? `${String(d?.label || `Day ${i + 1}`).slice(0, 40)}:\n${meals.join('\n')}` : null;
    }).filter(Boolean);
    if (!text.length) return fail(400, 'Write at least one meal');
    system = ESTIMATE;
    prompt = `${fenced('Person', describeProfile(meta.profile), 600)}\n\n${fenced('Their plan', text.join('\n\n'), 4500 * text.length)}`;
    maxTokens = 1500 * text.length + 500;
  } else if (action === 'suggest') {
    const parsed = parseSuggest(req.body);
    if (!parsed.ok) return fail(400, parsed.error);
    suggest = parsed.value;
    system = SUGGEST;
    prompt = suggestPrompt(suggest, [
      fenced('Person', describeProfile(meta.profile), 600),
      `Daily targets: ${targetsLine(meta.goals)}`,
    ]);
    maxTokens = 900 * suggest.count + 300;
  } else {
    return fail(400, "action must be 'generate', 'estimate' or 'suggest'");
  }

  // One credit per request, whatever retries it takes; refunded on any failure.
  let credit;
  try {
    credit = await chargeCredit(supabase, user, res, log);
  } catch (err) {
    return fail(500, 'Could not check AI credits', { detail: err.message });
  }
  if (!credit.ok) return noCredits(res, rid);
  const failAI = async (status, error, meta) => { await credit.refund(); return fail(status, error, meta); };

  try {
    const { data } = await groqJSON({ system, user: prompt, maxTokens, temperature: action === 'generate' ? 0.6 : action === 'suggest' ? 0.8 : 0.2, log });
    if (action === 'suggest') {
      // One-meal days fitted to the slot budget. A miss is kept (with `off`):
      // a second call would cost more latency than it is worth here.
      const target = { calories: suggest.budget.calories, protein_g: suggest.budget.protein_g || undefined };
      const ideas = stripOff(normalizeDays(data.days)).flatMap(d => d.meals).slice(0, suggest.count).map(m => {
        const fit = fitDayToTarget({ label: 'idea', meals: [{ ...m, slot: suggest.slot }] }, target);
        return fit.off ? { ...fit.day.meals[0], off: fit.off } : fit.day.meals[0];
      });
      log.info('done', { slot: suggest.slot, count: suggest.count, returned: ideas.length });
      if (!ideas.length) return failAI(502, 'The AI returned no ideas, try again');
      return res.status(200).json({ ideas });
    }
    let days = stripOff(normalizeDays(data.days));
    if (!days.length) return failAI(502, 'The AI returned an empty plan, try again');
    if (action === 'generate' && meta.goals?.calories) {
      const target = { calories: meta.goals.calories, protein_g: meta.goals.protein_g };
      let fits = days.map(d => fitDayToTarget(d, target));
      const missed = fits.map((f, i) => (f.needsRetry ? i : -1)).filter(i => i >= 0);
      let retried = 0;
      if (missed.length) {
        try {
          const again = await groqJSON({
            system,
            user: retryPrompt(missed.map(i => ({ label: days[i].label, ...dayTotalsOf(days[i]) })), target,
              [...contextLines, 'These days missed the targets. Rewrite only them, same labels:']),
            maxTokens: 1800 * missed.length + 500, temperature: 0.4, log,
          });
          const redone = stripOff(normalizeDays(again.data.days));
          for (const i of missed) {
            const r = redone.find(d => d.label === days[i].label);
            if (!r) continue;
            fits[i] = betterFit(fits[i], fitDayToTarget(r, target));
            retried++;
          }
        } catch (err) {
          log.warn('retry failed', { detail: err.message });
        }
      }
      days = fits.map(f => (f.off ? { ...f.day, off: f.off } : f.day));
      log.info('fit', { fitted: fits.length, retried, off: fits.filter(f => f.off).length });
    }
    log.info('done', { days: days.length });
    return res.status(200).json({ days });
  } catch (err) {
    return failAI(502, 'Could not build the plan, try again', { detail: err.message });
  }
}
