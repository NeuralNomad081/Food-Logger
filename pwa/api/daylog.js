/*
 * POST /api/daylog  { messages: [{ role: 'user' | 'assistant', text }] }
 * Auth: Supabase user JWT in Authorization: Bearer <token>.
 *
 * The "Log my day" chat. The AI reads what the user ate and either asks up
 * to 3 follow-up questions -> { questions }, or splits it into meals in the
 * order written -> { meals: [{ slot, title, foods, calories, protein_g, carbs_g, fat_g }],
 *   unconfirmed: [{ slot, food }], leftOut: [{ name, reason }], assumptions }.
 * unconfirmed foods couldn't be matched to the user's words: the app shows
 * them with an Add button and never logs them on its own.
 * Foods are looked up in public.foods like photo estimates (_lookup.js).
 *
 * Nothing is saved here: the app shows a preview and creates the entries
 * (RLS) only when the user confirms. Guardrails are in ../daylog.js
 * (verifyReply) and ./_guard.js.
 *
 * Credits: one per preview. A reply that only asks questions is refunded.
 */
import { sumFoods } from '../nutrition.js';
import { parseMessages, verifyReply, applyStated, applyServing, DAYLOG_MAX_TURNS } from '../daylog.js';
import { lookupFoods } from './_lookup.js';
import { GUARD_RULE, fenced } from './_guard.js';
import { newRid, makeLogger, missingEnv, serviceClient, verifyUser, groqJSON } from './_shared.js';
import { chargeCredit, noCredits } from './_credits.js';

const SYSTEM = `You turn a person's own description of what they ate into a food diary. You only log what they said they ate.
${GUARD_RULE}
Respond with ONLY a JSON object, exactly:
{"questions": ["string"],
 "meals": [{"slot": "breakfast" | "lunch" | "snack" | "dinner", "title": "short meal name",
   "foods": [{"name": "string", "said": "string", "amount_said": "string or null", "quantity": "string", "grams": number, "units": number or null, "usda_query": "string", "brand": "string or null", "stated": ["calories" | "protein_g" | "carbs_g" | "fat_g"], "calories": number, "protein_g": number, "carbs_g": number, "fat_g": number}]}],
 "assumptions": ["string"]}

How to read the text:
- People type fast. Expect typos, merged or split words, phonetic and regional spellings, Hindi or Hinglish food names, missing punctuation, shorthand and run-on sentences. Read for what they meant, as a nutritionist would.
- The whole conversation is one diary for one day. Later messages refine earlier ones: a correction changes only what it mentions and everything else stays as before. Answers to your questions fill in what you asked.
- Meals go in the order they were described. Slot by time of day or by the person's own label: the morning meal is breakfast, midday lunch, evening or night dinner; anything else (pre/post-workout, tea-time, in between) is snack.

What to log:
- Only foods and drinks the person said they had. Never add anything they did not mention, and leave out anything they said they did not have ("no", "without", "-free").
- One entry per distinct food. A mixed drink or dish they describe by its parts (a shake, a smoothie, a thali) is listed part by part.
- "said": the person's own words for the food, copied from their text as they typed it, typos and all.
- "name": the food's proper common name. When it differs from their words (a translation, a correction of spelling), keep one of their words in it, e.g. in brackets.
- "brand": only when they name one, in the brand's usual spelling; else null. Put the product type, variant and flavour in "name".

Amounts:
- When they give an amount, use exactly that and copy their words for it into "amount_said". Otherwise "amount_said" is null: use one standard single serving (packaged products: one pack or labelled serving), say it in "quantity" with grams, and add one short line to "assumptions".
- "grams" is the edible weight; drinks in ml count as grams. For a count of whole items use the standard medium-size unit weight from food-composition references (USDA FoodData Central or IFCT portion data).
- "units": how many packaged or countable units the amount is (bars, scoops, sachets, bottles, packs, pieces, fruits); null when it is in grams, ml, cups, glasses or bowls.
- "usda_query": the food USDA FoodData Central style, main noun first with the preparation.
- If they give a nutrient value for a food ("24 g protein"), use their number for it and list its key in "stated"; otherwise "stated" is []. Other numbers are your estimate for the portion.

Questions:
- Ask ONLY when you cannot log something sensibly: a food you cannot identify even allowing for typos, or meals you cannot tell apart. Never ask about amounts a standard serving covers, cooking oil, or brands. At most 3 short questions; when you ask, "meals" is [].
- If the text describes no food at all, return {"questions": ["What did you eat today?"], "meals": [], "assumptions": []}.`;

