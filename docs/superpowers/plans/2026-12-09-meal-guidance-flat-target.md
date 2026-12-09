# Flat Target, Exact Plans and Next-Meal Guidance Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the calorie target flat (workout burn fills the cheat bank), make AI meal plans hit the target exactly, and add per-meal budgets, a Skipped chip, a "What should I eat?" menu and habit-learned ghost meals to Today.

**Architecture:** All rules live in pure, tested modules: `activity.js`/`game.js` (flat rules after `flatFrom`), `plans.js` (`fitDayToTarget`), new `budgets.js` (slot budgets, next slot) and new `habits.js` (meal keys, usual times/meals, learned split, history options, ghost). `api/plan.js` gains portion fitting, one retry and a `suggest` action. `app.js`/`screens.js` render the new Today slot rows and sheets. New state goes in `user_metadata` (`flat_from`, `flat_prompt_seen`, `skipped_meals`); no schema change.

**Tech Stack:** Vanilla ES modules (zero build), Supabase (auth metadata, `entries`), Vercel Node functions, Groq via `groqJSON`, `node --test`.

**Spec:** `docs/superpowers/specs/2026-12-09-meal-guidance-flat-target-design.md`

## Global Constraints

- Zero build: no bundler, framework, TypeScript or new npm dependency in the browser.
- Bump `CACHE_VERSION` in `pwa/sw.js` (currently `'v17'`) and add every new shell file (`budgets.js`, `habits.js`) to `SHELL`.
- Data access through `FoodAPI` in `db.js`; wrap Supabase errors with `assertOk`.
- Client logging via `createLogger(scope)`; server logs one JSON line per stage with `rid`; error responses include `requestId`.
- Secrets stay server-side; `api/plan.js` reads only the verified user's own metadata.
- Days before `flat_from` are never re-judged: they keep the old adjusted rules.
- Constants (named, exported): `HISTORY_FIT_KCAL = 0.2`, `HISTORY_FIT_PROTEIN = 0.7`, `GHOST_LEAD_MIN = 15`, `HABIT_WINDOW_DAYS = 28`, `HABIT_MIN_DAYS = 7`, `TIME_MIN_DAYS = 5`, `USUAL_MIN_COUNT = 3`, `SKIP_KEEP_DAYS = 14`, `FIT_CLAMP = [0.75, 1.25]`, `FIT_GRAMS_ONLY = 0.15`, `FIT_TOLERANCE = 0.01`, `FIT_PROTEIN_MIN = 0.95`.
- `DEFAULT_SPLIT = { breakfast: 0.25, lunch: 0.35, snack: 0.10, dinner: 0.30 }`.
- Tests: `node --test tests/` from the repo root must pass after every task.

## Review Focus

1. **A replay that straddles `flat_from`**: days before keep adjusted targets and 50 % deposits; days on/after are flat with 100 % deposits; past `days` states are identical to the old replay. (Task 1 test `flat_from does not re-judge earlier days`.)
2. **Over-eating early in the day**: remaining budget goes negative; open slots must show 0, never negative budgets. (Task 4 test `over-eaten day gives open slots zero`.)
3. **AI returns a day with 0 kcal or no items**: `fitDayToTarget` must not divide by zero; mark `needsRetry`. (Task 3 test `zero-calorie day needs retry`.)
4. **Entries whose analysis is pending/error or has no foods**: ignored by habits and history options, never crash `mealKey`. (Task 5 test `pending and empty entries are ignored`.)
5. **Midnight and time zones**: habits and budgets use `localDayKey` and local minutes; an entry at 23:59 belongs to that day. (Task 5 test `local minutes across midnight`.)

---

### Task 1: Flat targets and 100 % deposits after `flatFrom`

**Files:**
- Modify: `pwa/activity.js` (`planDays`)
- Modify: `pwa/game.js` (`activityModel`, `replay` opts, header comment)
- Test: `tests/activity.test.mjs`, `tests/game.test.mjs`

**Interfaces:**
- Produces: `planDays(rows, usualForWeek, flatFrom = null)`: for a session on a day `>= flatFrom`, `deposit += round(burn)`, `eatBack` unchanged at 0, still counted in `usual`/`extra`/`sessions`.
- Produces: `replay(entries, history, now, { ..., flatFrom })`. `model.target(key)` for `flatFrom && key >= flatFrom` returns `{ goals: base, delta: 0, reason: 'flat', base }`. `r.today.adjust` is `null` on flat days. `r.sessionUsual` omits sessions on flat days. New return field `r.today.burn` = sum of `burn_kcal` of today's workouts from `activityRows` (0 if none).

- [ ] **Step 1: Write failing tests**

