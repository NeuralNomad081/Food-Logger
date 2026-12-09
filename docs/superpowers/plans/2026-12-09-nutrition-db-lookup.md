# Nutrition Database Lookup Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Calories and macros come from real nutrition databases (USDA, Indian recipe and food tables, Open Food Facts) scaled by an estimated weight, instead of from the vision model's memory, and the user can correct weights and matches.

**Architecture:** The Groq vision model identifies foods, estimates grams, and writes search terms (it still returns its own numbers as a fallback). The user can optionally attach barcodes of packaged items. `api/analyze.js` resolves each food in priority order: scanned barcode product (live Open Food Facts lookup, cached) → branded product (Open Food Facts India subset) → Indian recipe (INDB) → generic food (USDA FNDDS/SR Legacy + IFCT 2017). All lookups go through one `public.foods` table and a `search_foods` SQL function using `pg_trgm`. The server scales per-100 g values by grams and stores `per100`, `grams` and `source` for each food. A shared browser/server module `pwa/nutrition.js` does the scaling and totals, so the editor can recompute after edits.

**Tech Stack:** Vanilla ES modules (no build), Supabase Postgres + `pg_trgm`, Vercel Node functions, Groq chat completions, Open Food Facts API v2, `@zxing/browser` from jsDelivr (barcode fallback where `BarcodeDetector` is missing, i.e. iOS), `node --test` for pure-function tests, `exceljs` (import scripts only).

**Spec:** The design agreed in conversation on 2026-12-09, restated here:
1. The vision model returns foods with name, quantity, grams, search terms (USDA style, plus brand when visible) and its own calorie/macro estimate.
2. The server matches each food against the databases and computes macros = per-100 g × grams ÷ 100.
3. No good match → the model's own numbers for that food, labelled "AI estimate".
4. Each stored food records `grams`, `source`, `food_id` and `matched_name`.
5. The user can edit grams or swap the matched food, and macros recompute on the client.
6. Indian dishes and ingredients are covered by INDB recipes and IFCT 2017 (user request, 2026-12-09).
7. Packaged foods are covered by Open Food Facts: by barcode the user captures, and by brand/name search over the Indian product subset (user request, 2026-12-09).

Out of scope: live-video barcode scanning (a still photo is used), portion-weight tables, a second LLM call to rerank matches, micronutrients.

## Global Constraints

