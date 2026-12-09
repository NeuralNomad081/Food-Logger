# Activity-adjusted targets and collectable cheat days

Date: 2026-12-09. Status: approved 2026-12-09.

## Intent

The owner logs workouts in Hevy (already shown on Today through `/api/hevy`, for one account only). They want two things:

1. **Eat more on training days and stay on goal.** Each day's targets follow that day's Hevy training, so they are satiated after training without drifting off their weekly goal.
2. **Cheat days as a reward you collect.** Earned through milestones, held like a collectable, spent when they choose. A cheat day must not derail progress: it is paid for ahead of time with extra training, and milestones that include training make tokens come faster.

## Goals

- Per-day calorie and carb targets that move with training (rules below), used by the Today gauge and by the streak judge.
- Cheat-day tokens: earned, held (max 3), spent on today or tomorrow, shown as a collection.
- A "cheat bank" filled by extra training, which is what makes a token spendable.
- Same numbers on every device; a day is never re-judged by a late Hevy fetch once it is settled.

## Non-goals

- Activity sources other than Hevy, manual activity entry, Hevy webhooks.
- Changing the goal calculator, the AI day review or meal plans (they keep using the base goals).
- Any of this for accounts other than the Hevy account. Other users see no change.
- Precise calorie-burn measurement. Hevy reports no calories; estimates are deliberately rough and cushioned (50 % earn-back).

## Anti-goals

- **Double counting training.** The base goal already includes the activity level (TDEE = BMR × activity factor). Usual sessions only move calories within the week; only training beyond the usual count adds food.
- Retroactively breaking a streak because Hevy data arrived late or was edited long after the day.
- Cheat days that cost the weekly goal: a token can't be spent without banked extra training.
- Exposing the Hevy API key or letting another account read or write activity data.

## Constraints (CLAUDE.md)

- Zero build, vanilla ES modules. Rules live in pure, tested modules (`game.js`, a new `activity.js`), `node --test tests/`.
- Schema change in `supabase/schema.sql`, re-runnable, RLS with `(select auth.uid())`, then applied to the live project.
- Service-role code scopes every query to the verified user's id.
- Bump `CACHE_VERSION`; new shell files go into `SHELL`.
- Data access through `FoodAPI`; client logging through `createLogger`.

## Approaches considered

| | How | Trade-off |
|---|---|---|
| **1. Saved activity + pure replay (chosen)** | Server syncs Hevy into an `activity_days` table; `game.js` replays shift, earn-back, bank, tokens and judging from entries + goal history + activity rows. | One new table. Consistent across devices; days settle like meals do. |
| 2. Live fetch only | Replay calls Hevy on every load. | Hevy pages 10 workouts per call, so a full replay is many calls per open; the streak changes when Hevy is down. Rejected. |
| 3. All in `user_metadata` | Daily activity appended to auth metadata. | Grows by a row a day forever and rides along on every session refresh. Fine for the short cheat-day list only. |

Training-day calories: the owner chose **shift for usual sessions + earn back 50 % beyond them** (over shift-only and earn-back-only). Cheat days: **pay ahead** (over free tokens and pay-back debt). Earning: **hit-day count + strong-week bonus** (over hit days only and streak-based).

## Design

### Data: `public.activity_days`

One row per user per local day that has training.

| column | type | notes |
|---|---|---|
| `user_id` | uuid | FK auth.users, part of PK |
| `day` | date | local date in `user_metadata.tz`, part of PK |
| `workouts` | jsonb | `[{id, title, start_time, minutes, burn_kcal, kind}]`, `kind` = `strength` / `cardio` |
| `minutes` | int | sum |
| `burn_kcal` | int | sum of estimated net burn |
| `source` | text | `'hevy'` |
| `synced_at` | timestamptz | |

RLS: owner can select; no insert/update/delete policies (only the service role writes), same pattern as `day_reviews`.

### Sync (server)

