# Activity-adjusted targets and cheat days Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Daily calorie/carb targets that follow Hevy training (shift for usual sessions, 50 % earn-back beyond), plus collectable cheat-day tokens paid for ahead with banked extra training.

**Architecture:** The server syncs Hevy workouts into a new `activity_days` table (owner-readable, service-role-written). Pure modules work everything out on the client: `activity.js` (usual/extra sessions, per-day target adjustments) and `game.js` (`replay` gains tokens, bank, cheat days). UI reads the replay.

**Tech Stack:** Vanilla ES modules (zero build), Supabase (Postgres + RLS, auth metadata), Vercel Node functions, `node --test`.

**Spec:** `docs/superpowers/specs/2026-12-09-activity-targets-cheat-days-design.md`

## Global Constraints

- Zero build: no bundler, framework or new client dependency.
- Rules are pure functions with tests in `tests/` (`node --test tests/` from the repo root).
- `supabase/schema.sql` stays re-runnable (`if not exists`, `drop policy if exists`); policies use `(select auth.uid())`.
- Service-role queries always filter `user_id = <verified user id>`.
- Client data access through `FoodAPI` (`db.js`), errors through `assertOk`; logging through `createLogger`.
- Bump `CACHE_VERSION` in `pwa/sw.js`; add new shell files (`activity.js`) to `SHELL`.
- Numbers from the spec: `SHIFT = 200` kcal; usual sessions sedentary 0 / light 2 / moderate 4 / active 6 / very_active 10; earn-back 50 %; MET strength 5.0, cardio 7.0, net = MET − 1; default weight 70 kg; minutes cap 180; settle window today + 3 days back; bank keeps 14 days; spend needs bank ≥ 100 kcal; ceiling = target + min(bank, 0.5 × G); tokens max 3; +1 per 10 hit days; +1 per strong week (sessions ≥ U, U > 0, hit days ≥ 5); weeks Mon–Sun; rest-day carb floor 50 % of the carb goal.
- Accounts without activity rows see exactly today's behaviour.

## Review Focus

1. **Launch doesn't change the past**: with activity rows and `activity_from` = today, every day before it keeps the state it had without activity (Task 3 test `replay: days before activityFrom are unchanged`).
2. **Changing activity level later** doesn't re-judge earlier weeks, because U comes from the goals in force that day (Task 2 test `usualSessions prefers goals.usual_sessions`, Task 3 test `replay: U follows goal history`).
3. **Hevy sync failing or the key missing** leaves the app working on base goals and the Training card hidden or stale, never an error screen (Task 5 step: `loadWorkouts` catch keeps prior rows).
4. **A scheduled cheat day that isn't affordable when it starts** (token spent elsewhere, bank expired) is judged as an ordinary day (Task 3 test `replay: an unaffordable cheat day is judged normally`).
5. **Second workout on the same day / workouts past midnight** count per session and belong to the start-time day (Task 2 test `planDays: two sessions one day`, Task 4 test `groupByDay: uses start_time in tz`).

---

### Task 1: `activity_days` table

**Files:**
- Modify: `supabase/schema.sql` (new section after day reviews)

- [ ] **Step 1: Add the table** with columns exactly as the spec's data table: `user_id uuid not null references auth.users(id) on delete cascade`, `day date not null`, `workouts jsonb not null default '[]'`, `minutes int not null default 0`, `burn_kcal int not null default 0`, `source text not null default 'hevy'`, `synced_at timestamptz not null default now()`, `primary key (user_id, day)`. Enable RLS; one policy `activity_days_select_own` for select to authenticated using `((select auth.uid()) = user_id)`, preceded by `drop policy if exists`. No write policies.
- [ ] **Step 2: Apply to the live project** with the Supabase MCP `apply_migration` (name `activity_days`), or, if that tool is unavailable, stop and ask the user to run the section in the SQL editor. Verify with `list_tables` that `activity_days` exists with RLS enabled.
- [ ] **Step 3: Commit** `feat(db): activity_days table for synced training`.

### Task 2: `activity.js`, usual sessions and per-day targets

**Files:**
- Create: `pwa/activity.js`
- Test: `tests/activity.test.mjs`