In `tests/activity.test.mjs`:
```js
test('planDays deposits 100 % of every session on or after flatFrom', () => {
  const rows = [
    { day: '2026-12-07', workouts: [wk('a', '2026-12-07T08:00:00Z', 400)] },
    { day: '2026-12-10', workouts: [wk('b', '2026-12-10T08:00:00Z', 300)] },
  ];
  const plan = planDays(rows, () => 1, '2026-12-10');
  assert.equal(plan.get('2026-12-07').deposit, 0);   // usual, before flat
  assert.equal(plan.get('2026-12-10').deposit, 300); // flat: all of it
  assert.equal(plan.get('2026-12-10').eatBack, 0);
});
```
In `tests/game.test.mjs` (use existing helpers `daysOf`, `H`, `at`):
```js
test('flat days keep the base goal on training days', () => {
  const rows = [{ day: '2026-12-15', workouts: [{ id: 'w', start_time: '2026-12-15T08:00:00Z', burn_kcal: 500 }] }];
  const r = replay(daysOf('2026-12-01', 19), H, at('2026-12-20'),
    { activityRows: rows, activityFrom: '2026-12-10', flatFrom: '2026-12-10' });
  assert.equal(r.targets.get('2026-12-15').goals.calories, 2000);
  assert.equal(r.targets.get('2026-12-15').delta, 0);
  assert.equal(r.bank, 500);
});
test('flat_from does not re-judge earlier days', () => {
  const rows = [{ day: '2026-12-05', workouts: [{ id: 'w', start_time: '2026-12-05T08:00:00Z', burn_kcal: 500 }] }];
  const opts = { activityRows: rows, activityFrom: '2026-12-01', fallbackUsual: 0 };
  const before = replay(daysOf('2026-12-01', 19), H, at('2026-12-20'), opts);
  const after = replay(daysOf('2026-12-01', 19), H, at('2026-12-20'), { ...opts, flatFrom: '2026-12-10' });
  for (let k = '2026-12-01'; k < '2026-12-10'; k = addDays(k, 1)) assert.equal(after.days.get(k), before.days.get(k));
  assert.equal(after.targets.get('2026-12-05').delta, before.targets.get('2026-12-05').delta);
});
test('today.burn sums today workouts', () => {
  const rows = [{ day: '2026-12-20', workouts: [{ id: 'a', start_time: '2026-12-20T07:00:00Z', burn_kcal: 200 }, { id: 'b', start_time: '2026-12-20T09:00:00Z', burn_kcal: 150 }] }];
  const r = replay([], H, at('2026-12-20'), { activityRows: rows, activityFrom: '2026-12-01', flatFrom: '2026-12-01' });
  assert.equal(r.today.burn, 350);
  assert.equal(r.today.adjust, null);
});
```

- [ ] **Step 2: Run, expect FAIL** — `node --test tests/` → the new tests fail (wrong deposits / `today.burn` undefined).

- [ ] **Step 3: Implement** the interfaces above. `activityModel` passes `opts.flatFrom` to `planDays` and branches in `target`. Update the `game.js` header comment: flat rules from `opts.flatFrom` (link the new spec); the strong-week token still uses `usualForWeek`.

- [ ] **Step 4: Run, expect PASS** — `node --test tests/` → all pass, including the old activity/game tests.

- [ ] **Step 5: Commit** — `git commit -m "feat(game): flat targets and full burn deposits after flat_from"`

---

### Task 2: `flat_from`, movement labels, workouts-per-week and the recalculation prompt

**Files:**
- Modify: `pwa/goals.js` (add `MOVEMENT`)
- Modify: `pwa/calc.js` (labels, workouts field, save)
- Modify: `pwa/db.js` (`saveFlatFrom`, `markFlatPromptSeen`)
- Modify: `pwa/app.js` (`refresh`: set `flatFrom`, pass to `replay`, prompt; `sanitizeGoals` unchanged)
- Modify: `pwa/index.html` (calc workouts field; prompt sheet `#flat-sheet`)
- Leave: `pwa/onboarding.js` unchanged — new accounts have no activity data at onboarding; the prompt covers them when Hevy connects.

**Interfaces:**
- Consumes: `replay(..., { flatFrom })` from Task 1.
- Produces: `MOVEMENT` in `goals.js`, same keys as `ACTIVITY`, `{ label, hint }` only (factors stay in `ACTIVITY`). Copy, verbatim:
  - sedentary: "Desk job, mostly sitting"
  - light: "On your feet some of the day"
  - moderate: "On your feet most of the day"
  - active: "Physical job"
  - very_active: "Heavy physical job"
- Produces: `ctx.hasActivity()` in the calc context (true when `activityRows.length > 0`).
- Produces: `FoodAPI.saveFlatFrom(key)` writes `{ flat_from: key }`; `FoodAPI.markFlatPromptSeen()` writes `{ flat_prompt_seen: true }`.

