/*
 * POST /api/daylog  { messages: [{ role: 'user' | 'assistant', text }] }
 * Auth: Supabase user JWT in Authorization: Bearer <token>.
 *
 * The "Log my day" chat. The AI reads what the user ate and either asks up
 * to 3 follow-up questions -> { questions }, or splits it into meals in the
 * order written -> { meals: [{ slot, title, foods, calories, protein_g, carbs_g, fat_g }], assumptions, dropped }.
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
Rules:
- Log ONLY foods the person wrote. Never add anything they did not mention (no oil, sugar, sides or garnish), and respect "no ..." / "without ...".
- "said" is the exact words the person used for that food, copied from their text, typos included (e.g. "seed in purple grapes"). "name" is the food's proper common name and must reuse at least one of those words.
- Keep meals in the order the person wrote them. Slots: the morning meal is breakfast, midday lunch, the evening or night meal dinner; anything else (pre/post-workout, tea-time, between meals) is snack.
- Read obvious typos and shorthand sensibly ("share" with milk and protein powder is a shake; "seed in" grapes means seedless). List each distinct food separately; for a shake or smoothie list each ingredient.
- Amounts: when the person gives an amount, use exactly that amount and copy their words for it into "amount_said". When they give none, set "amount_said" to null and use one typical single serving (packaged products: one pack or one labelled serving, e.g. 1 bar, 1 scoop); say which in "quantity" with grams, e.g. "1 scoop (32 g)", and add one short line to "assumptions".
- "grams" is the edible weight; drinks in ml count as grams. For a count of whole items use a typical medium size each (apple 180 g, banana 120 g, orange 150 g, egg 50 g, roti 40 g, grape 5 g), not a small one.
- A correction from the person replaces what it corrects and keeps everything else from before (a correction about milk leaves the apples in).
- "units" is how many packaged units the amount is: bars, scoops, sachets, bottles, packs, pieces (2 scoops → 2; no amount given → 1). Use null when the amount is in grams, ml, cups, glasses or bowls.
- "brand": Indian brands are common (Amul, MuscleBlaze, SuperYou, Yoga Bar, Mother Dairy, Epigamia, Haldiram's, Britannia, Parle, Nestlé). Write the brand's usual spelling ("super you" → "SuperYou") and give "name" as the product type with any variant or flavour the person said ("Fermented yeast protein, chocolate").
- "usda_query" describes the food USDA FoodData Central style, main noun first with the preparation ("Milk, reduced fat" or "Apples, raw, with skin"). "brand" only when the person names a brand, else null.
- If the person gives a nutrient value for a food ("24 g protein"), use their number for that food and list its key in "stated"; otherwise "stated" is []. Other numbers are your own estimate for the portion.
- Ask a question ONLY when you cannot log something sensibly: a food you cannot identify, or a meal you cannot tell apart. Never ask about amounts a typical serving covers, about cooking oil, or about brands. At most 3 short questions; when you ask, "meals" is [].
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
  if (reply.dropped.length) log.warn('foods dropped', { count: reply.dropped.length });

  if (reply.questions.length) {
    await credit.refund();
    log.info('questions', { count: reply.questions.length });
    return res.status(200).json({ questions: reply.questions, dropped: reply.dropped });
  }
  if (!reply.meals.length) {
    return failAI(422, 'I could not find any food in that. Try listing each meal and what was in it.');
  }

  try {
    const meals = await Promise.all(reply.meals.map(async m => {
      const looked = await lookupFoods(supabase, m.items, [], log, { liveOff: true });
      const foods = looked.map((f, i) => applyStated(applyServing(f, m.items[i]), m.items[i]));
      return { slot: m.slot, title: m.title, foods, ...sumFoods(foods) };
    }));
    log.info('done', { meals: meals.length, foods: meals.reduce((n, m) => n + m.foods.length, 0) });
    return res.status(200).json({ meals, assumptions: reply.assumptions, dropped: reply.dropped });
  } catch (err) {
    return failAI(500, 'Could not look up your foods, try again', { detail: err.message });
  }
}