**Interfaces:**
- Consumes: `addDays(key, n)`, `dateFromKey(key)` from `pwa/ui.js`. `activity.js` does not import `game.js` (`game.js` imports it); goal-history lookups stay in `game.js`, which passes `U` per week in through `usualForWeek`.
- Produces:
  - `SHIFT_KCAL = 200`, `USUAL_BY_ACTIVITY = { sedentary: 0, light: 2, moderate: 4, active: 6, very_active: 10 }`, `MIN_BANK_KCAL = 100`.
  - `usualSessions(goals, fallbackActivity) -> number`: `goals.usual_sessions` when it is a finite number, else `USUAL_BY_ACTIVITY[fallbackActivity] ?? 0`.
  - `weekStart(key) -> 'YYYY-MM-DD'`: the Monday on or before `key`.
  - `planDays(rows, usualForWeek) -> Map<key, DayPlan>`. `rows`: `[{ day, workouts: [{ id, start_time, burn_kcal }] }]`. `usualForWeek(mondayKey) -> number`. `DayPlan = { usual, extra, eatBack, deposit, sessions: [{ id, usual: boolean }] }`. Sessions are ordered by `start_time` within each Mon–Sun week; the first U are usual. `eatBack = round(0.5 × burn)` summed over extras, `deposit` = the remaining half.
  - `adjustTargets(goals, plan, U) -> { goals, delta, reason }`. `plan` may be undefined (rest day). `delta = −round5(SHIFT × U / 7) + SHIFT × plan.usual + plan.eatBack`. Carbs change by `delta / 4` g, floored at 50 % of `goals.carbs_g`; when the floor binds, the calorie delta is limited to `4 × (actual carb change)`. Protein, fat, fibre unchanged. `reason`: `'extra'` if `plan.extra > 0`, else `'training'` if `plan.usual > 0`, else `'rest'`. Goals without `calories` return unchanged with `delta 0`.

- [ ] **Step 1: Write failing tests** in `tests/activity.test.mjs`:
  - `usualSessions prefers goals.usual_sessions`: `usualSessions({ usual_sessions: 3 }, 'moderate') === 3`; `usualSessions({}, 'moderate') === 4`; `usualSessions({}, null) === 0`.
  - `weekStart`: `'2026-12-09'` (Wed) → `'2026-12-07'`; `'2026-12-13'` (Sun) → `'2026-12-07'`; `'2026-12-14'` → `'2026-12-14'`.
  - `planDays: first U per week are usual`: U = 2, sessions Mon, Wed, Fri (burn 300 each) → Mon/Wed `usual 1`, Fri `extra 1, eatBack 150, deposit 150`; next Monday is usual again.
  - `planDays: two sessions one day`: U = 4, two sessions on one day → `usual 2` on that day.
  - `adjustTargets` with `G = { calories: 2200, protein_g: 150, carbs_g: 240, fat_g: 70 }`, U = 4: rest → `delta −115`, `carbs_g 211.25`→ rounded to 211, `reason 'rest'`; one usual → `delta 85`; one extra with eatBack 180 → `delta 65`, `reason 'extra'`.
  - `adjustTargets: carb floor`: `{ calories: 2000, carbs_g: 100 }`, U = 10, rest day → uncapped cut −285 kcal would take carbs to 28.75 g, so carbs stop at 50 and `delta === -200`, `goals.calories === 1800`.
  - `adjustTargets: no calorie goal` returns the same goals, `delta 0`.
- [ ] **Step 2: Run** `node --test tests/activity.test.mjs` → FAIL (module not found).
- [ ] **Step 3: Implement `pwa/activity.js`** per the interfaces; `round5 = x => Math.round(x / 5) * 5`; round targets to whole grams and kcal. Header comment cites the spec.
- [ ] **Step 4: Run** `node --test tests/` → all pass.
- [ ] **Step 5: Commit** `feat: activity.js, usual sessions and per-day target shifts`.

### Task 3: Replay with targets, tokens, bank and cheat days

**Files:**
- Modify: `pwa/game.js` (`replay`, `judgeDay` call site, `BADGES`, `celebrationsDue`)
- Test: `tests/game.test.mjs` (new section)