- [ ] **Step 1: `goals.js`** — export `MOVEMENT` as above. `node --test tests/` still passes.

- [ ] **Step 2: Calculator** — when `ctx.hasActivity()`, the activity `<select>` uses `MOVEMENT` labels (`${label} · ${hint}`) with the hint line "Don't count workouts: they fill your cheat bank instead.", and a number input `#calc-workouts` ("Workouts per week", 0–14, integer) is shown, pre-filled with `goals.usual_sessions ?? activityUsual ?? USUAL_BY_ACTIVITY[activity] ?? 0`. `save()` writes `usual_sessions` from that field when shown, else keeps `USUAL_BY_ACTIVITY[p.activity]` as today.

- [ ] **Step 3: `refresh()` in `app.js`** — after `activityFrom` is settled, if `activityRows.length` and no `flatFrom`: re-read metadata; use `validDayKey(meta.flat_from)` if set, else `saveFlatFrom(localDayKey())` (same "only in memory after the server has it" rule as `activityFrom`). Pass `flatFrom` to `replay`. Reset `flatFrom = null` on sign-out with the other activity state.

- [ ] **Step 4: Prompt** — after `refresh` renders, if `flatFrom && !meta.flat_prompt_seen && profile?.activity && profile.activity !== 'sedentary'`, open `#flat-sheet`: title "Your goal no longer counts workouts", body "Workouts now fill your cheat bank instead of raising your daily target. Pick your everyday movement to recalculate.", buttons "Recalculate" (calls `markFlatPromptSeen()` then `openCalc()`) and "Not now" (calls `markFlatPromptSeen()` and closes). The calculator's existing result panel shows the new calories; also show "was N kcal" from the current `goals.calories` when they differ. Add `#flat-sheet` to `ESC_CLOSERS` and to the sheets hidden on sign-out.

- [ ] **Step 5: Verify in the browser** (`cd pwa && npx vercel dev`, signed in as the Hevy account): first load sets `flat_from` (`__foodlogDump()` shows the log line); the prompt appears once; after "Not now" and a reload it does not appear; the calculator shows movement labels and the workouts field; saving writes `usual_sessions` from the field.

- [ ] **Step 6: Commit** — `git commit -m "feat: flat_from, movement-only activity labels and workouts per week"`

---

### Task 3: Plans that hit the target exactly

**Files:**
- Modify: `pwa/plans.js` (add `fitDayToTarget`)
- Modify: `pwa/api/plan.js` (`generate`: prompt wording, fit, one retry, `off`)
- Modify: `pwa/planner.js` (amber "off" line per day)
- Test: create `tests/plans.test.mjs`

**Interfaces:**
- Produces: `fitDayToTarget(day, target) -> { day, scale, needsRetry, off }` in `plans.js`, where `target = { calories, protein_g? }` and `scale` is the clamped factor. `off = { calories: pct, protein_g: pct } | null` (signed % difference, rounded to whole numbers) when outside tolerance. Pure; does not mutate `day`.
- Algorithm (not determined by the tests alone):
  ```
  total = dayTotalsOf(day).calories
  if (!total) return { day, scale: 1, needsRetry: true, off: { calories: -100, protein_g: -100 } }
  s = clamp(target.calories / total, FIT_CLAMP)
  each item: every NUTRIENT_KEYS value × s (1 decimal);
             quantity: replace /(\d+(?:\.\d+)?)\s*g\b/ with round(n × s) + ' g';
             if |s − 1| > FIT_GRAMS_ONLY and a gram figure exists, quantity = '<grams> g' only
  after: calories off by > FIT_TOLERANCE, or protein < FIT_PROTEIN_MIN × target.protein_g → needsRetry
  ```
- Produces (server): days in the `generate` response may carry `off` (as above); the client shows it.

