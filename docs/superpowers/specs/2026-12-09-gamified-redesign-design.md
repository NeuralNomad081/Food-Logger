# Gamified redesign: goal streaks, tabs, celebrations

Date: 2026-12-09. Status: draft for approval.

## Intent

Food Logger works but feels like a plain diary: one scrolling list of day cards. The owner wants it to feel like Duolingo, an app you come back to because there is a streak to protect, progress to watch and small celebrations when you do well. The visual references (three Dribbble-style shots) show soft white cards on a pale background, a calorie arc gauge, macro progress bars, a week date strip, a meal timeline with thumbnails, a bottom tab bar with a raised center scan button, and a "flower" breakdown of a meal's foods.

**The game is a coach, not a habit tracker.** The owner chose: the streak rewards *eating to your goals*, not merely logging.

## Goals

- A streak that counts days where you ate to your goals, with Duolingo-style forgiveness (streak freezes).
- XP, levels and badges as secondary progress.
- Celebration moments: streak extended, level up, badge unlocked, XP pop on logging.
- A tab-based layout: **Today**, **Log**, center camera FAB, **Progress**, **Profile**.
- A visual refresh in the spirit of the references, with motion throughout, in light and dark mode.

## Non-goals

- Leagues, friends or leaderboards (single-user app; RLS isolates users).
- A mascot character (deferred; needs real illustration work).
- Push notifications or reminders.
- Any change to the analysis pipeline (`api/analyze.js`) or the `entries`/`foods` schema.

## Anti-goals

- Retroactively breaking a streak because the user edited their goals or a photo estimate failed.
- Punishing tone. Copy is encouraging even on a missed day.
- Breaking the existing flows: OTP sign-in in the installed iOS PWA, add/edit/delete meal, re-analyze, food swap panel, barcodes, export.
- Animation that blocks interaction or ignores `prefers-reduced-motion`.

## Constraints (from CLAUDE.md)

- Zero build: vanilla ES modules, no framework, no animation library. CSS animations, the Web Animations API and a small canvas confetti written in-house.
- New shell files go in the `SHELL` list in `sw.js`, and `CACHE_VERSION` gets bumped.
- Data access goes through `FoodAPI` in `db.js`. Client logging goes through `createLogger`.
- No schema change. Extra state lives in auth `user_metadata` next to `goals`.

## Approaches considered

1. **Re-skin in place.** Keep the single list, add a game header and celebrations. Smallest change, but only partly matches the references, and the streak has no real home.
2. **Restructure into tabs (chosen).** Today dashboard, Log timeline, Progress screen, Profile, center FAB. Matches the references and gives the game a home. Roughly a rewrite of `index.html`/`styles.css` and much of `app.js`'s rendering.
3. **Tabs plus a mascot.** Same as 2 with an animated SVG character. Dropped for now: a good mascot is illustration work, and a weak one cheapens the app.

The owner picked 2.

## Game rules

All game state is **derived by a pure replay over the user's entries**, so it is identical on every device and needs no table. The only stored game data is what cannot be derived (goal history and which celebrations were already shown).

### Day verdict

Each local calendar day gets one verdict, judged against **the goals in effect on that day** (see goal history):

- `hit`: every goal set lands in its band:
  - calories within ±10% of target (inclusive)
  - protein ≥ 90% of target
  - carbs ≤ 110% of target
  - fat ≤ 110% of target
  - a nutrient with no goal is ignored
- `miss`: any set goal is out of band, or the day has no meals at all.
- `unresolved`: the day has at least one entry whose analysis is not `done` (pending or failed). Totals are incomplete, so no verdict.
- `before`: the day is before the first goal history record (no calorie goal yet). Not part of the game.
- Today is never judged. It shows a **live status**: `on track` (would be `hit` if the day ended now), `over` (a ceiling goal is already exceeded, which cannot recover), `under` (below a floor goal), or `needs a fix` (an analysis is pending or failed).

A calorie goal is required to play. Users without one see a setup prompt on Today that opens the goals sheet.

### Streak replay

Walk judged days in chronological order, from the first day with a goal up to yesterday:

- `hit`: streak += 1. Each time streak reaches a multiple of 7, freezes = min(2, freezes + 1).
- `miss`: if freezes > 0, freezes -= 1 and the day is marked `frozen` (streak kept, not increased). Otherwise streak = 0.
- `unresolved`: streak unchanged, no freeze spent. The day shows "needs a fix", nudging the user to re-analyze or edit.