- `/api/hevy` (existing, POST, allowed account only) also syncs before answering. It keeps returning the Training-card summary.
- **First sync** (no rows for the user): sync from the Monday of the current week, so this week's sessions are ordered correctly. Older history isn't needed (see Start date).
- **Later syncs** rewrite only the **settle window**: today and the 3 days before it (matches the game's 3-day unresolved window). Rows in the window are replaced; days in the window with no workouts are deleted. Older days are never touched, so a settled day is never re-judged.
- The hourly `nightly-review` schedule syncs the Hevy account in its 11 PM run, before reviewing, so the day is complete even if the app wasn't opened.
- Client throttle stays at 5 minutes.
- Day assignment: a workout belongs to the local day of its `start_time` in `user_metadata.tz` (the app saves the device's zone there on sign-in). The client keeps using the device zone for day keys; the rare mismatch while travelling is accepted *(builder's call)*.

**Burn estimate** (net of resting energy, which BMR already counts):
`burn = (MET − 1) × weight_kg × hours`, with MET 5.0 for strength workouts and 7.0 for cardio (a workout is cardio when most of its sets log distance or duration but no weight). Weight is `user_metadata.profile.weight_kg`, else 70 kg. Minutes from `end_time − start_time`, capped at 180. MET values from the Compendium of Physical Activities (resistance training, vigorous ≈ 5–6; general cardio ≈ 7).

### Start date *(builder's call, from the anti-goal on re-judging)*

The rules apply from `user_metadata.activity_from` (a `YYYY-MM-DD`), set by the client to today the first time activity rows exist. Days before it are replayed exactly as today, with base goals, no tokens counted. So launching never changes past hits, streaks or badges, and no tokens are handed out for history on day one.

### Usual sessions *(stored per goal period: builder's call)*

Weekly usual count `U` from the activity level the goals were computed with (what the TDEE already assumes): sedentary 0, light 2, moderate 4, active 6, very active 10. It's stored in the goals object (`goals.usual_sessions`) so it travels with `goal_history`: changing activity level later doesn't re-judge past weeks. The goal calculator sets it when it saves; goals typed by hand keep the previous value; a goals object without it (older history) uses the profile's activity at `activity_from`, else 0 (all training counts as extra). Weeks run Monday to Sunday, local.

### Daily targets (pure, `activity.js`)

Within each week, sessions are ordered by `start_time`. The first `U` are **usual**, the rest **extra**. With base calorie goal `G` (the goal for that day from goal history):

- `SHIFT = 200` kcal per usual session.
- Every day gets `−SHIFT × U / 7` (rounded to 5). A week with exactly `U` usual sessions sums to `7G`.
- Each usual session on the day adds `+SHIFT`.
- Each extra session adds `+50 %` of its burn; the other 50 % goes to the cheat bank.
- The calorie delta goes entirely to carbs (`delta / 4` g); protein and fat targets don't change. A rest-day cut never takes carbs below 50 % of the carb goal (calories cut accordingly).
- No activity rows at all (non-Hevy accounts): targets equal the base goals exactly, the old behaviour.

Today's target updates as soon as a workout syncs; until then today is a rest day. The Today gauge, macro bars and status chip use the adjusted targets. A small line under the gauge says why: "Training day +200 kcal", "Rest day −115 kcal", "Extra session +180 kcal".

### Judging

`judgeDay` uses the adjusted targets for that day (bands unchanged: calories ±10 %, protein ≥ 90 %, carbs and fat ≤ 110 %).

### Cheat bank

- Filled by the non-eaten 50 % of each extra session's burn.
- Holds only the last 14 days of deposits (older deposits expire).
- Spending a cheat day empties it.

### Tokens

- **Earned**: +1 every 10 hit days (cumulative, not consecutive; cheat days don't count as hit days), and +1 for a **strong week** (a finished Mon–Sun week with sessions ≥ U, U > 0, and at least 5 hit days).
- **Held**: at most 3. A token earned while holding 3 is lost (UI says "collection full").
- Derived in the replay, like freezes. Only the redemptions are stored.

### Spending a token

- Stored as `user_metadata.cheat_days: [{day, at}]` (written by the client, like `goal_history`).
- Allowed for today or tomorrow, when a token is held and the bank holds at least 100 kcal at the start of that day. Can be cancelled while the day hasn't ended.
- The replay validates each redemption in day order; one that wasn't affordable when its day starts is ignored (the day is judged normally).
- **Ceiling** that day: `target + min(bank, 0.5 × G)` calories; carbs and fat have no upper band; protein still needs ≥ 90 %.
- Judged at the end of the day *(builder's calls)*:
  - Within the normal bands for that day → an ordinary **hit**: the streak grows, it counts toward the 10 hit days, and the token and bank are **not** spent. You held back, so you keep the reward.
  - Above the normal bands but within the ceiling, with protein ≥ 90 % → state `cheat`: the streak is kept but doesn't grow, no hit-day credit, token and bank spent.
  - Over the ceiling, or protein under 90 % → an ordinary miss (a freeze covers it if held); token and bank are spent.
  - There is no lower calorie bound beyond the protein check.
- First cheat day earns a badge, **Treat day**.

### Screens

- **Today**: adjusted gauge with the reason line. On a cheat day the gauge measures against the ceiling and the status chip reads "Cheat day". Training card rows get each workout's burn and a `usual` / `extra` tag.
- **Progress**: a **Cheat days** section: up to 3 token tiles (🍕, filled when held), progress to the next token (`n / 10 hit days`), this week's strong-week progress (`sessions s / U`, `hit days h / 5`), bank in kcal, and a "Use a cheat day" button that opens a sheet (Today / Tomorrow, showing the ceiling; disabled with a reason when no token or the bank is under 100 kcal). A scheduled cheat day shows with a Cancel button.
- **Diary**: cheat days get a 🍕 mark in the calendar.
- **Celebrations**: a token earned gets an overlay (`celebrate.js`); `game_seen` gains `tokens_earned` so it fires once.
- The Cheat days section and reason line only appear when the user has activity rows.

## Left to the builder

- Exact copy, icons, layout and animation of the new UI, in the existing style.
- Module split between `activity.js` and `game.js`, and how `replay` takes the activity rows.
- Rounding details beyond those stated.
