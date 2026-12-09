# Flat daily target, exact meal plans and next-meal guidance

Date: 2026-12-09. Status: draft, awaiting approval (builder check done).

Supersedes the "Daily targets" part of
[2026-12-09-activity-targets-cheat-days-design.md](2026-12-09-activity-targets-cheat-days-design.md)
(training no longer moves the calorie target). Tokens, the cheat bank's 14-day
window and 50 % cap, and the streak rules from that spec stay.

## Intent

The owner ends days off target mostly because **they don't know what to eat
to close the gap**. They also realised that eating back workout calories
defeats the point of training while losing fat: they want every workout to
widen the deficit, and to be rewarded for it through bigger cheat days
instead of bigger daily meals.

So:

1. **One flat daily target.** Workouts never raise what you eat that day.
   Every session's burn goes into the cheat bank. The Today gauge shows the
   burn as its own coloured layer next to the eaten arc.
2. **Meal plans that hit the target exactly**, not "within 5 %".
3. **Per-meal budgets** (breakfast, lunch, snacks, dinner) on Today, plus a
   **Skipped** chip for a meal you didn't eat.
4. **"What should I eat?"**: a short menu for the next meal only, sized to
   that meal's budget, from your own past meals plus AI ideas.
5. **Habit learning and ghost meals**: after a week of logs the app knows
   when and what you usually eat. At that time a dimmed card of the usual (or
   planned) meal appears, and one tap logs it.

## Goals

- The calorie target is the same every day (the goal in force; cheat days
  still raise the ceiling as before).
- 100 % of every Hevy session's burn is deposited in the cheat bank.
- The goal calculator no longer counts exercise for accounts that track
  workouts, so banking all burn doesn't double count.
- AI meal plans total the goal's calories exactly (±1 %) per day, protein at
  or above target.
- Budgets per meal, the Skipped chip, the next-meal menu and ghost meals on
  Today.
- Pure, tested modules for every rule (`node --test tests/`).

## Non-goals

- Suggestions for more than the next meal, or for snacks.
- Reminders or push notifications at the usual meal time.
- Learning skipped-meal habits ("you always skip weekday breakfast").
- Any change for days before the switch-over date (see Migration).
- Shopping lists, recipes, ordering out.

## Anti-goals

- **Double counting exercise.** If the goal's activity factor still includes
  workouts while all burn is banked, cheat days spend calories that were
  already in the daily allowance. Prevented by the calculator change below.
- **Rewriting history.** Past streaks, tokens and hit days must not change
  because the rules changed.
- **AI inventing numbers for the user's own meals.** History suggestions and
  ghost meals use the macros already measured for those entries.
- **A menu that only works online.** History options render without any
  network call; only the AI ideas need the server.

## Constraints (CLAUDE.md)

- Zero build, vanilla ES modules; rules in pure modules with tests.
- Bump `CACHE_VERSION` in `pwa/sw.js`; any new shell file goes into `SHELL`.
- Secrets stay server-side; the new server action lives in `api/plan.js`
  and scopes nothing beyond the verified user (it reads only their metadata).
- Data access through `FoodAPI`, errors through `assertOk`, client logging
  through `createLogger`.
- No schema change is needed (see each part). If the builder finds one is,
  `supabase/schema.sql` stays re-runnable and is applied to the live project.

## Approaches

**Next-meal menu (part 4):**

- **A. Own meals plus AI ideas (chosen).** The phone picks up to 2 of the
  user's past meals for that slot that fit the budget (instant, offline). A
  server action returns 2 AI ideas, portion-scaled on the server to the
  budget. Picked because it never misreports the user's own meals and still
  works when the AI fails.
- B. All AI: simpler, but every tap waits on the AI and it may misremember
  past meals' numbers.
- C. No AI: instant and free but offers nothing new, which defeats "I don't
  know what to eat", and is empty for new users.

**Habit learning (part 5):** computed on the phone from the entries the app
already loads in full (`FoodAPI.listEntries`). A nightly server job writing
habits to a table was rejected: extra schema, up to a day stale, no gain.

**Workout burn (part 1):** the owner chose "bank every session" (B) over
"bank only sessions beyond the usual weekly count" (A), accepting a lower
daily goal because the calculator stops counting exercise.

## Design

### 1. Flat target, burn banked, burn layer

**Rules (`activity.js`, `game.js`):**

- From the switch-over date, `target(key)` returns the base goals for the
  day unchanged (`delta 0`). `adjustTargets`, `SHIFT_KCAL`, `EARN_BACK` and the
  carb floor no longer apply to those days.
- Deposit per session = `round(burn_kcal)` (100 %), for every session.
- Bank window (14 days), `MIN_BANK_KCAL` (100), cheat ceiling
  `goal + min(bank, 50 % of base goal)`, tokens (max 3, +1 per 10 hits) stay.
