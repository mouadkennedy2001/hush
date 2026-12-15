-- Hush Store badges (v15.21)
--
-- Builds on 20261213000000_hush_store.sql and
-- 20261213000100_hush_store_coins_designer.sql (already applied). Apply this
-- migration once in the Supabase SQL Editor (or with the Supabase CLI)
-- before starting Hush 15.21 with SUPABASE_URL and SUPABASE_SECRET_KEY.
--
-- hush_store_sold_badges   permanent record of badges sold back to the
--                            store. Primary key (device_id, item_id) makes
--                            the "sell once, never buy again" rule a
--                            database guarantee, not just app logic.
--
-- Badge rarity/pricing live in hush_store_items.payload (rarity tier) and
-- price_coins, so no catalog schema change is needed. The Hush server
-- uses the secret key only, which bypasses RLS; no browser ever talks to
-- these tables directly, so RLS is enabled with no policies.

begin;

create table if not exists public.hush_store_sold_badges (
  device_id text not null,
  item_id text not null,
  price_paid integer not null default 0 check (price_paid >= 0),
  sell_price integer not null default 0 check (sell_price >= 0),
  created_at timestamptz not null default now(),
  primary key (device_id, item_id)
);

alter table public.hush_store_sold_badges enable row level security;

commit;
