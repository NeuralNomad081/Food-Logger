# Gamified Redesign Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn Food Logger into a tab-based, Duolingo-style app: a goal-based streak with freezes, XP, levels, badges, celebration animations and a visual refresh.

**Architecture:** All game state is derived by a pure replay in a new `pwa/game.js` (unit-tested with `node --test`). The only stored game data is `goal_history` and `game_seen` in Supabase auth `user_metadata`. The UI becomes four tab screens (Today, Log, Progress, Profile) plus the existing editor, rendered by `app.js` and a new `pwa/screens.js`. Celebrations live in a new `pwa/celebrate.js`.

**Tech Stack:** Vanilla ES modules, no build. Supabase JS (CDN), CSS animations, Web Animations API, canvas confetti written in-house. Node 26 `node:test` for pure modules.

**Spec:** `docs/superpowers/specs/2026-12-09-gamified-redesign-design.md`

## Global Constraints

- Zero build: no bundler, framework, TypeScript or animation library. New shell files go in `SHELL` in `pwa/sw.js`, and `CACHE_VERSION` is bumped (currently `'v8'`; make it `'v9'` in the last task that touches the shell, and only once).
- No schema change. Game data lives in `user_metadata.goal_history` and `user_metadata.game_seen`. `user_metadata.goals` stays the current goal set.
- Data access goes through `FoodAPI` (`pwa/db.js`) using `assertOk`. Client logging uses `createLogger(scope)`, never `console.*`.
- Days are **local** calendar days keyed `'YYYY-MM-DD'`.
- Hit bands: calories within ±10% of target inclusive; protein ≥ 90% of target; carbs ≤ 110%; fat ≤ 110%. Unset goals are ignored.
- Freezes: +1 each time the streak reaches a multiple of 7, max 2. A miss consumes one if held.
- XP: +10 per meal, max 4 meals counted per day; +50 per `hit` day; plus a streak bonus of `min(50, 5 * streakAfterThisHit)` on each `hit` day.
- Levels: displayed level starts at 1 with 0 XP. Reaching level L needs `50 * (L-1) * L` total XP, so 100 XP gives level 2, 300 gives 3, 600 gives 4.
- Unresolved past day D stays `unresolved` while today ≤ D+3, and is judged on analyzed meals only from D+4.
- Streak celebrations are a next-morning reveal: "Yesterday you hit your goals!". Today is never judged.
- Keep OTP sign-in, add/edit/delete, re-estimate, food swap, barcodes, lightbox and export working.
- All motion respects `prefers-reduced-motion: reduce`: no confetti, count-ups or stagger, and overlays only fade.
- Work on branch `feat/gamified-redesign`, not `main`.

## Review Focus

1. **DST and month boundaries.** `addDays('2026-03-08', 1)` must be `'2026-03-09'` in any timezone, and the replay must not skip or double a day across DST. Test in Task 1.
2. **Goals set but no entries yet / history starting today.** `migrateGoalHistory` with zero entries uses today, and the replay returns streak 0 with no errors. Tests in Tasks 1 and 3.
3. **Analysis with missing or non-numeric values** (`calories: null`, `"12"`). These count as numbers or 0, never `NaN` in totals or verdicts. Test in Task 2.
4. **Failed `game_seen` save (offline).** The same celebration must not replay on every open. `celebrationsDue` is pure, and app code also mirrors `game_seen` to `localStorage` (`foodlog:game_seen:<userId>`) and uses the newer of the two. Handled in Task 9, with a test of `mergeSeen` there.
5. **Back-dated or edited old meal lowers the streak.** `celebrationsDue` reports `streakLost` and never re-celebrates days already celebrated after recovery: streak gains are measured against `seen.streak`, which is lowered on a loss. Test in Task 4.

---

## File structure