- [ ] **Step 1: Write failing tests** in `tests/plans.test.mjs`:
```js
import { fitDayToTarget, dayTotalsOf } from '../pwa/plans.js';
const item = (kcal, p, q = '1 katori (150 g)') => ({ name: 'dal', quantity: q, calories: kcal, protein_g: p, carbs_g: 10, fat_g: 5 });
const day = (...items) => ({ label: 'Monday', meals: [{ slot: 'lunch', name: 'Lunch', items }] });

test('scales a day onto the calorie target and rewrites grams', () => {
  const { day: d, scale, needsRetry } = fitDayToTarget(day(item(1000, 80), item(800, 60)), { calories: 2000, protein_g: 140 });
  assert.equal(Math.round(dayTotalsOf(d).calories), 2000);
  assert.ok(Math.abs(scale - 2000 / 1800) < 1e-9);
  assert.equal(d.meals[0].items[0].quantity, '1 katori (167 g)');
  assert.equal(needsRetry, false);
});
test('large scale keeps grams only', () => {
  const { day: d } = fitDayToTarget(day(item(1500, 120)), { calories: 1800 });
  assert.equal(d.meals[0].items[0].quantity, '180 g');
});
test('clamp leaves the day short and flags a retry', () => {
  const r = fitDayToTarget(day(item(1000, 100)), { calories: 2100, protein_g: 100 });
  assert.equal(r.scale, 1.25);
  assert.equal(r.needsRetry, true);
  assert.equal(r.off.calories, -40); // 1250 vs 2100
});
test('low protein flags a retry', () => {
  assert.equal(fitDayToTarget(day(item(2000, 50)), { calories: 2000, protein_g: 140 }).needsRetry, true);
});
test('zero-calorie day needs retry', () => {
  assert.equal(fitDayToTarget(day(item(0, 0)), { calories: 2000 }).needsRetry, true);
});
test('does not mutate the input', () => {
  const d = day(item(1000, 80));
  fitDayToTarget(d, { calories: 1100 });
  assert.equal(d.meals[0].items[0].calories, 1000);
});
```

- [ ] **Step 2: Run, expect FAIL** — `node --test tests/plans.test.mjs` → `fitDayToTarget` is not exported.

- [ ] **Step 3: Implement `fitDayToTarget`** in `plans.js` as specified. Export the constants.

- [ ] **Step 4: Run, expect PASS** — `node --test tests/`.

- [ ] **Step 5: `api/plan.js` generate** — change the GENERATE rule line to: "Each day must total exactly the calorie target; protein at or above target; carbs and fat close." After `normalizeDays`, when `meta.goals.calories` is set, fit every day. For days with `needsRetry`, make one more `groqJSON` call for just those days (same system prompt; user prompt lists each missed day as `"<label> came to <kcal> kcal, <p> g protein; rewrite it to <target> kcal, at least <P> g protein."` plus the person/targets lines), fit again, and put `off` on any day still missing. Log `{ fitted, retried, off }` counts. `estimate` is unchanged.

- [ ] **Step 6: Planner UI** — in `planner.js`, where a day's totals bar renders, add an amber line when `day.off`: `This day is ${Math.abs(off.calories)} % ${off.calories < 0 ? 'under' : 'over'} target` (append `, protein ${off.protein_g} %` when the protein is off). Class `plan-off`, using the existing warning colour token. `normalizeDays` must keep `off` through save: add it to the copy when it is an object of two finite numbers.

- [ ] **Step 7: Verify** — `npx vercel dev`, generate a 3-day plan: every day bar reads the goal's kcal (±1 %); open the network response for `/api/plan` and confirm no `off`, or an amber line where there is one.

- [ ] **Step 8: Commit** — `git commit -m "feat(plan): fit AI plan days to the calorie target with one retry"`

---

### Task 4: `budgets.js`: slot budgets, rollover, next slot

**Files:**
- Create: `pwa/budgets.js`
- Test: create `tests/budgets.test.mjs`

**Interfaces:**
- Consumes: `NUTRIENT_KEYS`, `sumFoods` from `nutrition.js`; `SLOTS`, `mealTotals` from `plans.js`.
- Produces:
  - `DEFAULT_SPLIT`, `MAIN_SLOTS = ['breakfast', 'lunch', 'dinner']`, `SKIP_KEEP_DAYS`.
  - `sharesFromPlanDay(planDay) -> { breakfast, lunch, snack, dinner } | null`: slot kcal ÷ day kcal; missing slots 0; null if the day has 0 kcal.
  - `pickShares({ planDay, learned }) -> { shares, source: 'plan' | 'learned' | 'default' }`.
  - `slotBudgets({ goals, entries, skipped, shares }) -> { [slot]: { state: 'logged' | 'skipped' | 'open', eaten: Totals, budget: Totals } }`. `entries` = today's entries; `eaten` sums `analysis` of `status === 'done'`; `Totals` = `{ calories, protein_g, carbs_g, fat_g }`. Logged slot budget = share × goal. Skipped = zeros. Open slots split `max(0, goal − eaten today)` by share among open slots; snack counts as open only while breakfast or lunch is open. Per macro the same rule, for each macro set in `goals`.
  - `nextSlot({ entries, skipped }) -> 'breakfast' | 'lunch' | 'dinner' | null`: first main slot neither logged nor skipped.
  - `pruneSkipped(map, todayKey) -> map` dropping keys older than `SKIP_KEEP_DAYS`.

