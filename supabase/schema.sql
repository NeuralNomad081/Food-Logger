-- Food Logger — Supabase schema
-- Run in Supabase Dashboard → SQL Editor (one shot, idempotent-ish).

-- RLS policies wrap auth.uid() in a subselect so it is evaluated once per
-- statement, not once per row (Supabase advisor 0003).

-- ============ entries table ============

create table if not exists public.entries (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  eaten_at    timestamptz not null default now(),
  meal        text not null check (meal in ('breakfast', 'lunch', 'dinner', 'snack')),
  tags        text[] not null default '{}',
  note        text not null default '',
  image_path  text,
  thumb_path  text,
  analysis    jsonb not null default '{"status": "pending"}'::jsonb,
  created_at  timestamptz not null default now()
);

create index if not exists entries_user_eaten_idx
  on public.entries (user_id, eaten_at desc);

alter table public.entries enable row level security;

drop policy if exists "entries_select_own" on public.entries;
create policy "entries_select_own" on public.entries
  for select to authenticated using ((select auth.uid()) = user_id);

drop policy if exists "entries_insert_own" on public.entries;
create policy "entries_insert_own" on public.entries
  for insert to authenticated with check ((select auth.uid()) = user_id);

drop policy if exists "entries_update_own" on public.entries;
create policy "entries_update_own" on public.entries
  for update to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

drop policy if exists "entries_delete_own" on public.entries;
create policy "entries_delete_own" on public.entries
  for delete to authenticated using ((select auth.uid()) = user_id);

-- ============ storage bucket ============
-- Private bucket; files live under <user_id>/<entry_id>.jpg

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('meals', 'meals', false, 5242880, array['image/jpeg'])
on conflict (id) do nothing;

drop policy if exists "meals_select_own" on storage.objects;
create policy "meals_select_own" on storage.objects
  for select to authenticated
  using (bucket_id = 'meals' and (storage.foldername(name))[1] = (select auth.uid())::text);

drop policy if exists "meals_insert_own" on storage.objects;
create policy "meals_insert_own" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'meals' and (storage.foldername(name))[1] = (select auth.uid())::text);

drop policy if exists "meals_update_own" on storage.objects;
create policy "meals_update_own" on storage.objects
  for update to authenticated
  using (bucket_id = 'meals' and (storage.foldername(name))[1] = (select auth.uid())::text)
  with check (bucket_id = 'meals' and (storage.foldername(name))[1] = (select auth.uid())::text);

drop policy if exists "meals_delete_own" on storage.objects;
create policy "meals_delete_own" on storage.objects
  for delete to authenticated
  using (bucket_id = 'meals' and (storage.foldername(name))[1] = (select auth.uid())::text);

-- Barcodes of packaged products in the meal (looked up on Open Food Facts).
alter table public.entries add column if not exists barcodes text[] not null default '{}';
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'entries_barcodes_max') then
    alter table public.entries
      add constraint entries_barcodes_max check (cardinality(barcodes) <= 5);
  end if;
end $$;

-- Set by api/analyze.js while an estimate runs, so a double tap or a second
-- device can't run (and pay for) it twice. A claim older than 2 minutes is
-- treated as abandoned.
alter table public.entries add column if not exists analysis_claimed_at timestamptz;

-- The user's most used tags, counted in the database instead of shipping
-- every entry's tags to the browser.
create or replace function public.top_tags(n int default 14)
returns table (tag text, uses bigint)
language sql stable security invoker
set search_path = ''
as $$
  select t.tag, count(*) as uses
  from public.entries e, unnest(e.tags) as t(tag)
  where e.user_id = (select auth.uid())
  group by t.tag
  order by uses desc, t.tag
  limit least(greatest(coalesce(n, 14), 1), 50);
$$;

revoke execute on function public.top_tags(int) from public, anon;
grant execute on function public.top_tags(int) to authenticated;

-- ============ foods (nutrition reference) ============
-- Per-100 g values from USDA FoodData Central (fndds, sr_legacy), the
-- Indian Nutrient Databank (indb), IFCT 2017 (ifct) and Open Food Facts
-- (off). Loaded by scripts/import-foods.mjs; the API also caches barcode
-- lookups here. Read-only for users; only the service role writes.

create extension if not exists pg_trgm with schema extensions;

create table if not exists public.foods (
  id          text primary key,                -- '<source>:<source_id>'
  source      text not null check (source in ('fndds', 'sr_legacy', 'indb', 'ifct', 'off')),
  source_id   text not null,
  name        text not null,
  brand       text,
  calories    numeric not null,
  protein_g   numeric not null default 0,
  carbs_g     numeric not null default 0,
  fat_g       numeric not null default 0,
  serving_g   numeric,
  search_text text generated always as (lower(name || coalesce(' ' || brand, ''))) stored,
  updated_at  timestamptz not null default now()
);