| File | Responsibility |
|---|---|
| `pwa/game.js` (new) | Pure game logic: day keys, goal history, verdicts, replay, XP/levels, badges, celebration diff. No DOM, no imports except `NUTRIENT_KEYS` from `nutrition.js`. |
| `pwa/nutrition.js` | Add `foodShares(foods)` for the flower chart. |
| `pwa/db.js` | `saveGoals` maintains `goal_history`; new `saveGameSeen`. |
| `pwa/screens.js` (new) | DOM renderers for Today, Log, Progress, Profile screens and shared widgets (gauge, bars, week strip, flower). Receives data, returns nodes. |
| `pwa/celebrate.js` (new) | Confetti canvas, overlay queue, XP float, count-up helper, reduced-motion check. |
| `pwa/app.js` | Tab routing, data loading, wiring; keeps editor/auth/analysis logic. Old `renderLog`/`daySummary`/`mealRow` move into `screens.js`. |
| `pwa/index.html` | Tab bar, four screen containers, overlays root, new icon symbols; header icons removed. |
| `pwa/styles.css` | Rewritten tokens (flame, ice, macro colors, shadows, radii), screens, motion. |
| `pwa/sw.js` | `SHELL` += `game.js`, `screens.js`, `celebrate.js`; `CACHE_VERSION = 'v9'`. |
| `tests/game.test.mjs` (new) | Unit tests for `game.js`. |
| `tests/nutrition.test.mjs` | Add `foodShares` tests. |

Entry shape (from `rowToEntry`): `{ id, timestamp: ms, meal, tags, note, imagePath, thumbPath, barcodes, analysis }`. Test fixtures build entries with a helper `meal(dayKey, hour, analysis)` that returns `{ id, timestamp: new Date(\`${dayKey}T${hh}:00\`).getTime(), meal:'lunch', tags:[], analysis }`, where `done(kcal,p,c,f)` → `{status:'done', calories:kcal, protein_g:p, carbs_g:c, fat_g:f}`.

---

### Task 1: Day keys and goal history

**Files:**
- Create: `pwa/game.js`
- Create: `tests/game.test.mjs`

**Interfaces:**
- Produces:
  - `dayKey(t: number|Date): string`: local `'YYYY-MM-DD'`
  - `addDays(key: string, n: number): string`: calendar arithmetic via `Date` at local noon and `setDate`, never `± 86400000`
  - `goalsForDay(history: GoalRecord[], key: string): object|null`: last record with `from <= key`, or `null`
  - `upsertGoalHistory(history: GoalRecord[], key: string, goals: object): GoalRecord[]`: replace the record with the same `from` or insert, sorted ascending; returns a new array
  - `migrateGoalHistory(meta: {goals?, goal_history?}, entries: Entry[], now: number): GoalRecord[]`: returns `meta.goal_history` if it is a non-empty array; else, if `meta.goals?.calories`, `[{from: dayKey(oldest entry or now), goals: meta.goals}]`; else `[]`
  - `GoalRecord = { from: string, goals: {calories?, protein_g?, carbs_g?, fat_g?} }`

- [ ] **Step 1: Write failing tests** in `tests/game.test.mjs`:
  - `dayKey(new Date(2026, 0, 5, 23, 59))` → `'2026-01-05'`
  - `addDays('2026-03-08', 1)` → `'2026-03-09'`; `addDays('2026-12-31', 1)` → `'2027-01-01'`; `addDays('2026-03-01', -1)` → `'2026-02-28'`
  - `goalsForDay([{from:'2026-01-01',goals:{calories:2000}},{from:'2026-02-01',goals:{calories:1800}}], '2026-01-31').calories` → `2000`; for `'2026-02-01'` → `1800`; for `'2025-12-31'` → `null`
  - `upsertGoalHistory` with an existing `from` replaces it (length unchanged), and with a new earlier `from` inserts it sorted
  - `migrateGoalHistory({goals:{calories:2000}}, [entryOn('2026-11-02'), entryOn('2026-12-01')], now)` → `[{from:'2026-11-02', goals:{calories:2000}}]`; with zero entries → `from = dayKey(now)`; with no calorie goal → `[]`; with an existing non-empty `goal_history` → returned unchanged