**Interfaces:**
- Consumes: Task 2 (`usualSessions`, `weekStart`, `planDays`, `adjustTargets`, `MIN_BANK_KCAL`).
- Produces: `replay(entries, history, now, opts = {})` with `opts = { activityRows = [], activityFrom = null, fallbackActivity = null, cheatDays = [] }` (`cheatDays: [{ day }]`). Existing callers with three arguments behave exactly as now. Added to the result:
  - `targets: Map<key, { goals, delta, reason }>` for every key from `activityFrom` through tomorrow (only when `activityFrom` is set).
  - `today.goals` = adjusted goals; `today.adjust = { delta, reason } | null`; `today.cheat = { ceiling } | null` (valid scheduled cheat today); `today.status` gains `'cheat'` (over normal bands, within ceiling).
  - `days` state `'cheat'`.
  - `tokens` (held, 0–3), `tokensEarned` (lifetime, including lost), `hitsTowardToken` (0–9), `bank` (kcal at the start of tomorrow), `week = { sessions, usual, hits }` for the current week, `cheatPlan: [{ day, valid, ceiling }]` for today/tomorrow redemptions, `canCheat = { today: string|null, tomorrow: string|null }` — `null` when allowed, else the reason text: `'No cheat days collected yet'` or `'Bank more extra training first'`.
  - `BADGES` gains `{ id: 'treat_day', name: 'Treat day', desc: 'Enjoy your first cheat day', icon: 'b-treat' }`.
  - `celebrationsDue` returns `newTokens` (number) and `nextSeen.tokens_earned`; a `seen` without `tokens_earned` takes the current value and celebrates nothing.

Rules (from the spec; apply only to days ≥ `activityFrom`):
- Per week, `U = usualSessions(goalsForDay(history, monday), fallbackActivity)` (`monday` clamped to the first history day).
- Day goals = `adjustTargets(goalsForDay(history, key), plan, U).goals`; `judgeDay` gets these.
- Bank at the start of day D = sum of `deposit` on days in `[D−14, D−1]` after the most recent spend day.
- A redemption for D is valid when, at the start of D, `tokens ≥ 1` and `bank ≥ 100`. Ceiling = `target.calories + min(bank, 0.5 × base calories)`.
- Judging a valid cheat day: normal hit → `hit` (nothing spent). Else if not unresolved: calories ≤ ceiling and protein ≥ 90 % (or no protein goal) → `cheat` (streak unchanged, `tokens−1`, bank → 0, badge `treat_day`); otherwise → miss path (freeze rule) with `tokens−1`, bank → 0.
- Earning: each hit on/after `activityFrom` increments a counter; every 10th → +1 token. A week whose Monday ≥ `activityFrom` and whose Sunday < today: `U > 0 && sessions ≥ U && hits ≥ 5` → +1 token. Earned with 3 held → lost (still counted in `tokensEarned`).

- [ ] **Step 1: Write failing tests** (new section `/* ---------- activity and cheat days ---------- */`), reusing the file's `meal`, `daysOf`, `at`, `done` helpers:
  - `replay: no activity opts is unchanged` — same result for `replay(e, H, NOW)` and `replay(e, H, NOW, {})` on `streak`, `days`, `xp`.
  - `replay: days before activityFrom are unchanged` — rows on earlier days don't change those days' states.
  - `replay: rest-day target judges the day` — U = 4 (`goals.usual_sessions: 4`), base 2000, eating 1990 on a rest day → `hit` (target 1885, 1990 ≤ 2073.5); eating 1640 → `miss` (< 0.9 × 1885).
  - `replay: U follows goal history` — U 4 for the first goal period, 0 for the second; days in each week use their own U.
  - `replay: 10 hit days earn a token` and `replay: tokens cap at 3` (40 hit days → `tokens 3`, `tokensEarned 4`).
  - `replay: strong week earns a token` — U 2, two sessions and 5 hits in a finished week → +1.
  - `replay: cheat day within ceiling keeps the streak` — token held, bank 600 (extra sessions), cheat day at base + 500 → state `cheat`, streak equal before and after, `tokens` −1, `bank` 0, badge `treat_day`.
  - `replay: cheat day eaten within normal bands refunds` — state `hit`, tokens unchanged.
  - `replay: over the ceiling is a miss and spends the token`.
  - `replay: an unaffordable cheat day is judged normally` — no token held → day judged as usual, nothing spent.
  - `replay: bank expires after 14 days` — deposit 20 days before → `bank 0`.
  - `celebrationsDue: newTokens` — seen `tokens_earned: 1`, replay `tokensEarned: 2` → `newTokens 1`; seen without the field → `newTokens 0`.
- [ ] **Step 2: Run** `node --test tests/game.test.mjs` → new tests FAIL.
- [ ] **Step 3: Implement** in `game.js`: build `plans = planDays(activityRows, usualForWeek)` once; inside the day loop use adjusted goals for keys ≥ `activityFrom`; track tokens, hit counter, bank deposits/spends, week counters (finalize a week when the loop passes its Sunday); compute today/tomorrow targets, `canCheat`, `cheatPlan`, `today.cheat` and `'cheat'` status after the loop. Update the header comment's rules list.
- [ ] **Step 4: Run** `node --test tests/` → all pass.
- [ ] **Step 5: Commit** `feat(game): activity-adjusted judging, cheat tokens and bank`.