- Strong-week token: kept (owner's decision). `usual_sessions` becomes an
  explicit **"Workouts per week"** input (0–14) in the calculator and
  onboarding, shown only for accounts with activity data, and no longer
  derived from the activity level (`calc.js` and `onboarding.js` stop writing
  `USUAL_BY_ACTIVITY[...]`). It defaults to the account's current value
  (saved `usual_sessions`, else `activity_usual`, else
  `USUAL_BY_ACTIVITY[activity]`). Used only for this token (sessions ≥ goal
  and 5+ hit days); it no longer moves calories. The recalculation prompt
  shows this field pre-filled.

**Migration (no re-judging):** store `user_metadata.flat_from` (local day
key) the first time the new code runs for an account with activity. An
account that connects Hevy later gets `flat_from` set at the same moment as
`activity_from`, so it never runs the old adjusted rules *(builder's call)*. Days
before it are replayed with the old adjusted rules, days on or after with the
flat rules. Same pattern as `activity_from`. `game.js` keeps both paths;
tests cover a replay that straddles the date.

**Today gauge:** keep the eaten arc. Add a burn layer: a second, thinner arc
inside it (distinct colour token, e.g. `--ember`) whose length is today's
burn against the base goal (also on a cheat day), capped at 100 % of the
arc; the number in the sub-line is the real burn *(builder's call)*. Sub-line: `1,400 eaten of 2,100 kcal · 350 burned →
bank`. Drop `adjustLine` (the "Training day +200" text). Cheat-day styling
unchanged. Shown only when today has burn > 0.

**Calculator (`goals.js`, `calc.js`, `onboarding.js`):** add movement-only
labels for the activity levels (same factors):
sedentary "Desk job, mostly sitting"; light "On your feet some of the day";
moderate "On your feet most of the day"; active "Physical job"; very_active
"Heavy physical job". Hint under the picker: "Don't count workouts: they
fill your cheat bank instead." These labels are used **only for accounts
with activity data** (Hevy). Accounts without it keep the current
exercise-inclusive labels and targets, because nothing else would count
their exercise.

**One-time recalculation prompt:** on first load after `flat_from` is set
(including when an account connects Hevy later and onboarded with the
exercise-inclusive labels), if the saved profile has an activity level above sedentary, show a sheet:
"Your goal no longer counts workouts. Pick your everyday movement to
recalculate." It opens the calculator with the new labels and shows old →
new calories before saving. Dismissable; stored as
`user_metadata.flat_prompt_seen`.

### 2. Planner hits the target exactly

`api/plan.js` `generate`:

- Prompt changes: "Each day must total exactly N kcal; protein at least P g."
  Targets are the flat base goals (cheat days ignored).
- After `normalizeDays`, run a new pure function in `plans.js`:
  `fitDayToTarget(day, goals)`:
  1. Scale every item of the day by `s = goals.calories / dayTotals.calories`,
     clamped to 0.75–1.25. Scale all nutrients and rewrite the gram figure
     in `quantity` (`/(\d+)\s*g\b/`). If `|s − 1| > 0.15`, replace the
     household measure with grams only, so the text matches the amount.
  2. If, after scaling, calories are still off by more than 1 % (the clamp
     bit) or protein is below 95 % of target, mark the day `needsRetry`.
- If any day needs a retry, call the AI once more for just those days, with
  the miss stated ("Tuesday came to 1,720 kcal, 92 g protein; rewrite it to
  2,100 kcal, ≥140 g protein"), then fit again. If it still misses, return
  the plan with `{ off: { calories, protein_g } }` on that day and the Plan
  tab shows "This day is 6 % under target" in amber. It is never hidden.
- `estimate` (user-typed plans) is **not** scaled: those are the user's
  meals. Its existing day bar already shows the gap.

### 3. Meal budgets and the Skipped chip

**Today layout:** "Today's meals" becomes four slot rows in order Breakfast,
Lunch, Snacks, Dinner. Each row shows a header with `eaten / budget kcal ·
protein`, then the logged entries for that slot (existing `mealRow`), or the
ghost card, or an empty state. Entries already carry `meal`.

**Budget source, per slot:**

1. Today's active meal-plan day (`planDayIndex`), if it has that slot:
   the slot's `mealTotals`.
2. Else the learned split (part 5), if there are at least 7 qualifying days.
3. Else the default split: breakfast 25 %, lunch 35 %, snacks 10 %,
   dinner 30 %.

**Shares, whatever the source** *(builder's call)*: every source is turned
into shares that sum to 1. A plan slot's share = slot kcal ÷ the plan day's
total kcal; a slot the plan day lacks gets share 0. Budgets are always shares
of the **goal**, so a typed (`estimate`) plan that totals more or less than
the goal is rescaled to it; the plan's foods are unchanged, only the budget.

**Rollover:** a slot's live budget = remaining day budget × its share ÷
(sum of shares of slots still open). "Open" = no entries and not skipped.
Snacks count as open only while breakfast or lunch is open: once dinner
is the only open main meal, snacks' share folds into it, so dinner's budget
is exactly what's left *(builder's call)*. Same rule per macro. Over-eating one meal shrinks the later ones.

**Skipped chip:** on an empty Breakfast, Lunch or Dinner row. One tap marks
it skipped for today (undo by tapping again). Stored in
`user_metadata.skipped_meals: { [dayKey]: slot[] }`, pruned to the last 14
days on write. A skipped slot's share rolls into the others.

All of this is a new pure module `budgets.js` (tests in
`tests/budgets.test.mjs`).

### 4. "What should I eat?"

**Which meal:** the first of breakfast → lunch → dinner that is neither
logged nor skipped. Snacks are never suggested and never block. If all three
are done, the button is hidden.

**Where:** a button on that slot's row ("What should I eat?"), opening a
sheet with the slot's budget at the top and up to 4 options.

**History options (phone, instant):** candidates are the user's past entries
in that slot with `analysis.status === 'done'`, grouped by their food-name
set (case- and order-insensitive). Score = times eaten in the last 30 days ×
fit, where fit requires calories within ±20 % of the slot budget and protein
≥ 70 % of the slot's protein budget. Exclude anything already eaten today.
Take the top 2. Each option shows its thumbnail, foods, kcal, protein and
"day ends at 98 % kcal · protein met".

**AI ideas (server):** `POST /api/plan { action: 'suggest', slot, budget:
{calories, protein_g, carbs_g, fat_g}, avoid: [names] }`. The prompt
includes the profile (diet, cuisine, allergies, as `generate` does) and the
history option names to avoid repeating. It returns 2 meals in the plan meal
shape. Each is passed through the same portion scaling as part 2 (against
the slot budget), then returned. If fewer than 2 history options qualify,
ask for `4 − n` ideas. Loading shows skeleton rows; failure shows "Couldn't
get new ideas" with a retry, and the history options stay.

**Choosing an option:**

- History option: logs a copy (as ghost meals do, below), after a confirm
  ("Log this as lunch now?").
- AI idea: closes the sheet and shows it as a pinned "planned for lunch"
  card in the slot row with "Log it" (copy without photo, macros from the
  idea) or "Snap instead" (normal photo flow, card removed once an entry for
  that slot exists). Pinned ideas live in memory and `localStorage` for
  today only.

### 5. Habit learning and ghost meals

New pure module `habits.js` (tests in `tests/habits.test.mjs`), computed
from `entries` whenever they change:

- **Usual time per slot**, separately for weekdays and weekends: the median
  local time of that slot's first entry per day, over the last 28 days.
  Needs entries on at least 5 distinct days for that slot and day type.
- **Usual meal per slot and day type:** the most frequent food-name set
  (same grouping as part 4) over the last 28 days, if eaten at least 3
  times.
- **Learned split:** average share of each slot over days that were hits in
  the last 28 days, at least 7 such days, else none.
- Learning starts once the account has logged on 7 distinct days.

**Ghost meal:** from 15 minutes before the slot's usual time until the slot
is logged or skipped (or the day ends), the empty row shows a dimmed card:
the active plan's meal for that slot if there is one, else the usual meal.
Labelled "Usually around 8:40". Tap: logs a copy now. Long-press: opens the
copy in the entry editor before saving. "Skipped" sits beside it.

**Logging a copy (shared by parts 4 and 5):** a new `FoodAPI.copyEntry`
(or an image-less path in `createEntry`) inserts an entry with the slot,
`eaten_at` now, the source's tags, no image (`image_path` is nullable), and
`analysis` copied with `status: 'done'`, `model: 'copy'`,
`copied_from: <entry id>`. AI-idea logs use `model: 'suggestion'` with the
idea's items as `foods`. No AI call. `mealRow` shows a plain icon where the
thumbnail would be.

Copies have no photo, and `/api/analyze` needs one *(builder's call)*: the
long-press editor saves a copy without starting analysis; editing foods or
amounts recomputes totals locally (as the existing food editor does); the
"Estimate again" button is hidden on entries without an image.

## Testing

- `node --test tests/`: activity/game (flat rules, 100 % deposits, replay
  straddling `flat_from`, strong-week token), plans (`fitDayToTarget`:
  scaling, clamp, gram rewrite, retry flag), budgets (sources, rollover,
  skipped), habits (median times, usual meal, split thresholds, week
  minimum), history ranking.
- In the browser (`npx vercel dev`): generate a 3-day plan and check every
  day total; Today with and without a plan; skip breakfast and confirm
  lunch's budget grows; open the menu for each slot; log a history option
  and an AI idea; ghost card at a faked time (`?now=` debug override if
  needed); the recalculation prompt once.

## Left to the builder

- Exact colours, arc thickness and animation of the burn layer.
- Copy text beyond what's written here.
- Whether `copyEntry` is a new method or an option on `createEntry`.
- The fit thresholds (±20 %, 70 %) and the 15-minute ghost lead time may be
  tuned once tried on real data; keep them as named constants.