- [ ] **Step 2: Run** `node --test tests/game.test.mjs`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement** the five functions in `pwa/game.js`.
- [ ] **Step 4: Run** `node --test tests/game.test.mjs`. Expected: all pass.
- [ ] **Step 5: Commit** `feat(game): day keys and goal history`

### Task 2: Day verdicts and today's status

**Files:**
- Modify: `pwa/game.js`, `tests/game.test.mjs`

**Interfaces:**
- Consumes: `NUTRIENT_KEYS` from `pwa/nutrition.js`.
- Produces:
  - `dayTotals(entries: Entry[]): {calories, protein_g, carbs_g, fat_g, pending: number, meals: number}`: sums `done` analyses with `Number(x) || 0`; `pending` counts entries whose analysis is not `done`
  - `judgeDay(entries: Entry[], goals: object|null, {resolveNow?: boolean} = {}): {verdict: 'hit'|'miss'|'unresolved'|'paused', totals, proteinMet: boolean|null}`
    - `goals` null or without `calories` → `'paused'`
    - `entries.length === 0` → `'miss'`
    - `totals.pending > 0 && !resolveNow` → `'unresolved'`
    - otherwise `'hit'` if all set goals are within the bands (Global Constraints), else `'miss'`
    - `proteinMet` = `null` if there's no protein goal, else `protein ≥ 0.9 * goal`
  - `todayStatus(entries: Entry[], goals: object|null): 'no_goal'|'needs_fix'|'over'|'under'|'on_track'`: in this order: no calorie goal → `no_goal`; pending > 0 → `needs_fix`; calories > 1.1×goal or carbs/fat > 1.1×goal → `over`; would be `hit` → `on_track`; else `under`.

- [ ] **Step 1: Write failing tests:**
  - goals `{calories:2000, protein_g:100, carbs_g:250, fat_g:70}`:
    - entries totalling 1800/90/250/70 → `hit` (edges inclusive)
    - 2201 kcal → `miss`; 1799 kcal → `miss`; protein 89 → `miss`; fat 77.1 → `miss`
  - goals `{calories:2000}` only, with a 2000-kcal day and protein 5 → `hit` and `proteinMet === null`
  - no entries → `miss`; one pending entry → `unresolved`; the same with `{resolveNow:true}` → judged on the done entries only
  - goals without calories → `paused`
  - an analysis with `calories:null, protein_g:'12'` → totals `0` and `12`, never `NaN` (Review Focus 3)
  - `todayStatus` returns each of the five values for a constructed case
