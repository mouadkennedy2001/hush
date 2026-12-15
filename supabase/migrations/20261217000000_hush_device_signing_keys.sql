-- Hush signed device proofs (v15.26)
--
-- Builds on 20261215000000_hush_accounts_persistence.sql (already applied).
-- Apply this migration once in the Supabase SQL Editor (or with the
-- Supabase CLI) before starting Hush 15.26 with SUPABASE_URL and
-- SUPABASE_SECRET_KEY.
--
-- hush_account_devices.signing_public_key   the device's enrolled ECDSA
--   P-256 signing public key (base64url of the 65-byte uncompressed
--   point). Devices that enroll one prove possession of the matching
--   non-exportable private key with a short-lived signed proof instead
--   of merely presenting their deviceId on sensitive deviceId-keyed
--   routes (Store writes, profile picture). Rows that predate this
--   column keep the empty default and stay on the legacy path until
--   their client enrolls a key at the next sign-in / device-key
--   registration, so the upgrade is incremental, never a lockout.
--
-- Lookups are by the existing device_id primary key, so no new index is
-- needed. The Hush server uses the secret key only, which bypasses RLS;
-- no browser ever talks to these tables directly, so RLS remains enabled
-- with no policies.

begin;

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

alter table public.hush_account_devices
  add column if not exists signing_public_key text not null default '';

alter table public.hush_account_devices enable row level security;

commit;