create index if not exists foods_search_trgm_idx
  on public.foods using gin (search_text extensions.gin_trgm_ops);

alter table public.foods enable row level security;

drop policy if exists "foods_select_all" on public.foods;
create policy "foods_select_all" on public.foods
  for select to authenticated using (true);

-- Best matches for q, optionally limited to some sources. score is trigram
-- word similarity (how well q matches part of the name; the API's match
-- threshold applies to it); name_score is whole-name similarity, which the
-- API also requires for recipes so "egg" doesn't match "egg curry". Ranking adds whole-name similarity so that
-- "Rice, white, cooked" prefers "..., cooked" over "..., raw" when both
-- contain "rice, white"; remaining ties go to the shorter, more generic name.
-- plpgsql so it can lower the %> threshold for its own transaction: the
-- Supabase postgres role may not attach that setting to a function.
drop function if exists public.search_foods(text, int, text[]);
create function public.search_foods(q text, n int default 8, sources text[] default null)
returns table (
  id text, source text, name text, brand text,
  calories numeric, protein_g numeric, carbs_g numeric, fat_g numeric,
  serving_g numeric, score real, name_score real
)
language plpgsql stable security invoker
set search_path = ''
as $$
declare
  lq text := lower(btrim(coalesce(q, '')));
begin
  if lq = '' then return; end if;
  -- Threshold for the indexable %> filter, for this transaction only.
  perform pg_catalog.set_config('pg_trgm.word_similarity_threshold', '0.3', true);
  return query
    select f.id, f.source, f.name, f.brand,
           f.calories, f.protein_g, f.carbs_g, f.fat_g, f.serving_g,
           extensions.word_similarity(lq, f.search_text) as score,
           extensions.similarity(lq, f.search_text) as name_score
    from public.foods f
    where f.search_text operator(extensions.%>) lq
      and (sources is null or f.source = any (sources))
    order by extensions.word_similarity(lq, f.search_text)
             + extensions.similarity(lq, f.search_text) desc,
             length(f.name) asc
    limit least(greatest(coalesce(n, 8), 1), 20);
end;
$$;

revoke execute on function public.search_foods(text, int, text[]) from public, anon;
grant execute on function public.search_foods(text, int, text[]) to authenticated, service_role;

-- ============ day reviews (nightly AI review) ============
-- One row per user per local calendar day. Written only by the server
-- (api/review.js on request, api/nightly-review.js at 11 PM local time);
-- users can read their own.

create table if not exists public.day_reviews (
  user_id      uuid not null references auth.users(id) on delete cascade,
  day          date not null,                  -- the user's local date
  score        smallint not null check (score between 1 and 10),
  headline     text not null default '',
  summary      text not null default '',
  went_well    jsonb not null default '[]'::jsonb,   -- string[]
  suggestions  jsonb not null default '[]'::jsonb,   -- string[], always
  improvements jsonb not null default '[]'::jsonb,   -- [{title, detail}], only when score < 8
  totals       jsonb not null default '{}'::jsonb,   -- {calories, protein_g, carbs_g, fat_g, meals, uncounted}
  goals        jsonb not null default '{}'::jsonb,   -- goals in force that day
  model        text,
  trigger      text not null default 'manual' check (trigger in ('manual', 'nightly', 'catchup')),
  created_at   timestamptz not null default now(),
  primary key (user_id, day)
);

alter table public.day_reviews enable row level security;

drop policy if exists "day_reviews_select_own" on public.day_reviews;
create policy "day_reviews_select_own" on public.day_reviews
  for select to authenticated using ((select auth.uid()) = user_id);

-- ============ activity days (synced training) ============
-- One row per user per local calendar day, written only by the server
-- (Hevy sync); users can read their own. No write policies by design.

create table if not exists public.activity_days (
  user_id     uuid not null references auth.users(id) on delete cascade,
  day         date not null,                       -- the user's local date
  workouts    jsonb not null default '[]'::jsonb,  -- [{id, title, start_time, minutes, burn_kcal, kind}]
  minutes     int not null default 0,
  burn_kcal   int not null default 0,
  source      text not null default 'hevy',
  synced_at   timestamptz not null default now(),
  primary key (user_id, day)
);

alter table public.activity_days enable row level security;

drop policy if exists "activity_days_select_own" on public.activity_days;
create policy "activity_days_select_own" on public.activity_days
  for select to authenticated using ((select auth.uid()) = user_id);

-- ============ meal plans ============
-- days: [{label, meals: [{slot, name, items: [{name, quantity, calories,
-- protein_g, carbs_g, fat_g}]}]}]. At most one active plan per user.