- [ ] **Step 2: Run** `node --test tests/game.test.mjs`. Expected: new tests FAIL.
- [ ] **Step 3: Implement** `dayTotals`, `judgeDay`, `todayStatus`.
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(game): day verdicts and live status`

### Task 3: Streak replay

**Files:**
- Modify: `pwa/game.js`, `tests/game.test.mjs`

**Interfaces:**
- Produces: `replay(entries: Entry[], history: GoalRecord[], now: number): Replay` where

```
Replay = {
  streak, best, freezes,                    // numbers
  days: Map<string, 'hit'|'miss'|'frozen'|'unresolved'|'paused'|'before'|'today'>,
  today: { key, status /* todayStatus */, totals, goals },
  firstKey: string|null,                    // history[0].from, or null
  xp, level, levelInto, levelNeeded,         // filled in Task 4
  badges: Set<string>,                       // filled in Task 4
  mealsLogged: number,
}
```

- Algorithm: group entries by `dayKey`. If `history` is empty, every day with entries is `'before'` and streak is 0. Otherwise iterate `key` from `history[0].from` to `addDays(today,-1)` using `addDays`. For each key: `goals = goalsForDay`, `resolveNow = dayKey(now) > addDays(key, 3)`, then `judgeDay`, then the transitions from the spec (hit/miss/frozen/unresolved/paused). Days before `firstKey` that have entries are `'before'`. Today gets `'today'`. Also track `best`.

- [ ] **Step 1: Write failing tests** (fix `now` to `2026-12-20T10:00` local; history `[{from:'2026-12-01', goals:{calories:2000}}]`):
  - 5 hit days 12-15..12-19 with no data before them → misses from 12-01 to 12-14 reset the streak, so the result is `streak 5`, `best 5`, `freezes 0`
  - 7 consecutive hits ending 12-19 → `freezes 1`; 14 → `freezes 2`; 21 → still `2`
  - 7 hits, then a miss, then 2 hits → `streak 9`, the miss day is `'frozen'`, `freezes 0`
  - a day with a pending entry on 12-18 (now 12-20, within 3 days) → `'unresolved'`, streak unchanged across it; with now = 12-22 the same day is judged (`'miss'` if done meals are under goal)
  - a history record `{from:'2026-12-10', goals:{protein_g:100}}` (no calories) → days 12-10..12-19 are `'paused'`, so the streak survives them
  - a goal change mid-history: 12-01 `{calories:2000}`, 12-10 `{calories:1500}`; a 2000-kcal day on 12-05 is `hit` and on 12-12 is `miss`
  - empty `history` with entries → `streak 0`, those days are `'before'`
  - zero entries and history from today → `streak 0`, no throw (Review Focus 2)
  - DST: history from `'2026-03-01'`, `now` `'2026-03-15'`, hits every day → `days` has exactly 14 judged keys including `'2026-03-08'` and `'2026-03-09'` (Review Focus 1)
- [ ] **Step 2: Run** the tests. Expected: FAIL.
- [ ] **Step 3: Implement** `replay` (leave xp/level/badges as `0`/`1`/`new Set()` placeholders, which Task 4 fills).
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(game): streak replay with freezes`

### Task 4: XP, levels, badges and the celebration diff

**Files:**
- Modify: `pwa/game.js`, `tests/game.test.mjs`

**Interfaces:**
- Produces:
  - `levelForXp(xp: number): {level, into, needed}`: `level` per Global Constraints; `into` = xp minus the current level's threshold; `needed` = next threshold minus the current one
  - `BADGES: Array<{id, name, desc, icon}>` with ids exactly `first_bite, on_target, streak_3, streak_7, streak_14, streak_30, streak_100, protein_pro, shutterbug, comeback` (names and conditions from the spec table; `icon` is a sprite id like `'b-flame'` for Task 6)
  - `replay` now fills `xp`, `level`, `levelInto`, `levelNeeded`, `badges`, `mealsLogged`. Meal XP includes today; hit XP only judged days. `streak_N` badges trigger on the running streak reaching N at any point (not just the current one). `protein_pro` needs 7 consecutive judged days (`hit`/`miss`/`frozen`) with `proteinMet === true`; `unresolved`/`paused`/`before`/`proteinMet null` break the run. `comeback` is a hit directly after a reset, where a reset means a miss with no freeze while the streak was > 0.
  - `GameSeen = { streak: number, level: number, badges: string[] }`
  - `celebrationsDue(r: Replay, seen: GameSeen|null): {firstRun: boolean, streakGain: {from, to}|null, streakLost: boolean, levelUps: number[], newBadges: string[], nextSeen: GameSeen}`
    - `seen` null → `firstRun: true`, nothing else, `nextSeen` = current state
    - `r.streak > seen.streak` → `streakGain {from: seen.streak, to: r.streak}`
    - `r.streak < seen.streak` → `streakLost: true` (no gain)
    - `levelUps` = levels in `(seen.level, r.level]`
    - `newBadges` = derived badges not in `seen.badges`
    - `nextSeen = {streak: r.streak, level: max(seen.level, r.level), badges: union}`
  - `mergeSeen(a: GameSeen|null, b: GameSeen|null): GameSeen|null`: picks the one with the higher `level + badges.length`; on a tie, the one with the higher streak. Used to reconcile `user_metadata` and `localStorage` (Review Focus 4).