- [ ] **Step 1: Write failing tests** in `tests/budgets.test.mjs`, with `G = { calories: 2000, protein_g: 140 }`, entry helper `e(meal, kcal, p)`:
```js
test('default split with nothing eaten', () => {
  const b = slotBudgets({ goals: G, entries: [], skipped: [], shares: DEFAULT_SPLIT });
  assert.equal(b.breakfast.budget.calories, 500);
  assert.equal(b.dinner.budget.calories, 600);
});
test('skipped breakfast rolls into the open slots', () => {
  const b = slotBudgets({ goals: G, entries: [], skipped: ['breakfast'], shares: DEFAULT_SPLIT });
  assert.equal(b.breakfast.state, 'skipped');
  assert.equal(Math.round(b.lunch.budget.calories), Math.round(2000 * 0.35 / 0.75));
});
test('dinner gets exactly what is left once it is the last main meal', () => {
  const b = slotBudgets({ goals: G, entries: [e('breakfast', 450, 30), e('lunch', 800, 50)], skipped: [], shares: DEFAULT_SPLIT });
  assert.equal(b.dinner.budget.calories, 750);
  assert.equal(b.dinner.budget.protein_g, 60);
  assert.equal(b.snack.budget.calories, 0);
});
test('over-eaten day gives open slots zero', () => {
  const b = slotBudgets({ goals: G, entries: [e('breakfast', 2300, 30)], skipped: [], shares: DEFAULT_SPLIT });
  assert.equal(b.lunch.budget.calories, 0);
  assert.equal(b.dinner.budget.calories, 0);
});
test('plan shares come from slot kcal over the day', () => {
  const day = { meals: [{ slot: 'breakfast', items: [{ calories: 400 }] }, { slot: 'dinner', items: [{ calories: 1600 }] }] };
  assert.deepEqual(sharesFromPlanDay(day), { breakfast: 0.2, lunch: 0, snack: 0, dinner: 0.8 });
});
test('pickShares prefers plan, then learned, then default', () => { /* three asserts on .source */ });
test('nextSlot walks breakfast, lunch, dinner and ignores snacks', () => {
  assert.equal(nextSlot({ entries: [], skipped: [] }), 'breakfast');
  assert.equal(nextSlot({ entries: [e('snack', 100, 0)], skipped: [] }), 'breakfast');
  assert.equal(nextSlot({ entries: [e('breakfast', 400, 20)], skipped: [] }), 'lunch');
  assert.equal(nextSlot({ entries: [], skipped: ['breakfast', 'lunch'] }), 'dinner');
  assert.equal(nextSlot({ entries: [e('dinner', 1, 0)], skipped: ['breakfast', 'lunch'] }), null);
});
test('pruneSkipped keeps the last 14 days', () => { /* '2026-11-20' dropped, '2026-12-01' kept for today '2026-12-09' */ });
```

- [ ] **Step 2: Run, expect FAIL** — `node --test tests/budgets.test.mjs` → module not found.
- [ ] **Step 3: Implement `pwa/budgets.js`** to the interfaces.
- [ ] **Step 4: Run, expect PASS** — `node --test tests/`.
- [ ] **Step 5: Commit** — `git commit -m "feat: slot budgets with rollover and next-slot rule"`

---

### Task 5: `habits.js`: meal keys, usual times and meals, learned split, history options, ghost

**Files:**
- Create: `pwa/habits.js`
- Test: create `tests/habits.test.mjs`

**Interfaces:**
- Consumes: `localDayKey`, `addDays`, `dateFromKey` from `ui.js`; `Totals` shape from Task 4.
- Produces:
  - `mealKey(entry) -> string`: `analysis.foods[].name`, trimmed, lowercased, de-duplicated, sorted, joined with `' + '`; `''` when not `status === 'done'` or no foods.
  - `localMinutes(ts) -> number` (0–1439) and `dayType(dayKey) -> 'weekday' | 'weekend'` (Sat/Sun = weekend).
  - `learnHabits(entries, now, { hitDays }) -> Habits` where `hitDays: Set<dayKey>` (days the replay judged `'hit'`) and
    `Habits = { ready: boolean, times: { weekday: {slot: minutes}, weekend: {...} }, usual: { weekday: {slot: entry}, weekend: {...} }, split: shares | null }`.
    Window: the `HABIT_WINDOW_DAYS` before today (today excluded). `ready` once entries cover `HABIT_MIN_DAYS` distinct days ever. Times: median of the first entry's `localMinutes` per day per slot, needing `TIME_MIN_DAYS` days. Usual: most frequent non-empty `mealKey` with count ≥ `USUAL_MIN_COUNT`; the representative is the most recent entry with that key. Split: mean per-slot kcal share over window days in `hitDays`, needing `HABIT_MIN_DAYS` such days.
  - `historyOptions(entries, slot, budget, now, { exclude = new Set(), limit = 2 }) -> [{ key, entry, count }]`: done entries in `slot` from the last 30 days; group by `mealKey`; drop keys in `exclude` and keys eaten today; keep those with `|kcal − budget.calories| ≤ HISTORY_FIT_KCAL × budget.calories` and `protein ≥ HISTORY_FIT_PROTEIN × budget.protein_g` (skip the protein test when no protein budget); sort by count, then by closeness in kcal; representative = most recent entry.
  - `ghostFor(habits, slot, now, planMeal) -> { kind: 'plan', meal: planMeal, at } | { kind: 'usual', entry, at } | null`: `at` = usual minutes for today's day type; null unless `habits.ready` and `localMinutes(now) >= at − GHOST_LEAD_MIN`; plan wins over usual when `planMeal` exists (a plan meal shows from its slot's usual time, or not at all without one).