Output: current streak, best streak, freezes held, and a per-day state map (`hit | miss | frozen | unresolved | before | today`) for the calendar and week strip. If today is `on track`, Today shows the flame as "streak + 1 pending" (outlined flame) so the user sees what they are protecting.

### Edge cases (designer's calls, flagged for review)

- **Unresolved days expire.** A past day stays `unresolved` for at most 3 days after it ends; after that it is judged on the analyzed meals only (pending/failed meals count as zero). This stops a failed estimate from acting as a permanent shield. Today and the Log show a "fix this meal" nudge while it is still unresolved.
- **Clearing the calorie goal pauses the game.** Days under a goal-history record with no calorie goal are `paused`: they neither extend nor break the streak and spend no freeze. Today shows the no-goal setup prompt.
- **Past edits re-judge the streak, but rewards are kept.** The replay is pure, so editing, deleting or back-dating a meal can change past verdicts and therefore the current streak. That is accepted (it is the truth). Badges and levels, once celebrated, are permanent: the UI shows the union of `game_seen.badges` and derived badges, and `max(game_seen.level, derived level)`. XP shown is the derived value but never displayed below the stored level's threshold.
- **Protein pro** counts consecutive judged days meeting the protein floor; `unresolved`, `paused` and `before` days break the run.

### Goal history

Today `user_metadata.goals` holds one goal set; editing it would re-judge every past day. Add `user_metadata.goal_history`: an array of `{ from: 'YYYY-MM-DD', goals: {...} }`, sorted by `from`. Saving goals upserts the record for today's local date. A day uses the last record with `from <= day`. On first load, a user with `goals` but no `goal_history` is migrated with a single record whose `from` is the date of their earliest entry (so existing history counts). `user_metadata.goals` stays as the current set, for compatibility.

### XP and levels

Derived, never stored:

- +10 XP per meal logged, capped at 4 meals per day (40).
- +50 XP per `hit` day.
- +5 XP per day of streak on each `hit` day, capped at +50 (rewards long streaks).
- Level n requires `50 * n * (n + 1)` total XP (100, 300, 600, 1000, …). Level and progress to next level are shown on Progress and in the Today header.

### Badges

Derived from the replay. Initial set:

| Badge | Condition |
|---|---|
| First bite | first meal logged |
| On target | first `hit` day |
| Hot streak | streak 3 |
| Week warrior | streak 7 |
| Fortnight | streak 14 |
| Monthly master | streak 30 |
| Centurion | streak 100 |
| Protein pro | 7 days in a row meeting the protein floor (any days, needs a protein goal) |
| Shutterbug | 50 meals logged |
| Comeback | a `hit` day directly after a streak reset |

### Celebrations and what is stored