- [ ] **Step 1: Write failing tests:**
  - `levelForXp(0)` → `{level:1, into:0, needed:100}`; `99` → level 1; `100` → `{level:2, into:0, needed:200}`; `300` → level 3; `600` → level 4
  - XP: one hit day with 5 meals → `40 + 50 + 5 = 95`; a 10-day hit streak's 10th day gives a bonus of `50`, and the 11th day is also capped at `50`
  - badges: the first meal → `first_bite`; 3 hits → `streak_3`; a streak of 7 then a reset to 1 → still has `streak_7`, and the next hit after the reset has `comeback`; 7 days protein ≥ 90% → `protein_pro`, with a `paused` day in the middle → not earned
  - `celebrationsDue(r, null).firstRun === true` and has no gains
  - seen `{streak:4, level:2, badges:['first_bite']}` vs replay streak 6, level 3, badges + `streak_3` → `streakGain {from:4,to:6}`, `levelUps [3]`, `newBadges ['streak_3']`
  - loss then recovery (Review Focus 5): seen streak 9, replay 2 → `streakLost`, `nextSeen.streak 2`; next call with replay 3 and that `nextSeen` → `streakGain {from:2,to:3}`
  - a level never goes down: seen level 5, replay level 4 → `nextSeen.level 5`, `levelUps []`
  - `mergeSeen(null, x) === x`; it picks the higher level
- [ ] **Step 2: Run** the tests. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `node --test tests/`. Expected: the whole suite PASS.
- [ ] **Step 5: Commit** `feat(game): xp, levels, badges, celebration diff`

### Task 5: Food shares for the flower chart

**Files:**
- Modify: `pwa/nutrition.js`, `tests/nutrition.test.mjs`

**Interfaces:**
- Produces: `foodShares(foods: Food[], max = 6): Array<{name, calories, pct}>`. Drops foods with calories ≤ 0 or non-finite. Sorts by calories descending. If there are more than `max` foods, keeps `max-1` and folds the rest into `{name:'Other'}`. `pct` values are integers that sum to exactly 100 (largest-remainder rounding). Returns `[]` when the total is 0.

- [ ] **Step 1: Write failing tests:** 3 foods of 300/100/100 → pcts `[60,20,20]`; 8 foods → length 6, last named `'Other'`; pcts always sum to 100 for `[1,1,1]` (→ `[34,33,33]`); all-zero → `[]`.
- [ ] **Step 2: Run** `node --test tests/nutrition.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it. Expected: PASS.
- [ ] **Step 5: Commit** `feat(nutrition): food shares for breakdown chart`

### Task 6: Data layer and the app shell with tabs

**Files:**
- Modify: `pwa/db.js:89-100`, `pwa/index.html`, `pwa/styles.css`, `pwa/app.js` (`els`, `showView`, init, goals sheet handler)
- Create: `pwa/screens.js` (empty exported renderers for now)

**Interfaces:**
- Consumes: `upsertGoalHistory`, `migrateGoalHistory`, `dayKey` (Task 1).
- Produces:
  - `FoodAPI.saveGoals(goals, goalHistory): Promise<{goals, goal_history}>`: one `updateUser({data:{goals, goal_history}})` call
  - `FoodAPI.saveGameSeen(seen: GameSeen): Promise<void>`: `updateUser({data:{game_seen: seen}})`
  - DOM: `#tab-today`, `#tab-log`, `#tab-progress`, `#tab-profile` (`<section class="screen">`), `<nav class="tabbar">` with buttons `data-tab="today|log|progress|profile"` and the center `#add-btn` FAB, `#overlay-root` for celebrations. The header icons `#goals-btn`/`#export-btn`/`#signout-btn` are removed; the same ids are reused on Profile-screen buttons, so existing handlers keep working.
  - `app.js`: `showTab(name)` sets `location.hash = name`, toggles `hidden` on the screens, sets `aria-current` on the tab, and wraps the swap in `document.startViewTransition` when it exists. On `hashchange` and on init, read the hash (default `today`). `showView('log')` becomes `showView('app')`, which shows the tab bar and the current tab.
  - The goals submit handler computes `upsertGoalHistory(history, dayKey(Date.now()), next)` and calls the new `saveGoals`. The module-level `goalHistory` is initialised in init from `migrateGoalHistory(user_metadata, entries, Date.now())` after entries load. If migration produced history but `user_metadata.goal_history` was missing, it's saved once.
  - Styles: new tokens in `:root` and the dark block: `--flame #F26B1D`, `--flame-soft`, `--ice #4BA3E3`, `--protein #7B5CD6`, `--carbs #E3A21A`, `--fat #E0533D`, `--shadow-card`, `--r-xl 24px`. Contrast is AA in both themes; adjust values if a check fails. Plus tab bar styles with a raised round flame FAB and safe-area bottom padding.

