# CLAUDE.md

Food Logger: mobile-first PWA. The user snaps a meal photo and tags it, and a Groq vision model estimates calories and macros. Setup, architecture and the data model are in [pwa/README.md](pwa/README.md); read it before larger changes.

## Layout

- `pwa/`: the whole app, and the Vercel project root (run `vercel` from here, not the repo root)
  - `index.html`, `styles.css`, `app.js` (UI and app logic), `db.js` (the `FoodAPI` data layer over Supabase), `logger.js`, `config.js`, `sw.js`, `manifest.webmanifest`
  - `api/`: server code, Vercel serverless functions (Node, ESM): `analyze.js`, `review.js`, `plan.js`, `daylog.js`, `nightly-review.js`, `hevy.js`. Files prefixed `_` (`_hevy.js`, `_shared.js`, …) are shared modules, not functions.
- `supabase/schema.sql`: the database schema, RLS and storage policies. It is the source of truth and there is no migrations folder.

## Hard rules

- **Zero build.** Vanilla ES modules served as-is: no bundler, framework, TypeScript or transpile step. The browser imports `supabase-js` from the jsDelivr CDN (`db.js`). The `package.json` dependency exists only for `api/analyze.js`.
- **Bump `CACHE_VERSION` in `pwa/sw.js`** whenever any shell file changes (html/css/js/manifest/icons). Otherwise installed PWAs keep serving the old cached shell. Any new shell file must also go into the `SHELL` list.
- **Keep secrets server-side.** `SUPABASE_SERVICE_ROLE_KEY` and `GROQ_API_KEY` live only in Vercel env vars and are read in `api/analyze.js`. `config.js` holds the public anon/publishable key, which is safe to commit because RLS protects the data.
- **Every user-data access goes through RLS.** The client uses the anon key and the user's session. The service-role client in `api/analyze.js` bypasses RLS, so it must keep scoping queries to the verified user's id.
- **Schema changes:** edit `supabase/schema.sql` and keep it re-runnable (`if not exists`, `drop policy if exists`). Write RLS policies with `(select auth.uid())`, not a bare `auth.uid()` (a Supabase performance advisor rule). The change must also be applied to the live Supabase project, which is a separate step.
- **User text in prompts goes through `fenced()` / `fencedInline()` from `api/_guard.js`**, and the system prompt includes `GUARD_RULE`. Check model output before saving it (see `verifyReply` in `daylog.js`).
- Storage paths are `<user_id>/<entry_id>.jpg` (and a thumbnail) in the private `meals` bucket. Storage policies key on the first folder segment, so don't change this shape.

## Conventions

- Data access goes through `FoodAPI` in `db.js`. Turn Supabase errors into real `Error`s with `assertOk`, because supabase-js 5xx errors can carry the message `"{}"`.
- DB rows map to app objects in `rowToEntry`: `eaten_at` becomes `timestamp` (ms) and snake_case becomes camelCase.
- `entries.analysis` jsonb moves through `{status:'pending'}` → `{status:'done', calories, protein_g, carbs_g, fat_g, foods[], confidence, model, analyzed_at}`.
- Daily nutrition goals live in Supabase auth `user_metadata.goals`, not in a table.
- Logging: client code uses `createLogger(scope)` from `logger.js`, not `console.*` (debug output appears with `?debug=1`, and `__foodlogDump()` returns the buffer). The server writes one JSON log line per stage with a `rid`, and error responses include `requestId`.
- Images are downscaled on the client (1280px JPEG plus a 200px thumbnail) before upload.
- Auth is an email magic link plus a one-time code (the Supabase project sends 8 digits; the field accepts up to 10). The OTP is the path that works inside an installed iOS PWA, so keep it working.

## Running and checking

```bash
cd pwa && npm install && npx vercel dev   # static app + /api/analyze on localhost:3000
```

`npx serve pwa` works for everything except `/api/analyze`. Pure modules (`game.js`, `activity.js`, `nutrition.js`, `plans.js`, `budgets.js`, `habits.js`, `suggest.js`, `daylog.js`, `grounding.js`, `api/_guard.js`, `api/_hevy.js`, the importers) have tests: `node --test tests/`. There is no linter or CI. To verify a change, run the app in a browser and exercise the flow you touched: sign in, add an entry, wait for the analysis, edit, delete, export.

Deploy: `cd pwa && vercel --prod`.
