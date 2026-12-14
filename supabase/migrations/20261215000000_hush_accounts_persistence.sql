-- Hush account persistence (v15.14)
--
-- Makes Hush accounts durable on Supabase Postgres so they survive
-- ephemeral hosts (Render restarts/redeploys wipe the local filesystem).
-- Credentials stay in Supabase Auth (auth.users) in Supabase mode; the
-- `password_hash` column below is used ONLY by the local scrypt fallback
-- when Supabase Auth is not configured.
--
-- This migration is self-contained (it creates the v15.12 tables if the
-- earlier migration was never applied) and idempotent.
--
-- hush_account_profiles  one row per account (key epoch, verify state)
-- hush_account_sessions  SHA-256 hashed session tokens, per device
-- hush_account_devices   device public keys (guest rows have user_id null)
-- hush_account_email_tokens  hashed verify/reset tokens, single-use
-- hush_room_key_wrapped  opaque per-device wrapped room keys per epoch
--
-- The Hush server uses the secret key only; RLS enabled, no policies.

begin;

create table if not exists public.hush_account_profiles (
  user_id uuid primary key,
  email text not null default '',
  key_epoch integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.hush_account_profiles
  add column if not exists password_hash text not null default '',
  add column if not exists external text not null default 'supabase',
  add column if not exists email_verified_at timestamptz;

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

create table if not exists public.hush_account_email_tokens (
  token_hash text primary key,
  user_id uuid,
  email text not null default '',
  purpose text not null check (purpose in ('verify', 'reset')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz
);

create index if not exists hush_account_sessions_user_idx
  on public.hush_account_sessions (user_id);
create index if not exists hush_account_devices_user_idx
  on public.hush_account_devices (user_id);
create index if not exists hush_account_devices_fingerprint_idx
  on public.hush_account_devices (fingerprint);
create index if not exists hush_account_email_tokens_user_idx
  on public.hush_account_email_tokens (user_id);
create index if not exists hush_account_email_tokens_expires_idx
  on public.hush_account_email_tokens (expires_at);
create index if not exists hush_account_profiles_email_idx
  on public.hush_account_profiles (lower(email));

alter table public.hush_account_profiles enable row level security;
alter table public.hush_account_sessions enable row level security;
alter table public.hush_account_devices enable row level security;
alter table public.hush_room_key_wrapped enable row level security;
alter table public.hush_account_email_tokens enable row level security;

commit;