- [ ] **Step 1: Implement** the db.js methods, the HTML shell, tab routing, Profile screen (email, Daily goals, Export, Sign out buttons) and the tokens/tab bar CSS. The Log tab temporarily hosts the existing `renderLog()` output, so the app stays usable.
- [ ] **Step 2: Verify in the browser** (`cd pwa && npx vercel dev`, phone viewport 375×812): sign in with OTP; switching tabs updates the hash and survives a reload; the Profile buttons open goals, export and sign out; saving goals writes `goal_history` (with `?debug=1`, the `saveGoals` debug line in `__foodlogDump()` shows it); no console errors.
- [ ] **Step 3: Run** `node --test tests/`. Expected: PASS.
- [ ] **Step 4: Commit** `feat: tab shell, profile screen, goal history persistence`

### Task 7: Today and Log screens

**Files:**
- Modify: `pwa/screens.js`, `pwa/app.js`, `pwa/styles.css`, `pwa/index.html` (icon symbols)

**Interfaces:**
- Consumes: `replay`, `todayStatus`, `dayTotals` (Tasks 2–4); `FoodAPI.signUrls`.
- Produces, in `screens.js`:
  - `renderToday(root: Element, r: Replay, todayEntries: Entry[], thumbUrls: Map, handlers: {openEditor, openGoals})`
  - `renderLog(root: Element, entries: Entry[], r: Replay, thumbUrls: Map, handlers: {openEditor, openLightbox})` (replaces `app.js`'s `renderLog`/`daySummary`/`mealRow`, which are deleted)
  - Widgets: `gauge(value, goal)` (SVG 240° arc, `stroke-dasharray` animated), `macroBars(totals, goals)`, `weekStrip(r)` (last 7 days ending today; state classes `hit|frozen|miss|unresolved|paused|today`), `statusChip(status)`, `mealCard(entry, thumbUrl, handlers)` (thumb, meal name, tags, kcal and colored P/C/F chips, pending/failed status).
  - `app.js`: `refresh()` loads entries once, computes `replay(entries, goalHistory, Date.now())`, renders all screens and stores `lastReplay`. Every former `renderLog()` call site (goals save, `runAnalysis`, save, delete, init, auth change) calls `refresh()` instead.
- Copy: status chips read `On track`, `Over goal`, `Under goal`, `Fix a meal`. The no-goal card says `Set a calorie goal to start your streak` with the button `Set goals`. The streak card reads `Hit your goals today to make it {streak+1}` and shows ❄ per freeze. The header flame is filled with `{streak}`. When `r.today.status === 'on_track'`, an outlined flame with `{streak+1} pending` sits beside it. The greeting is `Good morning/afternoon/evening` (before 12 / before 17 / after).

- [ ] **Step 1: Implement** the widgets and both screens. Log day headers show a verdict badge from `r.days.get(key)` and keep the totals line.
- [ ] **Step 2: Verify in the browser:** with no goals, Today shows the setup card; after setting goals, the gauge, bars and chip reflect today; adding a meal shows it on Today and Log; a pending analysis shows `Fix a meal` until it's done; editing, deleting and the lightbox work from both screens; dark mode is legible.
- [ ] **Step 3: Commit** `feat: today dashboard and log timeline`

### Task 8: Progress screen

**Files:**
- Modify: `pwa/screens.js`, `pwa/styles.css`, `pwa/index.html` (badge icon symbols, one per `BADGES[].icon`)

**Interfaces:**
- Consumes: `Replay`, `BADGES`, `levelForXp`.
- Produces: `renderProgress(root, r: Replay, seen: GameSeen|null, monthOffset: number, handlers: {setMonth})`. Shows the streak hero (current, best, freezes), month calendar (state classes as in the week strip; prev/next buttons call `setMonth(±1)`; next is disabled at the current month), level card (`Lv {level}`, bar `levelInto/levelNeeded`, total XP), badge grid (earned = `r.badges ∪ seen.badges`; locked ones are greyed with `desc`), and "This week" (hits n/7 over the last 7 judged days, average kcal over days with meals).

- [ ] **Step 1: Implement.**
- [ ] **Step 2: Verify in the browser:** calendar colors match the Log verdicts for the same days; month navigation works; locked badges show their conditions; the level bar matches `levelForXp(r.xp)`.
- [ ] **Step 3: Commit** `feat: progress screen`

### Task 9: Celebrations

**Files:**
- Create: `pwa/celebrate.js`
- Modify: `pwa/app.js`, `pwa/styles.css`, `tests/game.test.mjs` (if `mergeSeen` behaviour changes)

**Interfaces:**
- Consumes: `celebrationsDue`, `mergeSeen`, `BADGES`; `FoodAPI.saveGameSeen`.
- Produces, in `celebrate.js`:
  - `reducedMotion(): boolean`
  - `confetti(opts?: {count?: number, origin?: {x,y}}): void`: a full-viewport canvas, ~120 particles, removed after 2.5 s; a no-op if `reducedMotion()`
  - `countUp(el: Element, from: number, to: number, ms = 700): void`: sets the final value immediately if reduced motion
  - `xpFloat(anchor: Element, amount: number): void`: a `+{amount} XP` chip rising 60 px and fading over 900 ms
  - `queueOverlay(kind: 'streak'|'level'|'badge'|'welcome'|'reset', data): Promise<void>`: renders into `#overlay-root` one at a time; resolves on tap or Escape; vibrates `[30,40,30]` via `navigator.vibrate` if present (not for `reset`)
- Copy:
  - streak: `Yesterday you hit your goals!`, number rolls `from → to`, subline `{to}-day streak`
  - level: `Level {n}!`
  - badge: the badge name + desc
  - welcome: `Welcome to streaks`, showing the current streak, level and badges count
  - reset: `Streak reset. Today's a fresh start.` (a gentle card, no confetti)
- `app.js` `checkCelebrations()`, called at the end of `refresh()` and on `visibilitychange` → visible (which calls `refresh()` first when the day key changed since the last refresh):
  1. `seen = mergeSeen(user_metadata.game_seen, JSON.parse(localStorage['foodlog:game_seen:'+userId]))`
  2. `due = celebrationsDue(lastReplay, seen)`
  3. If any, write `nextSeen` to localStorage **first**, then queue overlays in order welcome → streak/reset → levels → badges.
  4. Call `saveGameSeen(nextSeen)` (on failure, log a warning without a toast; the localStorage copy prevents a replay).
- XP float: after a **new** meal save succeeds, `xpFloat(els.addBtn, 10)` if that day has fewer than 4 meals before the save.

- [ ] **Step 1: Implement** `celebrate.js`, overlay CSS (scale-in, flame flicker keyframes, number roll) and the `app.js` wiring.
- [ ] **Step 2: Verify in the browser:**
  - first load → only the welcome card
  - force a reveal by running `localStorage.setItem('foodlog:game_seen:<id>', JSON.stringify({streak:0,level:1,badges:[]}))` and saving `game_seen` to the same value from the console via `FoodAPI.saveGameSeen`, then reload → the streak/level/badge overlays queue, then don't repeat on the next reload
  - under the browser tool's emulated reduced motion (`matchMedia` override or OS setting), no confetti
- [ ] **Step 3: Commit** `feat: streak, level and badge celebrations`

### Task 10: Editor restyle and food flower

**Files:**
- Modify: `pwa/index.html` (editor markup classes), `pwa/styles.css`, `pwa/screens.js`, `pwa/app.js` (`renderAiBox`)

**Interfaces:**
- Consumes: `foodShares` (Task 5).
- Produces: `flower(shares: ReturnType<foodShares>, thumbUrl: string|null): SVGElement`: one petal per share (rotated `360/n` apart, petal color cycling through the macro and flame tokens at ~35% opacity with a radial gradient), labels `{pct}%` and the name, and the meal thumbnail clipped to a circle in the center. Not rendered when `shares.length < 2` or the analysis is legacy (foods without `calories`).
- The editor becomes a bottom sheet (slides up 280 ms `cubic-bezier(.2,.8,.2,1)`, full height on phones). Food rows become cards with P/C/F chips. All existing ids and behaviour are kept.

- [ ] **Step 1: Implement.**
- [ ] **Step 2: Verify in the browser:** open an analyzed meal → the flower shows correct %s summing to 100; swap a food or change grams → the flower updates; re-estimate, barcode scan/type, delete and save all still work; a new-meal editor without analysis shows no flower.
- [ ] **Step 3: Commit** `feat: editor sheet and food breakdown flower`

### Task 11: Motion polish, cache bump, docs

**Files:**
- Modify: `pwa/styles.css`, `pwa/sw.js`, `pwa/README.md`, `CLAUDE.md`

- [ ] **Step 1:** Add the gauge/bar fill tween on first render, the status-chip pop when `todayStatus` changes between refreshes (compare with the previous `lastReplay.today.status`), card stagger (30 ms, first 8), button press scale `.96`, and a single `@media (prefers-reduced-motion: reduce)` block disabling them.
- [ ] **Step 2:** In `sw.js`, add `'game.js', 'screens.js', 'celebrate.js'` to `SHELL` and set `CACHE_VERSION = 'v9'`.
- [ ] **Step 3:** In the README Architecture section, add the game rules summary and the `goal_history`/`game_seen` metadata keys. In CLAUDE.md, fix "There is no test suite" to `node --test tests/`.
- [ ] **Step 4: Full verification:** `node --test tests/` passes. In the browser at 375×812, light and dark, run through the CLAUDE.md flow (sign in, add entry, wait for analysis, edit, delete, export) on every tab; a reload after the SW update serves `v9`; no console errors.
- [ ] **Step 5: Commit** `chore: motion polish, cache v9, docs`

---

## Amendment (2026-12-09, after commit 6dc8db9 landed on main)

Commit 6dc8db9 added Meals / Diary / Plan tabs, a Diary month calendar with AI day-review scores, a goal calculator (`calc.js`, `saveProfile`) and day-key helpers in `ui.js`. These rulings apply to the tasks above:

- **Tabs:** the bottom bar is Today · Diary · [camera FAB] · Plan · Progress. Today replaces the Meals list. The existing Diary replaces the planned Log tab; its day view reuses `app.js`'s `daySummary`/`mealRow`, which get restyled and gain verdict badges. Profile is a sheet opened from a header button, containing the profile summary, Goal calculator, Quick goals, Export and Sign out.
- **Progress** has no month calendar, since Diary has one. Diary calendar cells gain streak-state markers (flame / ice / miss).
- **Day keys:** `game.js` imports `localDayKey`, `addDays` and `dateFromKey` from `ui.js` (it has no top-level DOM code, so Node can import it) instead of defining its own `dayKey`/`addDays`. Task 1 keeps its tests against those helpers.
- **Goal history** is maintained inside `db.js` for both `saveGoals` and `saveProfile`, reading the current `goal_history` from the session user.
- **Cache:** `CACHE_VERSION` is now `'v9'`; bump it to `'v10'`.
- The AI day-review score is not part of the game.