- [ ] **Step 1: Write failing tests** in `tests/habits.test.mjs` (entry helper with local `new Date('YYYY-MM-DDTHH:MM:00')` timestamps and `analysis.foods`):
  - `mealKey is order- and case-insensitive` — `['Oats', 'whey']` and `['WHEY', 'oats ']` → `'oats + whey'`.
  - `pending and empty entries are ignored` — `mealKey` of a pending entry is `''`; `learnHabits` with only pending entries has empty `usual` and `times`.
  - `local minutes across midnight` — an entry at local 23:59 has `localMinutes` 1439 and counts to that day.
  - `usual time is the weekday median` — breakfasts at 8:30, 8:40, 8:50, 9:00, 9:10 on five weekdays → `times.weekday.breakfast === 530`; weekend has none.
  - `needs 7 distinct days to be ready` — 6 days → `ready === false`; 7 → `true`.
  - `usual meal needs 3 repeats` — 2× oats → no usual; 3× → `usual.weekday.breakfast` is the latest oats entry.
  - `learned split only from hit days` — 7 hit days at 500/700/200/600 → split ≈ `{ breakfast: 0.25, lunch: 0.35, snack: 0.1, dinner: 0.3 }`; with 6 hit days → `null`.
  - `historyOptions ranks by frequency within fit` — three meals (eaten 4×, 2×, 5× but 50 % over budget) → returns the 4× then the 2×, not the over-budget one; one eaten today is excluded.
  - `ghost shows from 15 minutes before the usual time` — usual 530: at 8:34 → null; at 8:35 → usual; with a plan meal → `kind: 'plan'`.

- [ ] **Step 2: Run, expect FAIL** — module not found.
- [ ] **Step 3: Implement `pwa/habits.js`.**
- [ ] **Step 4: Run, expect PASS** — `node --test tests/`.
- [ ] **Step 5: Commit** — `git commit -m "feat: learn meal habits and rank history options"`

---

### Task 6: Image-less copies and skipped meals in the data layer and editor

**Files:**
- Modify: `pwa/db.js` (`createEntry` optional images, `saveSkippedMeals`)
- Modify: `pwa/app.js` (editor save path for image-less entries; hide "Estimate again"; `mealRow` placeholder)
- Modify: `pwa/styles.css` (placeholder icon in `.meal-photo`)

**Interfaces:**
- Produces: `FoodAPI.createEntry(entry, imageBlob = null, thumbBlob = null)`: with no blobs, skips uploads and inserts `image_path: null, thumb_path: null` and `analysis: entry.analysis` when given (else the column default).
- Produces: `copyAnalysis(source, kind) -> analysis` in `app.js`: `{ ...source.analysis, status: 'done', model: kind, analyzed_at: now ISO, copied_from: source.id }` where `kind` is `'copy'`; for an AI idea `ideaAnalysis(meal) -> { status: 'done', model: 'suggestion', foods: meal.items, ...sumFoods(meal.items), confidence: 'medium', analyzed_at }`.
- Produces: `logCopy({ meal, analysis, tags = [], note = '' }) -> Promise<entry>` in `app.js`: creates the entry (timestamp now, new UUID), refreshes, toasts "Logged".
- Produces: `FoodAPI.saveSkippedMeals(map)` writes `{ skipped_meals: map }`.

- [ ] **Step 1: `db.js`** — make the upload block conditional; include `analysis` in the insert when present. Add `saveSkippedMeals`.
- [ ] **Step 2: Editor** — `openEditor('new', null, { prefill })` accepts a prefill `{ meal, analysis, tags }` with no blobs. Saving an entry without `imageBlob`/`imagePath` must not call `/api/analyze`; food edits recompute totals with `sumFoods` as the existing food editor does. Hide the "Estimate again" button when the draft has no image.
- [ ] **Step 3: `mealRow`** — without `thumbUrl`, render `icon('i-bowl')` (or the closest existing icon) in `.meal-photo`, and do not open the lightbox.
- [ ] **Step 4: Verify in the browser** — from the console, call `logCopy` on an existing entry: the new row appears with the placeholder, macros match the source, no `/api/analyze` request in the network log; opening and saving it makes no analyze call either.
- [ ] **Step 5: Commit** — `git commit -m "feat: image-less meal copies and skipped-meal storage"`