create table if not exists public.meal_plans (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  title       text not null default 'Meal plan',
  source      text not null check (source in ('manual', 'ai')),
  days        jsonb not null default '[]'::jsonb,
  targets     jsonb not null default '{}'::jsonb,   -- goals the plan was built for
  notes       text not null default '',
  active      boolean not null default false,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create index if not exists meal_plans_user_idx on public.meal_plans (user_id, created_at desc);
create unique index if not exists meal_plans_one_active
  on public.meal_plans (user_id) where active;

alter table public.meal_plans enable row level security;

drop policy if exists "meal_plans_select_own" on public.meal_plans;
create policy "meal_plans_select_own" on public.meal_plans
  for select to authenticated using ((select auth.uid()) = user_id);

drop policy if exists "meal_plans_insert_own" on public.meal_plans;
create policy "meal_plans_insert_own" on public.meal_plans
  for insert to authenticated with check ((select auth.uid()) = user_id);

drop policy if exists "meal_plans_update_own" on public.meal_plans;
create policy "meal_plans_update_own" on public.meal_plans
  for update to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

drop policy if exists "meal_plans_delete_own" on public.meal_plans;
create policy "meal_plans_delete_own" on public.meal_plans
  for delete to authenticated using ((select auth.uid()) = user_id);

-- Make one plan the active one (or none, with null). Deactivates first: a
-- unique index is checked row by row, so one UPDATE could trip it.
drop function if exists public.activate_meal_plan(uuid);
create function public.activate_meal_plan(plan_id uuid)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
begin
  update public.meal_plans set active = false, updated_at = now()
   where user_id = (select auth.uid()) and active and id is distinct from plan_id;
  if plan_id is not null then
    update public.meal_plans set active = true, updated_at = now()
     where user_id = (select auth.uid()) and id = plan_id;
  end if;
end;
$$;

revoke execute on function public.activate_meal_plan(uuid) from public, anon;
grant execute on function public.activate_meal_plan(uuid) to authenticated;

-- ============ AI credits ============
-- Every account except the admin (ADMIN_EMAIL on the server) gets 5 AI
-- credits; each AI call (photo estimate, day review, plan, suggestion) spends
-- one. Balances change only through the functions below, which only the
-- server (service role) may call. Users can read their own balance.

create table if not exists public.ai_credits (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  balance    int not null default 5 check (balance >= 0),
  updated_at timestamptz not null default now()
);

alter table public.ai_credits enable row level security;

drop policy if exists "ai_credits_select_own" on public.ai_credits;
create policy "ai_credits_select_own" on public.ai_credits
  for select to authenticated using ((select auth.uid()) = user_id);

-- Requests for more credits, approved or declined by the admin from an email
-- link. Server-only: no client policies, because the row holds the link's
-- token hash.
create table if not exists public.credit_requests (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users(id) on delete cascade,
  email       text not null,
  note        text not null default '',
  token_hash  text not null,
  status      text not null default 'pending' check (status in ('pending', 'approved', 'declined')),
  granted     int not null default 0,
  created_at  timestamptz not null default now(),
  decided_at  timestamptz
);

alter table public.credit_requests enable row level security;

create unique index if not exists credit_requests_one_pending
  on public.credit_requests (user_id) where status = 'pending';

-- Spend one credit. Returns the new balance, or -1 when there was none left.
-- A first call creates the row with the default 5.
create or replace function public.spend_ai_credit(p_user uuid)
returns int
language plpgsql
security definer
set search_path = ''
as $$
declare b int;
begin
  insert into public.ai_credits (user_id) values (p_user) on conflict (user_id) do nothing;
  update public.ai_credits set balance = balance - 1, updated_at = now()
   where user_id = p_user and balance > 0
   returning balance into b;
  return coalesce(b, -1);
end;
$$;

-- Add credits (a refund after a failed AI call, or an approved request).
-- Returns the new balance.
create or replace function public.add_ai_credits(p_user uuid, p_n int)
returns int
language plpgsql
security definer
set search_path = ''
as $$
declare b int;
begin
  insert into public.ai_credits as c (user_id, balance) values (p_user, 5 + greatest(p_n, 0))
  on conflict (user_id) do update set balance = c.balance + greatest(p_n, 0), updated_at = now()
  returning c.balance into b;
  return b;
end;
$$;

revoke execute on function public.spend_ai_credit(uuid) from public, anon, authenticated;
revoke execute on function public.add_ai_credits(uuid, int) from public, anon, authenticated;
grant execute on function public.spend_ai_credit(uuid) to service_role;
grant execute on function public.add_ai_credits(uuid, int) to service_role;

-- ============ hardening ============
-- Supabase's auto-RLS event-trigger handler; API roles never call it directly.
do $$ begin
  if to_regprocedure('public.rls_auto_enable()') is not null then
    revoke execute on function public.rls_auto_enable() from public, anon, authenticated;
  end if;
end $$;