const FINAL = 'This is the last turn: do not ask any questions. Log everything using sensible typical servings and list your assumptions.';

export default async function handler(req, res) {
  const rid = newRid();
  const log = makeLogger(rid, 'daylog');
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

  const parsed = parseMessages(req.body);
  if (!parsed.ok) return fail(400, parsed.error);
  const { messages, turns } = parsed.value;
  const final = turns >= DAYLOG_MAX_TURNS;
  // Only the user's own words count when checking the reply: assistant turns
  // come back from the client and could have been edited.
  const userText = messages.filter(m => m.role === 'user').map(m => m.text).join('\n');
  log.info('request', { user: user.id.slice(0, 8), turns, chars: userText.length });

  let credit;
  try {
    credit = await chargeCredit(supabase, user, res, log);
  } catch (err) {
    return fail(500, 'Could not check AI credits', { detail: err.message });
  }
  if (!credit.ok) return noCredits(res, rid);
  const failAI = async (status, error, meta) => { await credit.refund(); return fail(status, error, meta); };

  const prompt = [
    'The conversation so far (the person is the "user"; "you" are the diary assistant):',
    ...messages.map(m => (m.role === 'user' ? fenced('user', m.text) : fenced('you', m.text, 1500))),
    final ? FINAL : null,
  ].filter(Boolean).join('\n\n');

  let reply;
  try {
    const { data } = await groqJSON({ system: SYSTEM, user: prompt, maxTokens: 3000, temperature: 0.1, log });
    reply = verifyReply(data, userText, { final });
  } catch (err) {
    return failAI(502, 'Could not read your meals, try again', { detail: err.message });
  }
  if (reply.unconfirmed.length || reply.leftOut.length) {
    log.info('held back', { unconfirmed: reply.unconfirmed.length, left_out: reply.leftOut.length });
  }

  if (reply.questions.length) {
    await credit.refund();
    log.info('questions', { count: reply.questions.length });
    return res.status(200).json({ questions: reply.questions });
  }
  if (!reply.meals.length && !reply.unconfirmed.length && !reply.leftOut.length) {
    return failAI(422, 'I could not find any food in that. Try listing each meal and what was in it.');
  }

  try {
    const meals = await Promise.all(reply.meals.map(async m => {
      const looked = await lookupFoods(supabase, m.items, [], log, { liveOff: true });
      const foods = looked.map((f, i) => applyStated(applyServing(f, m.items[i]), m.items[i]));
      return { slot: m.slot, title: m.title, foods, ...sumFoods(foods) };
    }));
    // Looked up too, so a tap on Add logs real numbers; no live search, as
    // their brand (if any) wasn't grounded.
    const heldBack = [...reply.unconfirmed, ...reply.leftOut];
    const held = heldBack.map(u => u.item);
    const heldFoods = (await lookupFoods(supabase, held, [], log)).map((f, i) => applyStated(applyServing(f, held[i]), held[i]));
    const offer = (u, i) => ({ slot: u.slot, food: heldFoods[i] });
    const unconfirmed = reply.unconfirmed.map(offer);
    const leftOut = reply.leftOut.map((u, i) => offer(u, reply.unconfirmed.length + i));
    log.info('done', { meals: meals.length, foods: meals.reduce((n, m) => n + m.foods.length, 0) });
    return res.status(200).json({ meals, unconfirmed, leftOut, assumptions: reply.assumptions });
  } catch (err) {
    return failAI(500, 'Could not look up your foods, try again', { detail: err.message });
  }
}
