-- Hush server storage (optional cloud mode)
--
-- Apply this migration once in the Supabase SQL Editor (or with the Supabase
-- CLI) before starting Hush with SUPABASE_URL, SUPABASE_SECRET_KEY, and
-- HUSH_FILE_ENCRYPTION_KEY. The Hush server uses the secret key only, which
-- bypasses RLS; no browser ever talks to these tables directly, so RLS is
-- enabled with no policies on purpose.
--
-- hush_server_state     one row (id = 'all') holding server metadata JSON
-- hush_server_messages  one row per (server, channel) holding message JSON
-- hush_server_files     metadata for objects in the private files bucket
-- hush-server-files     private bucket for AES-256-GCM-encrypted uploads

begin;

create table if not exists public.hush_server_state (
  id text primary key,
  servers jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now()
);

create table if not exists public.hush_server_messages (
  server_id text not null,
  channel_id text not null,
  messages jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now(),
  primary key (server_id, channel_id)
);

create table if not exists public.hush_server_files (
  object_path text primary key,
  server_id text not null,
  size_bytes bigint not null default 0,
  content_type text not null default 'application/octet-stream',
  orphaned_at timestamptz
);

create index if not exists hush_server_files_server_id_idx
  on public.hush_server_files (server_id);

alter table public.hush_server_state enable row level security;
alter table public.hush_server_messages enable row level security;
alter table public.hush_server_files enable row level security;

-- Private bucket. Uploads are already encrypted by the Hush server before
-- they reach Storage, and only the server's secret key can read the bucket.
insert into storage.buckets (id, name, public, file_size_limit)
values ('hush-server-files', 'hush-server-files', false, 8388608)
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit;

commit;