### Task 4: Server sync into `activity_days`

**Files:**
- Modify: `pwa/api/_hevy.js`, `pwa/api/hevy.js`, `pwa/api/nightly-review.js`
- Test: `tests/hevy.test.mjs`

**Interfaces:**
- Consumes: `localDate(date, tz)`, `dayBounds(dayStr, tz)`, `validTimeZone(tz)` from `_shared.js`; `addDays` logic is local (don't import `ui.js` server-side; write a small UTC-based `addDaysKey(key, n)` in `_hevy.js`).
- Produces:
  - `workoutKind(w) -> 'strength' | 'cardio'`: cardio when more than half the non-warmup sets have distance or duration and none has weight.
  - `estimateBurn(minutes, kind, weightKg) -> number`: `round((MET − 1) × weightKg × min(minutes, 180) / 60)`, MET 5.0 / 7.0; `weightKg` falls back to 70 when not in 30–300.
  - `groupByDay(rawWorkouts, tz, weightKg) -> Map<day, { workouts: [{ id, title, start_time, minutes, burn_kcal, kind }], minutes, burn_kcal }>` keyed by `localDate(new Date(start_time), tz)`.
  - `syncActivity(supabase, user, rawWorkouts, fromDay, log) -> Promise<number>`: deletes this user's rows with `day >= fromDay`, upserts groups with `day >= fromDay`, returns rows written. Every query filters `user_id = user.id`.
  - `syncFromDay(supabase, user, todayKey) -> Promise<string>`: if the user has no rows, the Monday of `todayKey`'s week; else `addDaysKey(todayKey, −3)`.
  - `summarizeWorkout` additionally returns `kind` and `burn_kcal` when given `weightKg` (second param, optional).
  - `/api/hevy` response unchanged in shape; `workouts[]` items gain `kind`, `burn_kcal`; it syncs first, fetching once from `min(7 days ago, start of fromDay)`.
  - `nightly-review` syncs the Hevy account (`hevyAllowed(user)`) before reviewing; a sync error is logged and the review continues.

- [ ] **Step 1: Write failing tests**:
  - `workoutKind`: weighted sets → `'strength'`; all duration/distance sets → `'cardio'`.
  - `estimateBurn(60, 'strength', 80) === 320`; `estimateBurn(60, 'cardio', 80) === 480`; `estimateBurn(300, 'strength', 80) === 960` (capped at 180 min); `estimateBurn(60, 'strength', undefined) === 280`.
  - `groupByDay: uses start_time in tz` — a workout starting `2026-12-09T19:00:00Z` lands on `'2026-12-10'` in `Asia/Kolkata` and `'2026-12-09'` in `UTC`; two workouts that day sum minutes and burn.
- [ ] **Step 2: Run** `node --test tests/hevy.test.mjs` → FAIL.
- [ ] **Step 3: Implement** the functions in `_hevy.js`; wire `hevy.js` (tz from `user.user_metadata.tz` if valid else `'UTC'`; weight from `user.user_metadata.profile.weight_kg`) and `nightly-review.js` (the schedule already lists users; for `hevyAllowed(u)` fetch with `workoutsSince(start of syncFromDay)` then `syncActivity`). Log `synced` with row count.
- [ ] **Step 4: Run** `node --test tests/` → pass. Smoke-test the handler as before (405 on GET, 401 without token).
- [ ] **Step 5: Commit** `feat(api): sync Hevy workouts into activity_days`.

### Task 5: Client data and metadata wiring

**Files:**
- Modify: `pwa/db.js`, `pwa/app.js`, `pwa/calc.js`

**Interfaces:**
- Consumes: Task 3 `replay` opts; Task 2 `USUAL_BY_ACTIVITY`.
- Produces (`FoodAPI`):
  - `listActivity() -> Promise<[{ day, workouts, minutes, burn_kcal }]>` (all of the user's rows, ordered by day; RLS scopes them).
  - `saveCheatDays(list)`, `saveActivityFrom(key)` — `updateUser({ data: { cheat_days } })` / `{ activity_from }`, `assertOk`.
- App state: `activityRows`, `activityFrom`, `cheatDays` from metadata in `applyMetadata`; reset on sign-out.

- [ ] **Step 1:** `refresh()` loads entries and `listActivity()` in parallel (activity failure → keep previous rows, log a warning). If rows exist and `activityFrom` is null, set it to today's key and save it.
- [ ] **Step 2:** Pass `{ activityRows, activityFrom, fallbackActivity: profile?.activity, cheatDays }` to `replay`.
- [ ] **Step 3:** After `loadWorkouts` succeeds (it triggers the server sync), reload `listActivity()`; if the rows' `day:burn_kcal` signature changed, call `refresh()` (the 5-minute TTL stops a loop).
- [ ] **Step 4:** Keep `usual_sessions` in goals: `sanitizeGoals` (`app.js:642`) passes through an integer 0–14 `usual_sessions`; the manual goals form copies `goals.usual_sessions` like `fiber_g`; `calc.js` `save()` sets `usual_sessions: USUAL_BY_ACTIVITY[p.activity] ?? 0`.
- [ ] **Step 5:** `useCheatDay(day)` / `cancelCheatDay(day)` in `app.js`: update `cheatDays` (one entry per day; never prune by age, the replay re-judges every past cheat day from them), save, `refresh()`, toast.
- [ ] **Step 6: Verify** `node --check` on changed files and `node --test tests/` pass.
- [ ] **Step 7: Commit** `feat: load activity and cheat days into the replay`.

### Task 6: Screens

**Files:**
- Modify: `pwa/screens.js`, `pwa/app.js`, `pwa/diary.js`, `pwa/celebrate.js`, `pwa/index.html`, `pwa/styles.css`

**Interfaces:**
- Consumes: replay fields from Task 3; `useCheatDay`, `cancelCheatDay` from Task 5.
- Produces: `cheatCard(r, { onUse, onCancel }) -> HTMLElement` in `screens.js`; overlay kind `'token'` in `celebrate.js`; symbol `b-treat` in `index.html`.

- [ ] **Step 1: Today.** Gauge, macro bars and chip use `r.today.goals` (already adjusted). Under the gauge, when `r.today.adjust` is set and `delta ≠ 0`: "Training day +N kcal" / "Rest day −N kcal" / "Extra session +N kcal". When `r.today.cheat`: gauge measures against `ceiling`, chip reads "Cheat day", status `cheat` styled like `on_track` with the turmeric wash.
- [ ] **Step 2: Training card.** Each workout row shows `~N kcal` from `burn_kcal` and a `usual` / `extra` tag from the replay's plan for that day (pass a `Map<workoutId, boolean>` from `app.js`).
- [ ] **Step 3: Progress → Cheat days** (`cheatCard`), only when `activityRows.length`: 3 token tiles (🍕 icon `b-treat`, filled when held), "`hitsTowardToken`/10 hit days to the next", "This week: `sessions`/`usual` sessions · `hits`/5 hit days" (hidden when `usual` is 0), "Bank: N kcal", button "Use a cheat day" opening a sheet with Today / Tomorrow (each disabled with its `canCheat` reason, else showing the ceiling). A scheduled day from `cheatPlan` shows with Cancel. "Collection full" when `tokens === 3`.
- [ ] **Step 4: Diary.** `st-cheat` cell style with a 🍕 mark; aria label `'cheat day'`.
- [ ] **Step 5: Celebrations.** `checkCelebrations` includes `due.newTokens`; for each, `queueOverlay('token', { tokens: lastReplay.tokens })` with copy "Cheat day earned! You hold N of 3." and confetti.
- [ ] **Step 6: Verify in the browser** (`pwa-vercel` launch config, signed in, or the static server with rendering helpers called from the console if sign-in isn't possible): Today line, Training tags, Progress card, sheet, Diary mark, light and dark. Screenshot.
- [ ] **Step 7: Commit** `feat(ui): training-day targets and cheat-day collection`.

### Task 7: Ship

**Files:**
- Modify: `pwa/sw.js`, `pwa/README.md`, `CLAUDE.md`

- [ ] **Step 1:** Bump `CACHE_VERSION`; add `'activity.js'` to `SHELL`.
- [ ] **Step 2:** README: `activity_days` in the data model; the training-day rules, tokens and bank in the feature list (point to the spec); `/api/hevy` sync note. CLAUDE.md: the server code list now includes `api/hevy.js` and friends; `activity.js` in the pure-module test list.
- [ ] **Step 3: Run** `node --test tests/` → all pass.
- [ ] **Step 4: Commit** `docs: activity targets and cheat days`.