- **Prerequisite (user, not code):** `SUPABASE_SERVICE_ROLE_KEY` in Vercel (production + preview) must be the Supabase **secret** key (`sb_secret_…`) or the legacy `service_role` key. Today it is a key that RLS blocks, so every analyze call returns "Entry not found". Nothing can be verified end to end until this is fixed.
- **Data licences:** USDA FDC is public domain (CC0). Open Food Facts is ODbL: show attribution wherever its data appears and never publish the imported table. The INDB GitHub repo (`lindsayjaacks/Indian-Nutrient-Databank-INDB-`) has **no licence file**, and IFCT 2017 data is © ICMR-NIN. Import them into the private database for this personal app only. **Never commit any downloaded data file to git.** If the app ever becomes public or commercial, get permission first.
- **Downloads:** data files go in the session scratchpad, never the repo. Before each download, tell the user the file, its source and its approximate size, and wait for an OK. The Open Food Facts dump is about 1 GB gzipped.
- Work on a new branch `feat/nutrition-db-lookup` cut from `fix/estimate-failures-and-local-sw` (that branch's fixes are not on `main` yet).
- Zero build for the app: no bundler, no TypeScript, no new dependency in `pwa/package.json`. Browser libraries come from jsDelivr with an exact pinned version (as `supabase-js` does). `exceljs` is allowed only in `scripts/package.json`.
- Bump `CACHE_VERSION` in `pwa/sw.js` from `'v7'` to `'v8'` and add `'./nutrition.js'` and `'./barcode.js'` to `SHELL` (Task 1). Later shell edits ship in the same release, so there's no further bump unless a task is deployed on its own.
- `supabase/schema.sql` stays re-runnable (`if not exists`, `create or replace`, `drop policy if exists`). RLS policies that reference the user use `(select auth.uid())`. Functions set `search_path = ''` and qualify every name.
- Every service-role query on `entries` in the API keeps `.eq('user_id', userId)`.
- Client logging goes through `createLogger(scope)`, never `console.*`. Supabase errors go through `assertOk`.
- Nutrient keys everywhere are exactly `calories`, `protein_g`, `carbs_g`, `fat_g`, rounded to 0.1. Database values are per 100 g (drinks per 100 ml, treated as grams).
- Grams are clamped to 1–2000.
- `MATCH_THRESHOLD = 0.45` (word similarity, 0–1): a tunable constant in one place.
- Resolution priority (first candidate at or above threshold wins): barcode product → `off` (brand) → `indb` → `fndds`/`sr_legacy`/`ifct`.
- Open Food Facts requests send `User-Agent` from env `OFF_USER_AGENT`, default `FoodLogger/1.0`. Put no personal contact details in it unless the user adds them.
- Old entries (foods without `per100`) render exactly as they do now, read-only.
- Tests: `node --test tests/` from the repo root. Test files live in `/tests`, not `pwa/`.

## Review Focus

1. **Model omits `grams` or returns 0 / `"abc"`** (a numeric string like `"200g"` is read as 200) → that food uses the model's numbers (`source 'ai'`), and the estimate still completes. Test: Task 5 (`resolveFood`).
2. **Open Food Facts is slow, down, or rate-limits (503)** → the barcode food falls through to the next candidate within 4 s, and the analysis still saves. Test: Task 4 (`fetchOffProduct` with a stub fetch that rejects, returns 503 or returns `status: 0`).
3. **A raw-ingredient row outranks the cooked dish** (IFCT "Rice, raw, milled" at 350 kcal/100 g for a plate of cooked rice) → INDB is checked before IFCT, and the USDA-style query includes the cooking method. Checked by the SQL quality probe in Task 3, Step 7.
4. **Barcode photo can't be decoded, or the user types a wrong digit** → a clear message, and the code is not added. Test: Task 1 (`isValidBarcode` rejects a bad check digit).
5. **Opening an entry analysed before this change** → foods show as they do today, with no grams input, Change button or source line. Checked manually in Task 8.

---

## File Structure

| File | Responsibility |
|---|---|
| `pwa/nutrition.js` (new) | Pure math shared by browser and server: `clampGrams`, `scaleFood`, `sumFoods` |
| `pwa/barcode.js` (new) | `isValidBarcode` and `decodeBarcodeFromFile` (native `BarcodeDetector`, else lazy zxing) |
| `pwa/api/_lookup.js` (new) | Server-only: `pickMatch`, `resolveFood`, `lookupFoods` (underscore prefix = not a route) |
| `pwa/api/_off.js` (new) | Server-only: `fetchOffProduct`, `getProductsByBarcode` (cache in `foods`) |
| `pwa/api/analyze.js` | New prompt and response shape; barcode context; calls the lookups |
| `supabase/schema.sql` | `pg_trgm`, `public.foods`, `search_foods()`, `entries.barcodes` |
| `scripts/package.json` (new) | `{"type":"module","private":true}` + `exceljs` |
| `scripts/lib/csv.mjs`, `scripts/lib/upload.mjs` (new) | CSV parsing; batched PostgREST upsert |
| `scripts/sources/usda.mjs`, `indb.mjs`, `ifct.mjs`, `off.mjs` (new) | Pure row builders, one per source |
| `scripts/import-foods.mjs` (new) | CLI: `node scripts/import-foods.mjs <usda|indb|ifct|off> <paths…>` |
| `pwa/db.js` | `barcodes` mapping, `saveAnalysis`, `searchFoods` |
| `pwa/app.js`, `pwa/index.html`, `pwa/styles.css` | Grams editing, source labels and attribution, barcode capture, swap match |
| `pwa/sw.js` | Cache bump and new shell files |
| `tests/*.test.mjs` (new) | `node --test` suites |
| `pwa/README.md` | Data model, data sources and licences, import commands |

### `public.foods` row (all sources)

| column | type | notes |
|---|---|---|
| `id` | text pk | `'<source>:<source_id>'`, e.g. `fndds:2341`, `indb:ASC001`, `ifct:A001`, `off:8901063010147` |
| `source` | text | check in `('fndds','sr_legacy','indb','ifct','off')` |
| `source_id` | text not null | |
| `name` | text not null | |
| `brand` | text null | `off` only |
| `calories`, `protein_g`, `carbs_g`, `fat_g` | numeric | per 100 g; `calories` not null, others default 0 |
| `serving_g` | numeric null | `off` `serving_quantity`; INDB serving weight when available |
| `search_text` | text generated stored | `lower(name || coalesce(' ' || brand, ''))`, GIN `extensions.gin_trgm_ops` index |
| `updated_at` | timestamptz default now() | |

### New `entries.analysis` shape (status `done`)

```js
{
  status: 'done',
  calories, protein_g, carbs_g, fat_g,          // = sumFoods(foods)
  foods: [{
    name, quantity,                             // from the model
    grams,                                      // 1–2000, or null when unknown
    calories, protein_g, carbs_g, fat_g,        // for this portion
    per100: { calories, protein_g, carbs_g, fat_g } | null,
    source: 'fndds'|'sr_legacy'|'indb'|'ifct'|'off'|'ai',
    food_id: string | null,                     // foods.id
    matched_name: string | null,                // foods.name (+ brand for off)
  }],
  confidence, model, analyzed_at,
  edited_at?: ISO string
}
```

---

### Task 1: Shared nutrition math and barcode validation

**Files:**
- Create: `pwa/nutrition.js`, `pwa/barcode.js`, `tests/nutrition.test.mjs`, `tests/barcode.test.mjs`
- Modify: `pwa/sw.js`

**Interfaces:**
- Produces (`pwa/nutrition.js`):
  - `export const NUTRIENT_KEYS = ['calories', 'protein_g', 'carbs_g', 'fat_g']`
  - `export function clampGrams(g: unknown): number | null`: `parseFloat` on strings; `null` for non-finite or ≤ 0; otherwise clamps to 1–2000, rounded to 0.1.
  - `export function scaleFood(food, grams): Food`: returns a new object. Returns `food` itself unchanged when `food.per100` is missing or `clampGrams(grams)` is `null`. Otherwise sets `grams` and each key to `round1(per100[k] * g / 100)`.
  - `export function sumFoods(foods): {calories, protein_g, carbs_g, fat_g}`: sums each key, non-numbers count as 0, rounds to 0.1.
- Produces (`pwa/barcode.js`):
  - `export function isValidBarcode(code: string): boolean`: true only for 8, 12 or 13 digits with a valid GS1 check digit.
  - `export async function decodeBarcodeFromFile(file: File): Promise<string | null>`: uses `new BarcodeDetector({formats:['ean_13','ean_8','upc_a','upc_e']})` on an `ImageBitmap` when `'BarcodeDetector' in window`. Otherwise it does `await import('https://cdn.jsdelivr.net/npm/@zxing/browser@<exact version>/+esm')` and uses `BrowserMultiFormatReader.decodeFromImageUrl` on an object URL (revoked afterwards). Returns the first value that passes `isValidBarcode`, or `null`. Pin the version from `npm view @zxing/browser version` and confirm the `+esm` URL loads.

- [ ] **Step 1: Write the failing tests.**
  - `clampGrams`: `150`→`150`, `"200g"`→`200`, `0`→`null`, `-5`→`null`, `"abc"`→`null`, `''`→`null`, `9000`→`2000`, `0.4`→`1`.
  - `scaleFood`: per100 `{calories:130,protein_g:2.7,carbs_g:28.2,fat_g:0.3}` at `150` → `{calories:195, protein_g:4.1, carbs_g:42.3, fat_g:0.5, grams:150}`. With `''` → `assert.equal(result, food)`. Without `per100` → unchanged.
  - `sumFoods`: `{195,4.1,42.3,0.5}` + `{165.4,31,0,3.6}` → `{calories:360.4, protein_g:35.1, carbs_g:42.3, fat_g:4.1}`. `[]` → zeros. `calories: undefined` counts as 0.
  - `isValidBarcode`: true for `'4006381333931'`, `'036000291452'`, `'96385074'`; false for `'4006381333932'`, `'123'`, `'abc'`, `''`.
  (Only `isValidBarcode` is unit-tested from `barcode.js`. Import it in a way that doesn't touch `window` at module load.)
- [ ] **Step 2: Run** `node --test tests/`. Expected: FAIL (modules missing).
- [ ] **Step 3: Implement both modules.**
- [ ] **Step 4: Run** `node --test tests/`. Expected: PASS.
- [ ] **Step 5: Service worker:** set `CACHE_VERSION = 'v8'` and add `'./nutrition.js'` and `'./barcode.js'` to `SHELL`.
- [ ] **Step 6: Commit** — `git add pwa/nutrition.js pwa/barcode.js pwa/sw.js tests/` → `"Add shared nutrition math and barcode validation"`.

---

### Task 2: Foods table, search function, import framework and USDA data

**Files:**
- Modify: `supabase/schema.sql` (new section `-- ============ foods (nutrition reference) ============` before `hardening`, plus `entries.barcodes`)
- Create: `scripts/package.json`, `scripts/lib/csv.mjs`, `scripts/lib/upload.mjs`, `scripts/sources/usda.mjs`, `scripts/import-foods.mjs`, `tests/import-usda.test.mjs`
- Modify: `.gitignore` (add `scripts/node_modules/`)

**Interfaces:**
- Produces (SQL):
  - `create extension if not exists pg_trgm with schema extensions;`
  - `public.foods` as in the table above. RLS enabled. Policy `foods_select_all` `for select to authenticated using (true)`. No write policies (only the service role writes).
  - `alter table public.entries add column if not exists barcodes text[] not null default '{}'` with a check constraint `cardinality(barcodes) <= 5` (add it guarded so a re-run doesn't fail).
  - `public.search_foods(q text, n int default 8, sources text[] default null) returns table(id text, source text, name text, brand text, calories numeric, protein_g numeric, carbs_g numeric, fat_g numeric, serving_g numeric, score real)`. `language sql stable security invoker set search_path = '' set pg_trgm.word_similarity_threshold = 0.3`. Filter `lower(q) operator(extensions.<%) f.search_text` (uses the index) and `(sources is null or f.source = any(sources))`. Score `extensions.word_similarity(lower(q), f.search_text)`. Order by score desc, then `length(f.name)` asc. Limit `least(greatest(n,1),20)`. Returns no rows for a null or blank `q`.
  - `revoke execute on function public.search_foods(text,int,text[]) from public, anon; grant execute … to authenticated, service_role;`
- Produces (JS):
  - `scripts/lib/csv.mjs`: `export function parseCsv(text, delimiter = ','): string[][]` (RFC 4180: quotes, `""`, embedded commas and newlines, `\r\n`), and `export function rowsToObjects(rows): object[]` (first row is the header).
  - `scripts/lib/upload.mjs`: `export async function upsertFoods(rows, {url, key, batchSize = 500})`: POSTs to `${url}/rest/v1/foods?on_conflict=id` with `apikey`, `Authorization: Bearer`, `Prefer: resolution=merge-duplicates,return=minimal`. Throws with the response body on any non-2xx. Returns the count.
  - `scripts/sources/usda.mjs`: `export const USDA_NUTRIENTS = {1008:'calories',1003:'protein_g',1005:'carbs_g',1004:'fat_g'}` and `export function buildUsdaRows(foodCsv, foodNutrientCsv, source: 'fndds'|'sr_legacy'): FoodRow[]`. Columns are found by header name (`fdc_id`, `description`; `fdc_id`, `nutrient_id`, `amount`). Rows without energy are dropped, missing macros become 0, and `id = source + ':' + fdc_id`.
  - `scripts/import-foods.mjs`: `node scripts/import-foods.mjs usda <fndds_dir> <sr_legacy_dir>` reads `food.csv` + `food_nutrient.csv` from each directory. Env: `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`. Prints counts per source and exits non-zero on error. The `indb`, `ifct` and `off` subcommands are added by Tasks 3 and 4.

- [ ] **Step 1: Write the failing tests** (`tests/import-usda.test.mjs`):
  - `parseCsv('a,"b,c","d ""e"""\r\n1,2,3\n')` → `[['a','b,c','d "e"'],['1','2','3']]`. A quoted field containing `\n` stays one field. With `'\t'` as the delimiter, `'x\ty\n'` → `[['x','y']]`.
  - `buildUsdaRows`: food.csv with foods 1001 "Rice, white, cooked" and 1002 "Water, tap"; nutrients 1001: 1008=130, 1003=2.7, 1005=28.2, 1004=0.3; 1002: only 1003=0. Result: exactly `[{id:'sr_legacy:1001', source:'sr_legacy', source_id:'1001', name:'Rice, white, cooked', brand:null, calories:130, protein_g:2.7, carbs_g:28.2, fat_g:0.3, serving_g:null}]`.
- [ ] **Step 2: Run** `node --test tests/`. Expected: FAIL.
- [ ] **Step 3: Implement** the csv, upload, usda and CLI modules.
- [ ] **Step 4: Run** `node --test tests/`. Expected: PASS.
- [ ] **Step 5: Add the SQL** to `supabase/schema.sql`. **Apply it to the live project** (ref `gumlzhyllcqbkbkudzll`) through the SQL editor or Supabase MCP `apply_migration`. Run `get_advisors` for security and performance and expect no new findings for `foods`, `search_foods` or `entries`.
- [ ] **Step 6: Download** (with user OK; about 100 MB total) the **FNDDS** and **SR Legacy** CSV zips from https://fdc.nal.usda.gov/download-datasets into the scratchpad. Unzip each into its own folder. In `scripts/`, run `npm install`. **The user runs** this in their own terminal, so the secret key never enters chat:
  ```bash
  SUPABASE_URL=https://gumlzhyllcqbkbkudzll.supabase.co SUPABASE_SERVICE_ROLE_KEY=<secret> node scripts/import-foods.mjs usda <fndds_dir> <sr_legacy_dir>
  ```
  Expected: roughly 5,000+ `fndds` and 7,000+ `sr_legacy` rows.
- [ ] **Step 7: Commit** — `git add supabase/schema.sql scripts/ tests/ .gitignore` → `"Add foods reference table, search function and USDA importer"`.

---

### Task 3: Indian data: INDB recipes and IFCT 2017

**Files:**
- Create: `scripts/sources/indb.mjs`, `scripts/sources/ifct.mjs`, `tests/import-indian.test.mjs`
- Modify: `scripts/import-foods.mjs` (add `indb` and `ifct` subcommands), `pwa/README.md` (data sources and licences section, covering all four sources)

**Interfaces:**
- Consumes: `parseCsv`, `rowsToObjects`, `upsertFoods` (Task 2).
- Produces:
  - `export function buildIndbRows(records: object[], columns): FoodRow[]`: `records` are worksheet rows as objects (header → value). `columns` maps `{id, name, calories, protein_g, carbs_g, fat_g, serving_g?}` to the real header names. The defaults expected, following the repo README's naming, are `food_code`, `food_name`, `energy_kcal`, `protein_g`, `carb_g`, `fat_g`. Rows with a non-numeric or missing energy value are dropped. `source 'indb'`, `id 'indb:'+code`.
  - `export function buildIfctRows(records: object[], columns): FoodRow[]`: the same pattern. Energy is converted with `kcal = kJ / 4.184` (rounded 0.1) when the energy column is in kJ (`columns.energyUnit: 'kJ' | 'kcal'`). `source 'ifct'`, `id 'ifct:'+code`.
  - CLI: `import-foods.mjs indb <INDB.xlsx>` reads the first worksheet with `exceljs`. `import-foods.mjs ifct <compositions.csv>`.

- [ ] **Step 1: Inspect the real headers first** (with user OK for each download):
  - INDB: `INDB.xlsx` (about 1 MB) from `https://github.com/lindsayjaacks/Indian-Nutrient-Databank-INDB-` into the scratchpad. List the worksheet names and the first row. Confirm there are **per-100 g** energy, protein, carbohydrate and fat columns, and find a serving-weight column if one exists. If values are per serving only, stop and report to the user before going on.
  - IFCT: `npm pack @ifct2017/compositions` in the scratchpad (about 1 MB), extract it, find its CSV, and list the header. INFOODS tagnames are expected (`enerc` energy in kJ, `protcnt`, `fatce`, `choavldf`). Confirm the unit of the energy column.
  - Record the confirmed header names as the default `columns` in each builder.
- [ ] **Step 2: Write the failing tests** (`tests/import-indian.test.mjs`) using those exact header names:
  - `buildIndbRows` with two records, `{food_code:'ASC001', food_name:'Jeera rice', energy_kcal:'152', protein_g:'3.1', carb_g:'26.4', fat_g:'3.6'}` and one with `energy_kcal:''`, → one row `{id:'indb:ASC001', source:'indb', name:'Jeera rice', calories:152, protein_g:3.1, carbs_g:26.4, fat_g:3.6, brand:null}`.
  - `buildIfctRows` with energy `1000` kJ → `calories 239`. Same record with `energyUnit:'kcal'` and energy `350` → `calories 350`.
- [ ] **Step 3: Run** `node --test tests/`. Expected: FAIL.
- [ ] **Step 4: Implement** both builders and the CLI subcommands.
- [ ] **Step 5: Run** `node --test tests/`. Expected: PASS.
- [ ] **Step 6: The user imports both** with the same env pattern as Task 2: `node scripts/import-foods.mjs indb <path>` and `node scripts/import-foods.mjs ifct <path>`. Expected: about 1,000 `indb` and about 500 `ifct` rows.
- [ ] **Step 7: Quality probe** (all sources so far) against the live DB:
  ```sql
  select q, s, (select name from public.search_foods(q, 1, s)) top, (select score from public.search_foods(q, 1, s)) score
  from (values
    ('Jeera rice', array['indb']), ('Dal tadka', array['indb']), ('Chapati', array['indb']), ('Aloo paratha', array['indb']),
    ('Paneer butter masala', array['indb']), ('Idli', array['indb']), ('Masala dosa', array['indb']),
    ('Rice, white, cooked', array['fndds','sr_legacy','ifct']), ('Chicken breast, roasted', array['fndds','sr_legacy','ifct']),
    ('Egg, whole, boiled', array['fndds','sr_legacy','ifct']), ('Banana, raw', array['fndds','sr_legacy','ifct']),
    ('Guava, raw', array['fndds','sr_legacy','ifct']), ('Milk, whole', array['fndds','sr_legacy','ifct'])
  ) t(q, s);
  ```
  Expected: each `top` is the obvious food with score ≥ 0.45, and no raw-grain row wins a cooked query (Review Focus 3). If several miss, adjust the ordering in `search_foods`, not the threshold. Put the final table in the commit body.
- [ ] **Step 8: README:** sources, licences (as in Global Constraints), the import commands, and "never commit data files".
- [ ] **Step 9: Commit** — `git add scripts/ tests/ pwa/README.md` → `"Import Indian recipes (INDB) and IFCT 2017 food data"`.

---

### Task 4: Open Food Facts: India product subset and live barcode lookup

**Files:**
- Create: `scripts/sources/off.mjs`, `pwa/api/_off.js`, `tests/off.test.mjs`
- Modify: `scripts/import-foods.mjs` (add `off` subcommand)

**Interfaces:**
- Consumes: `upsertFoods` (Task 2).
- Produces:
  - `scripts/sources/off.mjs`: `export function offRowFromTsv(fields: string[], idx: Record<string, number>): FoodRow | null`. `idx` maps header names to positions: `code`, `product_name`, `brands`, `countries_tags`, `energy-kcal_100g`, `proteins_100g`, `carbohydrates_100g`, `fat_100g`, `serving_quantity`. It returns `null` unless `countries_tags` (comma list) contains `en:india`, `product_name` is non-blank, and kcal is finite in 0–900. Missing macros become 0. `brand` = first entry of `brands`. `id 'off:'+code`.
  - CLI `import-foods.mjs off <products.csv.gz>`: streams through `zlib.createGunzip()` and `readline` (the dump is tab-separated with no quoting), maps the header once, upserts in batches of 500, and logs progress every 100k lines.
  - `pwa/api/_off.js`:
    - `export async function fetchOffProduct(code, { fetchImpl = fetch, userAgent, timeoutMs = 4000 } = {}): Promise<FoodRow | null>`: `GET https://world.openfoodfacts.org/api/v2/product/${code}?fields=code,product_name,brands,nutriments,serving_quantity` with `User-Agent` and `AbortSignal.timeout(timeoutMs)`. Calories come from `nutriments['energy-kcal_100g']`, else `nutriments.energy_100g / 4.184`. Returns `null` (never throws) on network error, timeout, non-2xx, `status !== 1`, or missing energy.
    - `export async function getProductsByBarcode(supabase, codes, log): Promise<FoodRow[]>`: checks `foods` for `id in ('off:'+code…)` first, live-fetches only the missing ones (in parallel), upserts the found ones (`source 'off'`), and returns rows in the order of `codes`. Invalid codes are skipped. Logs `{cached, fetched, missing}`.

- [ ] **Step 1: Write the failing tests** (`tests/off.test.mjs`):
  - `offRowFromTsv`: an India row (`code '8901719110047'`, `countries_tags 'en:india,en:nepal'`, name "Parle-G Original Gluco Biscuits", brands "Parle,Parle Products", kcal `451`, protein `6.9`, carbs `77.4`, fat `12.5`, serving `18.8`) → `{id:'off:8901719110047', source:'off', name:'Parle-G Original Gluco Biscuits', brand:'Parle', calories:451, protein_g:6.9, carbs_g:77.4, fat_g:12.5, serving_g:18.8}`. A `en:france` row → `null`. Blank name → `null`. kcal `'2500'` → `null`.
  - `fetchOffProduct` with stub `fetchImpl`: a 200 response with `{status:1, product:{product_name:'X', brands:'B', nutriments:{'energy-kcal_100g':100, proteins_100g:5}}}` → a row with `calories 100, protein_g 5, carbs_g 0`. `nutriments:{energy_100g:1000}` only → `calories 239`. `{status:0}` → `null`. 503 → `null`. A stub that rejects → `null` (Review Focus 2). Assert the stub received a `User-Agent` header.
- [ ] **Step 2: Run** `node --test tests/`. Expected: FAIL.
- [ ] **Step 3: Implement** `off.mjs`, the CLI subcommand and `_off.js`.
- [ ] **Step 4: Run** `node --test tests/`. Expected: PASS.
- [ ] **Step 5: Download** (with user OK; **about 1 GB**) `https://static.openfoodfacts.org/data/en.openfoodfacts.org.products.csv.gz` into the scratchpad. **The user runs** `node scripts/import-foods.mjs off <path>`. Expected: tens of thousands of `off` rows. Report the real count. Then probe: `select name, brand, score from public.search_foods('Parle-G biscuits', 3, array['off'])` and `('Maggi noodles' …)`. Expected: a matching branded product first.
- [ ] **Step 6: Commit** — `git add scripts/ pwa/api/_off.js tests/` → `"Add Open Food Facts India import and barcode lookup"`.

---

### Task 5: Server lookup and the new analyze flow

**Files:**
- Create: `pwa/api/_lookup.js`, `tests/lookup.test.mjs`
- Modify: `pwa/api/analyze.js`

**Interfaces:**
- Consumes: `clampGrams`, `scaleFood`, `sumFoods` from `../nutrition.js` (Task 1); the `search_foods` RPC (Task 2); `getProductsByBarcode` (Task 4).
- Produces (`pwa/api/_lookup.js`):
  - `export const MATCH_THRESHOLD = 0.45`
  - `export function pickMatch(candidates: (Row & {score:number} | null)[]): Row | null`: the first non-null candidate whose `score >= MATCH_THRESHOLD`, in array order.
  - `export function resolveFood(item, match): Food`: `item` is one sanitised model food `{name, quantity, grams, usda_query, brand, product, calories, protein_g, carbs_g, fat_g}`. With `g = clampGrams(item.grams)`:
    - `match && g !== null` → `scaleFood({name, quantity, per100:<match nutrients as numbers>, source: match.source, food_id: match.id, matched_name: match.brand ? \`${match.brand} ${match.name}\` : match.name}, g)`
    - otherwise → `{name, quantity, grams: g, <item nutrients>, per100: g ? <item nutrients × 100 / g, round 0.1> : null, source:'ai', food_id:null, matched_name:null}`
  - `export async function lookupFoods(supabase, items, products, log): Promise<Food[]>`: for each item, in parallel, builds candidates in priority order:
    1. `products[item.product - 1]` with `score: 1`, when `item.product` is a valid 1-based index
    2. `item.brand` ? top `search_foods(\`${item.brand} ${item.name}\`, 1, ['off'])` : null
    3. top `search_foods(item.name, 1, ['indb'])`
    4. top `search_foods(item.usda_query || item.name, 1, ['fndds','sr_legacy','ifct'])`

    Then `resolveFood(item, pickMatch(candidates))`. Skip the RPCs for later candidates when an earlier one already meets the threshold. An RPC error or rejection for a candidate → `log.warn('food lookup failed', {name, detail})`, and that candidate is `null`. Logs one `lookup` info line with counts per source.

- [ ] **Step 1: Write the failing tests** (`tests/lookup.test.mjs`), with a stub `supabase.rpc(name, args)` that returns canned rows keyed by `args.sources[0]`:
  - `pickMatch([null, {score:0.3}, {id:'indb:1', score:0.6}, {id:'fndds:1', score:0.9}])` → the `indb:1` row (priority beats score).
  - `resolveFood` with match `{id:'fndds:1001', source:'fndds', name:'Rice, white, cooked', calories:130, protein_g:2.7, carbs_g:28.2, fat_g:0.3}` and grams 150 → `source 'fndds'`, `calories 195`, `food_id 'fndds:1001'`, `grams 150`.
  - `resolveFood` with `match null`, grams 150, model calories 250 → `source 'ai'`, `per100.calories 166.7`.
  - grams missing / `0` / `"abc"` with a match → `source 'ai'`, `grams null`, `per100 null` (Review Focus 1).
  - grams `9000` with that match → `grams 2000`, `calories 2600`.
  - `matched_name` for an `off` match with brand `'Parle'` and name `'Parle-G'` → `'Parle Parle-G'`.
  - `lookupFoods` with `item.product = 1` and `products = [offRow]` → `source 'off'` and no RPC calls made.
  - `lookupFoods` where the `indb` stub returns score 0.7 → `source 'indb'`, and the USDA RPC is not called.
  - `lookupFoods` with a stub whose `rpc` rejects → resolves to all-`ai` foods, and `log.warn` was called.
- [ ] **Step 2: Run** `node --test tests/`. Expected: FAIL.
- [ ] **Step 3: Implement** `pwa/api/_lookup.js`.
- [ ] **Step 4: Run** `node --test tests/`. Expected: PASS.
- [ ] **Step 5: Update `pwa/api/analyze.js`:**
  - Select `barcodes` with the entry. `const products = await getProductsByBarcode(supabase, entry.barcodes ?? [], log)`. When it isn't empty, add a numbered context block to the prompt: `Scanned packaged products:\n1) <brand> <name> (serving <serving_g> g)`.
  - Replace the prompt's JSON shape with
    `{"foods":[{"name":"string","quantity":"string","grams":number,"usda_query":"string","brand":"string|null","product":number|null,"calories":number,"protein_g":number,"carbs_g":number,"fat_g":number}],"confidence":"low"|"medium"|"high"}`
    and these instructions:
    - List each distinct food separately, using its common name, Indian dish names included (for example "Jeera rice" and "Dal tadka", not "rice and dal").
    - `grams` is the edible weight of the visible portion. Count drinks in ml as grams.
    - `usda_query` is a USDA FoodData Central-style description: main noun first, comma-separated, with the cooking method ("Rice, white, cooked").
    - `brand` is only for a packaged product whose brand is visible or tagged.
    - `product` is the number of the scanned product this food is, else null. For a scanned product, estimate grams from the visible amount, using the serving size as a guide.
    - The numbers are your own estimate for that portion.

    Drop `total`.
  - Sanitise each model food as today, plus `grams` (raw), `usda_query` / `brand` (String, max 80 chars, empty → null) and `product` (integer or null).
  - `const foods = await lookupFoods(supabase, items, products, log)`; `analysis = { status:'done', ...sumFoods(foods), foods, confidence, model, analyzed_at }`.
  - `max_tokens` 1024 → 1500.
  - Add `.eq('user_id', userId)` to both `entries` updates that lack it (the save and the AI-failure write).
- [ ] **Step 6: Verify on a preview deployment** (needs the key prerequisite): `cd pwa && vercel`. On the preview URL, add (a) a common meal photo (rice + chicken) and (b) an Indian meal photo (dal, rice, roti). Pass if each entry's `analysis.foods[]` has `grams`, `per100` and database sources: at least one `indb` item for (b). Check with `select analysis from entries order by created_at desc limit 2`. The function logs should show a `lookup` line with per-source counts.
- [ ] **Step 7: Commit** — `git add pwa/api/ tests/` → `"Resolve foods against nutrition databases scaled by grams"`.

---

### Task 6: Editable grams, source labels and attribution

**Files:**
- Modify: `pwa/db.js`, `pwa/app.js` (`renderAiBox` near line 615, editor save handler near line 748), `pwa/styles.css`

**Interfaces:**
- Consumes: `scaleFood`, `sumFoods` (Task 1); the analysis shape (Task 5).
- Produces:
  - `FoodAPI.saveAnalysis(entryId, analysis): Promise<void>`: `update({ analysis }).eq('id', entryId)` under the user's session; `assertOk(error, 'saveAnalysis:')`.
  - `draft.analysisDirty: boolean` and `function recomputeDraftAnalysis()` in `app.js`: `draft.analysis = { ...a, ...sumFoods(a.foods), edited_at: new Date().toISOString() }`, set dirty, then `renderAiBox()`. Task 8 uses both.
  - `const SOURCE_LABELS = { fndds:'USDA', sr_legacy:'USDA', indb:'Indian Nutrient Databank', ifct:'IFCT 2017', off:'Open Food Facts', ai:'AI estimate' }` in `app.js`.

Behaviour:
- For each food with `per100`, show a number input (`inputmode="decimal" min="1" max="2000" step="1"`, at least 44 px tall) holding `grams` (empty if null), a "g" suffix, and a small label: `<SOURCE_LABELS[source]>: <matched_name>`, or `AI estimate` for `ai`. On `change`, replace the food with `scaleFood(food, value)` and call `recomputeDraftAnalysis()`. If `scaleFood` returns the food unchanged, restore the previous input value.
- Under the foods list, show an attribution line naming the distinct database sources used in this analysis, e.g. "Data: USDA FoodData Central, Indian Nutrient Databank, Open Food Facts (ODbL)". Leave it out when every food is `ai`.
- Foods without `per100` render exactly as they do today.
- Editor save: after `updateEntry`, if `draft.analysisDirty`, `await FoodAPI.saveAnalysis(draft.id, draft.analysis)`. Closing without saving discards edits.

- [ ] **Step 1: Add `FoodAPI.saveAnalysis`.**
- [ ] **Step 2: Implement the grams input, labels, attribution line and `recomputeDraftAnalysis`, with styles.**
- [ ] **Step 3: Run** `node --test tests/`. Expected: PASS.
- [ ] **Step 4: Browser check** (preview deployment): open the Task 5 entry. Change rice 150 → 300 g: its calories double and the totals update. Type `-5`: the value reverts. Save and reopen: 300 g persists. The day total in the list reflects the change.
- [ ] **Step 5: Commit** — `"Let users correct food weights and see data sources"`.

---

### Task 7: Barcode capture in the editor

**Files:**
- Modify: `pwa/index.html` (a barcode row in the editor, above the AI box), `pwa/app.js`, `pwa/db.js`, `pwa/styles.css`

**Interfaces:**
- Consumes: `isValidBarcode`, `decodeBarcodeFromFile` (Task 1); `entries.barcodes` (Task 2); `getProductsByBarcode` via analyze (Tasks 4–5).
- Produces: `entry.barcodes: string[]` in `rowToEntry`, written by `createEntry` and `updateEntry`; `draft.barcodes`.

Behaviour:
- The editor gets an "Add barcode" button that opens a hidden `<input type="file" accept="image/*" capture="environment">`, plus a small "Type it" link that reveals a numeric text input.
- A photo goes through `decodeBarcodeFromFile`. Success adds the code as a removable chip. `null` → `toast('No barcode found. Try a closer, sharper photo or type the number.')`.
- A typed code is added only if `isValidBarcode`, else `toast('That barcode number isn't valid. Check the digits.')`.
- At most 5 codes, no duplicates.
- On a new entry, the codes save with the entry and the existing post-save estimate uses them. On an existing entry, changing codes marks the entry for save, and the user taps "Estimate again" to apply them (the AI box hint says so when codes changed since the last estimate).

- [ ] **Step 1: Map `barcodes`** in `db.js` (`rowToEntry`, `createEntry`, `updateEntry`).
- [ ] **Step 2: Implement** the barcode row, chips, photo decode and typed entry.
- [ ] **Step 3: Browser check** on an **iPhone in the installed PWA** (zxing path) and on desktop Chrome (native path, if available): photograph a packaged item's barcode → chip appears → save → estimate. Pass if the food for that product has `source 'off'` and `matched_name` is the product, and the attribution line includes Open Food Facts. Typing `4006381333932` is rejected.
- [ ] **Step 4: Commit** — `"Add barcode capture for packaged foods"`.

---

### Task 8: Swap a food's match

**Files:**
- Modify: `pwa/db.js`, `pwa/app.js`, `pwa/styles.css`

**Interfaces:**
- Consumes: `search_foods` (Task 2), `scaleFood` (Task 1), `recomputeDraftAnalysis` / `SOURCE_LABELS` (Task 6).
- Produces: `FoodAPI.searchFoods(q, n = 8): Promise<Row[]>`: `sb.rpc('search_foods', { q, n })` across all sources, with `assertOk`. Returns `[]` for a blank `q` without a request.

Behaviour:
- Each new-shape food row gets a "Change" text button. It opens an inline search under the row, prefilled with `matched_name ?? name` and debounced at 300 ms. Each result shows name, brand, source label and `kcal/100 g`.
- Picking a result replaces the food with `scaleFood({ ...food, per100:<result nutrients>, source: result.source, food_id: result.id, matched_name }, food.grams ?? result.serving_g ?? 100)`, then calls `recomputeDraftAnalysis()` and closes the search.
- A search error → `toast('Search failed, try again')` plus a logger error.
- Old-shape entries show no Change button.

- [ ] **Step 1: Add `FoodAPI.searchFoods`.**
- [ ] **Step 2: Implement** the Change / search / pick flow.
- [ ] **Step 3: Browser check:** swap "rice" to an INDB "Jeera rice": calories update from its per-100 g × current grams. Save and reopen: it persists. Open an entry analysed before this branch: old read-only list, no grams input, no Change button, no attribution line (Review Focus 5). Then run through sign in → add → estimate → edit → delete → export.
- [ ] **Step 4: Commit** — `"Allow swapping a food's database match"`.

---

### Task 9: Release

- [ ] **Step 1:** Run `node --test tests/`. Expected: all pass.
- [ ] **Step 2:** `pwa/sw.js` is at `v8`, `SHELL` has `./nutrition.js` and `./barcode.js`, and `git status` shows no data files staged.
- [ ] **Step 3:** Open a PR `feat/nutrition-db-lookup` → `main`. Note that the `fix/estimate-failures-and-local-sw` commits come with it, that the schema and all four imports were applied to the live project (with row counts), the key prerequisite, the optional `OFF_USER_AGENT` env var, and the data licence notes.
- [ ] **Step 4:** After merge, `cd pwa && vercel --prod`, then repeat the Task 5 Step 6 check and the Task 7 barcode check on production.