---

### Task 7: Today: burn layer, slot rows, budgets, Skipped chip, ghost cards

**Files:**
- Modify: `pwa/screens.js` (`gauge`, `renderToday`, remove `adjustLine`)
- Modify: `pwa/app.js` (`renderTodayTab`: compute shares, budgets, habits, ghosts; skip handlers)
- Modify: `pwa/styles.css` (burn arc, slot rows, ghost card, chip)

**Interfaces:**
- Consumes: `r.today.burn` (Task 1); `pickShares`, `slotBudgets`, `nextSlot`, `pruneSkipped` (Task 4); `learnHabits`, `ghostFor`, `mealKey` (Task 5); `logCopy`, `copyAnalysis`, `ideaAnalysis`, `saveSkippedMeals` (Task 6); `planDayIndex`, active plan from `planner.js` context (expose `getActivePlanDay(dayKey) -> planDay | null` from `planner.js` if not already available).
- Produces: `gauge(eaten, goal, burn = 0)`; `renderToday(root, { ..., slots, onSkip, onGhostLog, onGhostEdit, onSuggest, pinned })` where `slots = [{ slot, label, state, eaten, budget, entries, ghost, showSuggest }]` in order breakfast, lunch, snack, dinner. `onSuggest(slot)` is wired in Task 8 (until then a no-op).

- [ ] **Step 1: Burn layer** — in `gauge`, when `burn > 0`, add a second, thinner arc path inside the track (class `gauge-burn`, colour token `--ember`, new in `styles.css` for both themes) with length `min(100, burn / goal × 100)`. The sub-line becomes `${fmt(eaten)} eaten of ${fmt(goal)} kcal · ${fmt(burn)} burned → bank` (goal = base goal, also on cheat days; the eaten arc keeps the cheat ceiling). Delete `adjustLine` and its call. The `aria-label` adds `, ${fmt(burn)} burned`.
- [ ] **Step 2: Slot rows** — replace the flat "Today's meals" list with four sections. Header: `Breakfast` + `${fmt(eaten.calories)} / ${fmt(budget.calories)} kcal · ${fmt(eaten.protein_g)} / ${fmt(budget.protein_g)} g protein` (protein part only when a protein goal is set). Body: the entries (`mealRow`), else a pinned idea card (Task 8), else the ghost card, else an empty line "Nothing yet". Empty main slots get a "Skipped" chip (`aria-pressed`); a skipped slot shows "Skipped · undo".
- [ ] **Step 3: Skip handler** — toggles `skippedMeals[todayKey]`, calls `pruneSkipped`, then `saveSkippedMeals`, with optimistic update and rollback plus a toast on failure (same pattern as `cheatDays`). Load `skipped_meals` from metadata with the other metadata in `refresh`.
- [ ] **Step 4: Ghost card** — dimmed (`.ghost`, 55 % opacity), shows the plan meal name or the usual entry's foods, kcal, and "Usually around 8:40" (`toLocaleTimeString` with `hour`/`minute`). Tap → confirm-free `logCopy` with `copyAnalysis(entry, 'copy')` or `ideaAnalysis(planMeal)`; long-press (500 ms, `pointerdown`/`pointerup`) → `openEditor('new', null, { prefill })`. Compute `learnHabits` only when `entries` change (cache by `entries` identity); `hitDays` from `lastReplay.days` where state is `'hit'`.
- [ ] **Step 5: Verify in the browser** — with the Hevy account: the burn arc and sub-line appear on a training day and not on a rest day; the "Training day +200" line is gone; budgets add up to the goal; skipping breakfast grows lunch and persists across reloads; with `?debug=1`, set the clock with the browser devtools' time override (or temporarily pass `now`) to just before a usual time and confirm the ghost appears, logs with one tap, and opens the editor on long-press. Screenshot Today for the user.
- [ ] **Step 6: Commit** — `git commit -m "feat(today): burn layer, meal budgets, skipped chip and ghost meals"`

---

### Task 8: "What should I eat?": server `suggest` and the sheet

**Files:**
- Modify: `pwa/api/plan.js` (`suggest` action)
- Modify: `pwa/db.js` (`FoodAPI.suggestMeals(body)` → POST `/api/plan`, like `planWithAI`)
- Modify: `pwa/app.js` (sheet logic, pinned ideas), `pwa/index.html` (`#suggest-sheet`), `pwa/styles.css`
- Test: `tests/plans.test.mjs` (meal fitting)

