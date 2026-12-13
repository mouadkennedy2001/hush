-- Hush Store coins + Designer (v15.9)
--
-- Builds on 20261213000000_hush_store.sql (already applied). Apply this
-- migration once in the Supabase SQL Editor (or with the Supabase CLI)
-- before starting Hush 15.9 with SUPABASE_URL and SUPABASE_SECRET_KEY.
--
-- hush_store_items          gains coin pricing, designer and sales counter
-- hush_store_wallets       one Hush Coins wallet per device (ad day/count
--                            + granted achievement keys)
-- hush_store_coin_events   append-only ledger (ad / achievement / purchase)
--
-- The Hush server uses the secret key only, which bypasses RLS; no browser
-- ever talks to these tables directly, so RLS is enabled with no policies.

begin;

alter table public.hush_store_items
  add column if not exists price_coins integer not null default 0,
  add column if not exists designer_device_id text,
  add column if not exists sales_count integer not null default 0;

alter table public.hush_store_items
  drop constraint if exists hush_store_items_price_check;

alter table public.hush_store_items
  add constraint hush_store_items_price_check
  check (price in ('free', 'coins'))
  not valid;

alter table public.hush_store_items
  validate constraint hush_store_items_price_check;

create table if not exists public.hush_store_wallets (
  device_id text primary key,
  balance integer not null default 0 check (balance >= 0),
  ad_day text not null default '',
  ad_count integer not null default 0 check (ad_count >= 0),
  achievements jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now()
);

create table if not exists public.hush_store_coin_events (
  id bigserial primary key,
  device_id text not null,
  delta integer not null,
  reason text not null default '',
  ref_id text not null default '',
  balance_after integer not null default 0,
  created_at timestamptz not null default now()
);

create index if not exists hush_store_coin_events_device_idx
  on public.hush_store_coin_events (device_id, created_at desc);
create index if not exists hush_store_items_designer_idx
  on public.hush_store_items (designer_device_id);

alter table public.hush_store_wallets enable row level security;
alter table public.hush_store_coin_events enable row level security;

commit;
