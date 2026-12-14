-- Hush accounts, devices and room-key epochs (v15.12)
--
-- Credentials live in Supabase Auth (auth.users) — never in these tables.
-- Hush sessions are opaque tokens whose SHA-256 hashes live in
-- hush_account_sessions (revocable per device, which is why Hush issues
-- its own session after Supabase verifies the password).
--
-- hush_account_profiles  one row per Supabase user (key epoch for rotation)
-- hush_account_sessions  hashed session tokens bound to a device
-- hush_account_devices   registered device public keys (guest or account)
-- hush_room_key_wrapped  opaque per-device wrapped room keys per epoch
--
-- The Hush server uses the secret key only; RLS enabled with no policies.

begin;

create table if not exists public.hush_account_profiles (
  user_id uuid primary key,
  email text not null default '',
  key_epoch integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.hush_account_sessions (
  token_hash text primary key,
  user_id uuid not null,
  device_id text not null default '',
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz
);

create table if not exists public.hush_account_devices (
  device_id text primary key,
  user_id uuid,
  fingerprint text not null default '',
  public_key text not null default '',
  label text not null default '',
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  revoked_at timestamptz
);

create table if not exists public.hush_room_key_wrapped (
  scope_id text not null,
  epoch integer not null default 1,
  for_fingerprint text not null,
  wrapped_key text not null,
  created_at timestamptz not null default now(),
  primary key (scope_id, epoch, for_fingerprint)
);

create index if not exists hush_account_sessions_user_idx
  on public.hush_account_sessions (user_id);
create index if not exists hush_account_devices_user_idx
  on public.hush_account_devices (user_id);
create index if not exists hush_account_devices_fingerprint_idx
  on public.hush_account_devices (fingerprint);

alter table public.hush_account_profiles enable row level security;
alter table public.hush_account_sessions enable row level security;
alter table public.hush_account_devices enable row level security;
alter table public.hush_room_key_wrapped enable row level security;

commit;
