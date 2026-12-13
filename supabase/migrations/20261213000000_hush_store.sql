-- Hush Store storage (v15.8)
--
-- Apply this migration once in the Supabase SQL Editor (or with the Supabase
-- CLI) before starting Hush with SUPABASE_URL and SUPABASE_SECRET_KEY. The
-- Hush server uses the secret key only, which bypasses RLS; no browser ever
-- talks to these tables directly, so RLS is enabled with no policies.
--
-- hush_store_items     free catalog (seeded from src/store-catalog.js)
-- hush_store_claims    one row per free item claimed by a device
-- hush_store_profiles  public display name + equipped item ids per device

begin;

create table if not exists public.hush_store_items (
  id text primary key,
  type text not null check (type in (
    'avatar-frame',
    'banner',
    'name-color',
    'theme',
    'emoji-pack',
    'sound-pack'
  )),
  name_en text not null default '',
  name_ar text not null default '',
  description_en text not null default '',
  description_ar text not null default '',
  price text not null default 'free' check (price = 'free'),
  payload jsonb not null default '{}'::jsonb,
  sort_order integer not null default 0,
  active boolean not null default true,
  updated_at timestamptz not null default now()
);

create table if not exists public.hush_store_claims (
  device_id text not null,
  item_id text not null references public.hush_store_items(id) on delete cascade,
  claimed_at timestamptz not null default now(),
  primary key (device_id, item_id)
);

create table if not exists public.hush_store_profiles (
  device_id text primary key,
  display_name text not null default '',
  equipped jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

create index if not exists hush_store_items_type_sort_idx
  on public.hush_store_items (type, sort_order, id);
create index if not exists hush_store_claims_item_id_idx
  on public.hush_store_claims (item_id);

alter table public.hush_store_items enable row level security;
alter table public.hush_store_claims enable row level security;
alter table public.hush_store_profiles enable row level security;

commit;