**Interfaces:**
- Consumes: `fitDayToTarget` (Task 3); `historyOptions`, `mealKey` (Task 5); `slotBudgets`, `nextSlot` (Task 4); `logCopy`, `ideaAnalysis` (Task 6); `onSuggest` hook (Task 7).
- Produces (server): `POST /api/plan { action: 'suggest', slot, budget: Totals, avoid: string[], count: 1–4 }` → `{ ideas: [meal] }` in the plan meal shape, each fitted by wrapping it as a one-meal day: `fitDayToTarget({ label: 'idea', meals: [meal] }, budget)`. 400 when `slot` is not in `MAIN_SLOTS` or `budget.calories` is not > 0. The system prompt reuses GENERATE's diet/avoid/cuisine rules and SHAPE, asks for `count` different `slot` meals for one sitting sized to the budget, and lists `avoid` names as "already suggested, don't repeat". Temperature 0.8. Log `{ slot, count, returned }`.
- Produces (client): pinned ideas `{ [dayKey]: { [slot]: meal } }` in memory and `localStorage['foodlog.pinned']`, keeping only today's key.

- [ ] **Step 1: Regression test** in `tests/plans.test.mjs` — `fits a single-meal idea to a slot budget`: a one-meal day of 520 kcal against `{ calories: 600 }` totals 600 with `needsRetry: false`; one of 400 kcal totals 500 (clamped at 1.25) with `needsRetry: true`. Run `node --test tests/plans.test.mjs` → PASS (pins the clamp the server relies on).
- [ ] **Step 2: Server action** in `api/plan.js` per the interface; `maxTokens = 900 * count + 300`. Ideas whose fit still needs a retry are returned anyway (no second call: latency matters here) with `off`.
- [ ] **Step 3: Sheet** — `onSuggest(slot)` opens `#suggest-sheet`: header `What should I eat for lunch?` and the budget line (`650 kcal · 45 g protein left for lunch`). History options render at once (`historyOptions(entries, slot, budget, now, { exclude: today's keys })`), each with thumbnail (signed URL), foods, kcal/protein and the day outcome line `Day ends at ${pct} % kcal · protein ${met ? 'met' : `${left} g short`}`. Then `count = 4 − history.length` skeleton rows while `FoodAPI.suggestMeals` runs; on failure, show "Couldn't get new ideas" with "Try again" and keep the history options. "Show different ideas" re-asks with the shown names in `avoid`.
- [ ] **Step 4: Choosing** — history option → `confirm(\`Log this as ${label} now?\`)` → `logCopy` with `copyAnalysis`. AI idea → pin it on the slot and close; the slot row shows the pinned card with "Log it" (`logCopy` with `ideaAnalysis`) and "Snap instead" (opens the camera source sheet). A pinned card disappears once the slot has an entry. The "What should I eat?" button shows only on the `nextSlot` row and only when goals are set.
- [ ] **Step 5: Verify in the browser** — with breakfast empty, the button is on Breakfast only; after logging breakfast it moves to Lunch; history options appear instantly offline (devtools offline), the AI part shows the error with retry; online, AI ideas appear, sized to the budget (check the network response totals); pin, then "Log it" creates an image-less entry; "Show different ideas" returns different names.
- [ ] **Step 6: Commit** — `git commit -m "feat: next-meal suggestions from history and AI"`

---

### Task 9: Docs, cache bump and full check

**Files:**
- Modify: `pwa/sw.js` (`CACHE_VERSION` → `'v18'`; add `'./budgets.js'`, `'./habits.js'` to `SHELL` in the existing path style)
- Modify: `pwa/README.md` (data model: `flat_from`, `flat_prompt_seen`, `skipped_meals`, `entries.analysis.model` values `copy`/`suggestion` with `copied_from`; the `suggest` action; the module list)
- Modify: `CLAUDE.md` (add `budgets.js`, `habits.js`, `plans.js` to the "Pure modules … have tests" list)

- [ ] **Step 1: Edit the three files** as listed.
- [ ] **Step 2: Run** `node --test tests/` → all pass.
- [ ] **Step 3: Full browser pass** (`cd pwa && npx vercel dev`): sign in, add a photo entry and wait for the analysis, edit, delete, export (CLAUDE.md flow); then the Task 7 and Task 8 checks once more on a fresh load after the service-worker update (confirm the new `CACHE_VERSION` in Application → Cache Storage).
- [ ] **Step 4: Commit** — `git commit -m "docs: flat target, meal budgets and suggestions; bump cache"`