`user_metadata.game_seen = { streak, level, badges: [] }` records what has already been celebrated. **Streak celebrations are a next-morning reveal (owner's choice).** Because today is never judged, the streak only grows once a day has ended. On load, on returning to the app (`visibilitychange`), and after an analysis completes, compare derived state with `game_seen`. If the streak grew, show the streak-extended overlay framed as a reveal: "Yesterday you hit your goals! 🔥 13". If the streak grew by more than one (several days unopened, or a fixed unresolved day), the overlay rolls up through the gain once. During the day, Today shows only the live status and the outlined "13 pending" flame; there's no early celebration. Level-ups and badges that do not depend on a judged day (First bite, Shutterbug, XP from logging) celebrate as soon as they are earned. Each new level shows level-up, and each new badge shows badge-unlocked. These are queued one after another, then `game_seen` is written back. **First load for existing users (designer's call):** when `game_seen` is missing, it is seeded silently from the current derived state and a single "Welcome to streaks" summary card shows the current streak, level and badge count. There is no backlog of overlays. Losing a streak gets a gentle one-time card, not an overlay ("Streak reset. Today's a fresh start."), and `game_seen.streak` is lowered.

Writes to `user_metadata` go through new `FoodAPI` methods (`saveGameSeen`, plus `saveGoals` extended to maintain `goal_history`). `updateUser({ data })` merges top-level keys, so `goals`, `goal_history` and `game_seen` don't clobber each other.

## Screens

Bottom tab bar, always visible when signed in: **Today · Log · [camera FAB] · Progress · Profile**. The FAB is raised and centered, and opens the existing source sheet. Tabs switch with a short cross-fade (`document.startViewTransition` where supported, plain swap otherwise). The selected tab is kept in `location.hash` so reload returns to it.

### Today

```
 Good evening              🔥 12   ⭐ Lv 4
 [M][T][W][T][F][S][S]   week strip: each day shows its state
                         (filled flame = hit, ice = frozen, dot = miss, ring = today)
 ┌─────────────────────────────┐
 │   ╭──── arc gauge ────╮     │   calories eaten vs goal, animated fill
 │        1,240               │   number counts up
 │      kcal remaining         │
 │  Protein ▬▬▬▬▱  Carbs ▬▬▱  Fat ▬▬▬▱ │
 │  [ On track ✓ ]             │   live status chip
 └─────────────────────────────┘
 ┌ Streak card ───────────────┐   "Hit your goals today to make it 13"
 └────────────────────────────┘    freezes shown as ❄ ❄
 Today's meals                    compact cards (thumb, name, kcal, P/C/F)
```

No-goal state: the gauge area shows "Set a calorie goal to start your streak" with a button to the goals sheet.

### Log

The existing day-grouped list, restyled as a timeline (reference image 3, right phone). Each day header carries its verdict badge (flame / ice / miss / needs a fix) and its totals, and each meal is a card with thumbnail, meal name, tags, kcal and colored P/C/F chips. Tapping a card opens the editor as today, and the lightbox still works from the photo.

### Progress

- Streak hero: big animated flame, current and best streak, freezes held.
- Month calendar: each day colored by state, with prev/next month buttons.
- Level card: level number, XP bar to next level, total XP.
- Badge grid: earned badges in color, locked ones greyed with their condition.
- This week: goal days hit (n/7), average kcal.

### Profile

Email, Daily goals (opens the existing goals sheet), Export data, Sign out. These move here from the header icons, and the header icons go away.

### Meal editor

Same fields and behaviour. Restyled as a full-height sheet sliding up. The analysis box gains a **food breakdown flower** (reference image 1): an SVG of up to 6 petals around the meal photo thumbnail, each petal one food with its % share of the meal's calories (foods beyond 5 are folded into "Other"). Below it, the existing editable food rows (grams, swap) restyled as cards with P/C/F chips. Legacy analyses without per-food calories skip the flower.

## Motion

- Arc gauge and bars animate from 0 on first render and tween on change. Numbers count up.
- Logging a meal: on save, a "+10 XP" chip floats up from the FAB.
- When an analysis finishes and today's status changes, the status chip pops (scale bounce) and the gauge tweens.
- Streak extended (shown the morning after): full-screen overlay with "Yesterday you hit your goals!", the flame grows and flickers, the number rolls from n-1 to n, then confetti. Tap to dismiss.
- Level up and badge unlocked: a centered card with a scale-in and confetti.
- Tab switch cross-fade, cards stagger in (30 ms per card, first 8 only).
- Buttons get a press-down scale. `navigator.vibrate(…)` on celebrations where supported.
- `prefers-reduced-motion: reduce`: no confetti, no count-ups, no stagger. Overlays fade only.

## Visual direction

Keep the existing identity: Bricolage Grotesque and Instrument Sans, porcelain paper, basil green, turmeric. Shift toward the references: larger radii (16–24 px), white cards with soft shadows instead of borders, more whitespace and bigger numbers. Add a game palette: **flame orange** (streak, FAB, celebrations; the references' orange), turmeric for XP and levels, **ice blue** for freezes, and distinct macro colors (protein, carbs, fat) used consistently on bars, chips and petals. Dark mode is kept and gets matching tokens. All text keeps WCAG AA contrast.

## Code structure

- `game.js` (new, pure, no DOM): `judgeDay`, `todayStatus`, `goalsForDay`, `replay(entries, goalHistory, now)` → `{ streak, best, freezes, days, xp, level, levelProgress, badges }`. Easy to check by hand in the console.
- `celebrate.js` (new): confetti canvas, overlay queue, XP float.
- `app.js`: tab routing and the four screens' rendering, plus the existing editor, auth and analysis logic. If it grows too big, the builder may split screen renderers into `screens.js`.
- `db.js`: `saveGoals` maintains `goal_history`, new `saveGameSeen`.
- `index.html`, `styles.css`: rewritten structure and styles. `sw.js`: add new files to `SHELL`, bump `CACHE_VERSION`.

## Left to the builder

- Exact copy for statuses, overlays and badges (encouraging tone).
- Exact color values, provided contrast holds in both themes.
- Icon drawings for the new tabs and badges (inline SVG sprite, matching the existing 24 px stroke style).
- Whether to split `app.js` further.

## Verification

No test suite exists. Verify in the browser at `npx vercel dev`: sign in, set goals, add an entry, wait for analysis, edit, delete, export, each tab in light and dark mode at phone width. Check `game.js` by hand in the console against a few constructed entry lists (hit, miss, freeze, unresolved, goal change mid-history).
