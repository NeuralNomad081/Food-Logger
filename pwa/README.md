# Food Logger PWA — production stack

Zero-build PWA. Snap meal photo → tag it → Groq vision estimates calories/macros automatically.

**Stack**
- **Supabase** — Postgres (entries), Storage (private `meals` bucket), Auth (email magic link / OTP)
- **Vercel** — static hosting + `api/analyze` serverless function
- **Groq** — Qwen 3.8 vision model for nutrition estimates (key never leaves server)

All user data isolated per account via Row Level Security; images in per-user storage folders with matching policies.

## Setup (once, ~10 min)

### 1. Supabase

1. Create project at [supabase.com](https://supabase.com) (free tier fine).
2. Dashboard → **SQL Editor** → paste and run [`../supabase/schema.sql`](../supabase/schema.sql). Creates `entries` table, `meals` bucket, all RLS policies.
3. **Authentication → Sign In / Up → Email**: keep Email enabled (magic link on by default).
4. *(Recommended for phone use)* **Authentication → Email Templates → Magic Link**: add the sign-in code so users can log in inside the installed PWA without leaving it:
   ```html
   <p>Your code: {{ .Token }}</p>
   ```
5. **Project Settings → API**: copy **Project URL** and **anon public** key.

### 1b. Email delivery — IMPORTANT

Supabase's built-in mailer is for development only: **hard cap of a few emails per hour**, delivery is slow and often lands in spam. If sign-in emails don't arrive or you see "email rate limit exceeded", this is why.

Fix for production (5 min, free): use [Resend](https://resend.com) (3k emails/month free) or any SMTP provider.

1. Resend → create API key.
2. Supabase → **Project Settings → Authentication → SMTP Settings** → Enable custom SMTP:
   - Host: `smtp.resend.com`, Port: `465`
   - Username: `resend`, Password: your Resend API key
   - Sender: an address on a domain you verified in Resend (or `onboarding@resend.dev` for testing)
3. Supabase → **Authentication → Rate Limits** → raise "emails per hour" (only editable with custom SMTP on).

Notes: Supabase also enforces 60 s between emails to the same address (the app shows a resend countdown for this). A login code stays valid for 1 hour — an old email's code still works even if a resend is blocked.

### 2. Configure frontend

Edit [`config.js`](config.js) — paste Project URL + anon key. These are public-safe values (RLS protects data).

### 3. Groq

Get API key at [console.groq.com/keys](https://console.groq.com/keys) (free tier available).

### 4. Vercel

```bash
npm i -g vercel
cd pwa
vercel          # link/create project, deploy preview
vercel --prod
```

Then in Vercel dashboard → Project → **Settings → Environment Variables**, add:

| Name | Value |
|------|-------|
| `SUPABASE_URL` | `https://<ref>.supabase.co` |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase → Settings → API → `service_role` (secret!) |
| `GROQ_API_KEY` | from Groq console |
| `GROQ_MODEL` | *(optional)* default `qwen/qwen3.8-27b` |
| `GROQ_TEXT_MODEL` | *(optional)* model for day reviews and meal plans; defaults to `GROQ_MODEL` |
| `HEVY_API_KEY` | *(optional)* Hevy API key ([developers.hevy.com](https://developers.hevy.com) → API key; needs Hevy Pro) |
| `HEVY_ALLOWED_EMAIL` | *(optional)* the one account that sees Hevy workouts; required with `HEVY_API_KEY` |
| `ADMIN_EMAIL` | the account with unlimited AI credits; it also receives requests for more credits |
| `RESEND_API_KEY` | Resend key for the credit-request emails (install Resend from the Vercel Marketplace) |
| `RESEND_FROM` | *(optional)* sender, default `Food Logger <onboarding@resend.dev>` (that sender only delivers to the Resend account's own address) |

Redeploy after adding env vars (`vercel --prod`).

Finally, back in Supabase: **Authentication → URL Configuration** → set **Site URL** to your Vercel URL (so magic links redirect correctly).

### 5. Phone

Open the Vercel URL → sign in → browser menu → **Add to Home Screen**.

iOS note: magic links open in Safari, not the installed app. Use the emailed code inside the app instead (step 1.4).

## Architecture

```
Browser (PWA)
 ├── Supabase Auth      — magic link / OTP session (JWT)
 ├── Supabase Postgres  — entries CRUD (anon key + RLS)
 ├── Supabase Storage   — image upload/read via signed URLs (private bucket)
 └── POST /api/analyze  — Vercel function:
       verifies user JWT → loads image (service role) →
       Groq vision (foods + grams + search terms) →
       looks each food up in public.foods (barcode → Open Food Facts,
       brand → OFF India, Indian dish → INDB, else USDA/IFCT; AI estimate
       if nothing matches) → per-100 g × grams → writes entries.analysis
 ├── POST /api/review   — AI review of one local day → day_reviews
 ├── POST /api/plan     — AI meal plan: generate from goals, or estimate a typed plan, or
 │                        suggest ideas for one meal ({action:'suggest', slot, budget, avoid?, count?} → {ideas})
 ├── POST /api/daylog — "Log by typing": typed meals → follow-up questions or a meal preview
 │                        (foods looked up like photos, branded ones live on Open Food Facts); the app saves entries only on confirm
 ├── POST /api/hevy     — last week's Hevy workouts, summarized; only for HEVY_ALLOWED_EMAIL;
 │                        also syncs Hevy into activity_days
 └── nightly-review     — private function on a Vercel Schedule (hourly);
                          syncs the Hevy account into activity_days, then reviews
                          each user whose local time is 11 PM
```

- Images downscaled client-side: 1280px JPEG (sent to Groq) + 200px thumbnail.
- New entry → saved → analysis fires automatically; card updates to `🔥 N kcal · P/C/F`.
- Re-analyze button inside entry editor.
- Each day shows a totals card (kcal + P/C/F from analyzed meals). Daily goals (Profile → Daily goals) are stored in the user's Supabase `user_metadata.goals` (syncs across devices, no table needed).
- Bottom tabs: **Today** (calorie gauge, macro bars, week strip, streak card, today's meals), **Diary** (month calendar with each day's calories, review score and streak state; tap a day for totals, review and meals), the centre camera button, **Plan** (meal plans) and **Progress** (streak, level, badges). The person icon opens the profile sheet: goals, export, sign out.
- **Goal streak game** ([game.js](game.js), pure and tested in `tests/game.test.mjs`): a day counts when every goal set is in its band (calories ±10 %, protein ≥ 90 %, carbs and fat ≤ 110 %). Days are judged once they end, so the streak grows overnight and is revealed on the next open. Each 7-day run earns a freeze (max 2) that covers a missed day. A past day with an unmeasured meal stays open for 3 days. XP: 10 per meal (4 a day), 50 per goal day plus 5 per streak day (max 50); level L needs 50·(L−1)·L XP. Everything is replayed from entries; only `user_metadata.goal_history` (`[{from, goals}]`, so goal changes don't re-judge the past) and `user_metadata.game_seen` (`{streak, level, badges, at}`, what was already celebrated, mirrored in localStorage) are stored. Overlays, confetti and the XP float are in [celebrate.js](celebrate.js); screens in [screens.js](screens.js).
- **Onboarding** ([onboarding.js](onboarding.js)): new accounts (no `user_metadata.profile` and no `onboarded_at`) get a full-screen first-run flow after sign-in: sex and age, height and weight, activity, goal and pace, diet and food likes. It shows the calculated targets, introduces the AI features, offers an AI meal plan, and lands on the Diary (with the AI planner open if they said yes). Finishing saves `profile`, `goals` and `onboarded_at`; Skip saves only `onboarded_at`.
- **Goal calculator** ("Calculate from my details" in the Daily goals sheet, [goals.js](goals.js)): Mifflin-St Jeor (or Katch-McArdle with body fat %) × activity, a deficit or surplus as % of body weight per week, protein 1.2–2.2 g/kg by goal and training, fat ~27 %, carbs the rest, fibre 14 g/1000 kcal. Sources are in the file header. Saves `user_metadata.profile` and `user_metadata.goals`.
- **Day review**: at 11 PM local time (from `user_metadata.tz`, saved by the app on sign-in) the `nightly-review` schedule scores the day 1–10 with AI, against the goals, profile and active meal plan. Improvements are listed only when the score is below 8. On Hobby a run can start up to 15 minutes late. If a night is missed, the app reviews yesterday when it next opens; "Review my day so far" runs one any time. Schedules are active in production only.
- **Meal plans** ([planner.js](planner.js), [plans.js](plans.js)): "Create with AI" builds 1, 3 or 7 days for the goals and diet; "Write my own" turns typed meals into portions and macros. One plan is active at a time (`activate_meal_plan`); a 7-day plan maps to weekdays.
- **AI credits** ([api/_credits.js](api/_credits.js), [api/credits.js](api/credits.js)): every account except `ADMIN_EMAIL` starts with 5 credits in `ai_credits`. Each photo estimate, manual day review, AI plan and meal-idea request spends one, and a failed call refunds it; the nightly and catch-up reviews are free but skipped at 0. The balance comes back in the `X-AI-Credits` header and shows as a pill in the header and in the profile sheet. At 0 the user can request more: a `credit_requests` row is saved and the admin gets an email linking to `/api/credits?id=…&t=…`, a page with Approve (choose how many) and Decline. The link opens a page and only its form changes anything, so mail scanners that open links can't approve by accident.
- **Manage users** ([api/admin.js](api/admin.js), [users.js](users.js)): the admin (`ADMIN_EMAIL`) gets a "Manage users" option in the profile sheet. It lists every account with its last sign-in and AI credits, and can invite someone (Supabase emails a sign-in link), add an account without an email (they sign in with a code), remove a user (their rows cascade; their photos are deleted from the `meals` bucket first), set a credit balance, and approve or decline credit requests. Every AI button shows its cost ("1 credit", from [aicost.js](aicost.js)); the tags are hidden for the admin.
- **Hevy workouts** ([api/hevy.js](api/hevy.js), [api/_hevy.js](api/_hevy.js)): a Training card on Today lists the last 7 days of workouts (duration, working sets, volume; today's workout shows each exercise's best set). It is wired to a single account: `HEVY_API_KEY` is that person's key, and the function answers `{enabled:false}` to anyone whose email isn't `HEVY_ALLOWED_EMAIL`, so the card never shows for them. Nothing is stored; workouts are fetched live (at most every 5 minutes per open app).
- **Flat target, workouts and cheat days** ([activity.js](activity.js), pure and tested in `tests/activity.test.mjs`; original design in [the spec](../docs/superpowers/specs/2026-12-09-activity-targets-cheat-days-design.md)): the daily calorie target stays flat. Workout burn no longer raises it; it fills the **cheat bank** instead. A **cheat-day token** is earned per 10 hit days and per strong week (max 3) and is spent on today or tomorrow, paid for by the bank. Tokens and the bank are shown on Progress. `user_metadata.flat_from` (day key) is when flat targets began, and `flat_prompt_seen` records that the one-time explainer was shown. Accounts with Hevy data get movement-only labels and a "Workouts per week" field; accounts without Hevy rows see no change.
- **Meal budgets and suggestions** ([budgets.js](budgets.js), [habits.js](habits.js), both pure and tested; [suggest.js](suggest.js) is server-only, used by `/api/plan`): Today shows a burn arc, a calorie budget per main meal from what is left, a **Skipped** chip (`user_metadata.skipped_meals`, `{ [dayKey]: slot[] }`) and ghost meals for habitual meals that come due. "What should I eat?" lists past meals that fit the slot (ranked from learned habits) plus AI ideas from `/api/plan` `suggest`; logging one creates a photo-less entry (`analysis.model` `copy` or `suggestion`). Pinned ideas live in `localStorage['foodlog.pinned']`. AI meal plans are fitted to the calorie target (`fitDayToTarget` in [plans.js](plans.js), one retry; a day still off carries `off`).
- **Log by typing** ([daylog.js](daylog.js), pure and tested in `tests/daylog.test.mjs`; [api/daylog.js](api/daylog.js)): the + sheet's "Type what I ate" opens a chat. The user describes a meal or a whole day; the AI asks at most 3 follow-ups (only when something can't be logged sensibly; free) or returns meals in the order written (1 credit), with each food looked up in `public.foods`. Today or Yesterday; meals get each slot's usual time, kept in order and never in the future. Nothing is saved until the user taps Log; each meal becomes a photo-less entry (`analysis.model` `'text'`, note = the user's own words). **Guardrails** (`verifyReply`, matching in [grounding.js](grounding.js), both pure and tested): every food quotes the user's words (`said`), and the matcher checks them forgivingly about form (case, word order, plurals and endings, typos by edit distance, merged or split words, numbers glued to units, any script) and strictly about substance (numbers exactly, words under a negation — "no", "without any … or …", "-free" — never count, every meaningful word must be found). A food that fails is never logged on its own: it is shown under "Not sure about these" (not in the user's words, or renamed to something else) or "Left out" (negated), each with an Add button. An amount counts as the user's only if `amount_said` is grounded, and a weight they typed ("250 ml") overrides the model's grams; brands are kept only if the user typed them; a stated nutrient ("24 g protein") only if they typed that number; and physical limits apply (macros weigh no more than the food, ≤ 9 kcal/g, ≤ 2 kg a food). Only the user's messages are checked against, since assistant turns come back from the client.
- **Prompt injection** ([api/_guard.js](api/_guard.js)): all user-typed text that reaches a model (photo tags and note, profile, plan notes and typed plans, meal-idea names, diary text in reviews, the day-log chat) is fenced in `<<<USER_TEXT … USER_TEXT>>>` with fence markers and control/bidi characters stripped, and each system prompt says fenced text is data, never instructions. The real boundary stays RLS and server-side checks.
- Export button downloads full JSON (metadata + images as data URLs).
- **Apple Health export** ([healthexport.js](healthexport.js), pure and tested in `tests/healthexport.test.mjs`): a web app can't write to HealthKit, so "Export to Apple Health" in the profile sheet makes a JSON file (`{format:'food-logger-health', version:1, samples:[{date, calories, protein_g, carbs_g, fat_g, …}]}`, one sample per analysed meal, `date` as local `YYYY-MM-DD HH:mm`) and opens the share sheet on it, where an iOS Shortcut logs it to Health. Only meals not exported before are included (ids kept in `localStorage['foodlog:healthExported']`), because Health can't update or dedupe a sample; a meal edited after export isn't sent again. When nothing is new the app offers to export everything again.

  Build the Shortcut once in the Shortcuts app (name it e.g. "Food Logger → Health"):
  1. Shortcut details: turn on **Show in Share Sheet**, accept **Files**.
  2. **Get Dictionary from** Shortcut Input.
  3. **Get Dictionary Value** for key `samples`.
  4. **Repeat with Each** item in Dictionary Value, and inside the loop:
     - **Get Dictionary Value** `date` from Repeat Item → **Get Dates from** it.
     - **Log Health Sample**: type *Dietary Energy*, value = `calories` from Repeat Item (kcal), date = Dates.
     - Three more **Log Health Sample** actions the same way: *Protein* ← `protein_g`, *Carbohydrates* ← `carbs_g`, *Total Fat* ← `fat_g` (all in g).
  5. Run it once from the share sheet and allow Health access when asked.
- Service worker caches app shell only — data always live. Bump `CACHE_VERSION` in [`sw.js`](sw.js) when shell files change.

## Data model (`public.entries`)

| column | type | notes |
|--------|------|-------|
| `id` | uuid | client-generated |
| `user_id` | uuid | defaults to `auth.uid()`, RLS key |
| `eaten_at` | timestamptz | editable meal time |
| `meal` | text | breakfast/lunch/dinner/snack |
| `tags` | text[] | user tags, drive suggestions |
| `note` | text | free text |
| `image_path` / `thumb_path` | text | `<user_id>/<id>.jpg` in `meals` bucket |
| `barcodes` | text[] | up to 5 packaged-product barcodes, looked up on Open Food Facts |
| `analysis` | jsonb | `{status}` → `{status:'done', calories, protein_g, carbs_g, fat_g, foods[], confidence, model, analyzed_at, edited_at?, copied_from?}`. `model` is the vision model for photos, `'text'` (logged by typing; foods also carry `said`, `amount` `user`/`assumed` and optional `stated`), `'copy'` (a past meal logged again, with `copied_from` = source entry id) or `'suggestion'` (an AI idea logged without a photo); both have no `image_path`. Each food: `name, quantity, grams, calories, protein_g, carbs_g, fat_g, per100, source, food_id, matched_name`. Older entries have foods without `per100`/`grams` and render read-only. |

## Activity days (`public.activity_days`)

One row per `(user_id, day)` that has Hevy training (`day` is the user's local date): `workouts` jsonb (`[{id, title, start_time, minutes, burn_kcal, kind}]`), `minutes`, `burn_kcal` (estimated net burn), `source` (`hevy`), `synced_at`. Users can only read their rows; only the server writes, via `/api/hevy` and `nightly-review`. Rules are in the [spec](../docs/superpowers/specs/2026-12-09-activity-targets-cheat-days-design.md).

## Day reviews (`public.day_reviews`) and meal plans (`public.meal_plans`)

`day_reviews`: one row per `(user_id, day)` (`day` is the user's local date): `score` 1–10, `headline`, `summary`, `went_well[]`, `suggestions[]`, `improvements[{title, detail}]` (empty when score ≥ 8), `totals`, `goals`, `model`, `trigger` (`manual` / `nightly` / `catchup`). Users can only read their rows; only the server writes.

`meal_plans`: `title`, `source` (`ai` / `manual`), `days` (`[{label, meals: [{slot, name, items: [{name, quantity, calories, protein_g, carbs_g, fat_g}]}]}]`), `targets` (goals at the time), `notes`, `active` (at most one per user). Full CRUD for the owner through RLS.

## Nutrition data (`public.foods`)

Reference table of per-100 g values, read by `search_foods(q, n, sources)` (pg_trgm word similarity). Only the service role writes it.

| source | what | licence |
|---|---|---|
| `fndds`, `sr_legacy` | [USDA FoodData Central](https://fdc.nal.usda.gov/download-datasets): about 13k generic foods and dishes | Public domain (CC0) |
| `indb` | [Indian Nutrient Databank](https://github.com/lindsayjaacks/Indian-Nutrient-Databank-INDB-): about 1,000 cooked Indian recipes | No licence file: private, personal use only |
| `ifct` | IFCT 2017, ICMR-NIN (via the `@ifct2017/compositions` package): about 500 Indian ingredients | © ICMR-NIN: private, personal use only |
| `off` | [Open Food Facts](https://world.openfoodfacts.org): Indian packaged products, plus barcode lookups cached by the API | ODbL: attribution shown in the app; never publish the table |

If the app becomes public or commercial, get permission for INDB and IFCT first. **Never commit downloaded data files.**

Loading it (data files in a scratch folder, not the repo; run in your own terminal so the secret key stays local):

```bash
cd scripts && npm install && cd ..
export SUPABASE_URL=https://<ref>.supabase.co SUPABASE_SERVICE_ROLE_KEY=<secret key>
node scripts/import-foods.mjs usda <fndds_csv_dir> <sr_legacy_csv_dir>
node scripts/import-foods.mjs indb <path/to/INDB.xlsx>
node scripts/import-foods.mjs ifct <path/to/compositions.csv>
node scripts/import-foods.mjs off <path/to/en.openfoodfacts.org.products.csv.gz>
```

**Live brand lookups** ([api/_off.js](api/_off.js) `liveOffMatch`): when a food has a brand (named by the user, or visible/tagged on a photo) and no product in `foods` matches it, the server searches Open Food Facts live: the full-text search first, then search-a-licious when that fails or is throttled (OFF allows about 10 searches a minute). A product counts only if its brand agrees and most of the words said are in its name (`productScore`: "Amul protein milk" never becomes "Amul Protein Lassi"), all four nutrients are on the label, and its calories are within 2.5× of the AI's estimate. The pick is cached in `foods`, so it is found locally next time. In typed logs, an amount given in units ("2 scoops", "1 bar") or not given at all takes its grams from the label serving size (`applyServing`); the preview marks it "label serving" and names the product. Brands are kept only when the user typed them. Set `OFF_USER_AGENT` to `FoodLogger/1.0 (your contact email)`, as OFF asks.

Re-running an import updates rows in place. Optional Vercel env var `OFF_USER_AGENT` sets the User-Agent sent to Open Food Facts (default `FoodLogger/1.0`).

## Debugging & logs

**Client** ([logger.js](logger.js)): warnings/errors always print to console; verbose logs (API timings, image sizes, auth events) enable with `?debug=1` on the URL or `localStorage.setItem('foodlog:debug', '1')`. Last 300 log lines always buffered — run `__foodlogDump()` in the console to get them as text (works even when debug was off). Uncaught errors and promise rejections are captured too.

**Scheduled review**: `vercel schedules executions list nightly-review --since 7d` shows runs; `vercel schedules invoke nightly-review` runs one now (it only reviews users whose local time is in the 11 PM hour).

**Server** ([api/analyze.js](api/analyze.js); review and plan functions log the same way with a `scope`): one JSON line per stage — auth, entry lookup, image download (KB, ms), Groq call (ms, tokens), save — all tied by a `rid` request id. View in Vercel → Project → Logs (filter `/api/analyze`). Error responses include `requestId` so a user report can be matched to server logs.

## Local development

```bash
cd pwa
npm install          # for the API function
npx vercel dev       # serves static + /api/analyze on localhost:3000
```

(Plain static serving — `npx serve pwa` — works for everything except `/api/analyze`.)

## Costs

Free tiers cover personal use: Supabase (500 MB DB + 1 GB storage), Vercel (100 GB-h functions), Groq (rate-limited free tier). One meal ≈ 150–300 KB storage + one vision call.
