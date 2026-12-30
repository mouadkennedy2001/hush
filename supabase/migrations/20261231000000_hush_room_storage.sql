-- Hush room storage for multi-instance deployments (Vercel / Cloudflare)
--
-- hush_room_state         one row per room code holding room metadata JSON (data)
--                         (messages are stored separately so metadata saves do not
--                         contend with concurrent message inserts)
-- hush_room_messages      one row per message; concurrent inserts never contend
-- hush_room_files         metadata for objects in the private room files bucket
-- hush-room-files         private bucket for AES-256-GCM-encrypted room uploads
--
-- Also (re)defines the atomic server message RPCs used by cloud deployments.
--
-- All tables enable RLS with no policies; only service_role (the server secret
-- key) can access them.

begin;

create table if not exists public.hush_room_state (
  code text primary key,
  data jsonb not null default '{}'::jsonb,
  protected boolean not null default false,
  updated_at timestamptz not null default now()
);

create index if not exists hush_room_state_updated_at_idx
  on public.hush_room_state (updated_at);

create table if not exists public.hush_room_messages (
  seq bigint generated always as identity primary key,
  code text not null,
  id text not null,
  data jsonb not null,
  created_at bigint not null default 0,
  unique (code, id)
);

create index if not exists hush_room_messages_code_seq_idx
  on public.hush_room_messages (code, seq desc);

create table if not exists public.hush_room_files (
  object_path text primary key,
  code text not null,
  size_bytes bigint not null default 0,
  content_type text not null default 'application/octet-stream',
  orphaned_at timestamptz
);

create index if not exists hush_room_files_code_idx
  on public.hush_room_files (code);

alter table public.hush_room_state enable row level security;
alter table public.hush_room_messages enable row level security;
alter table public.hush_room_files enable row level security;

revoke all on public.hush_room_state from anon, authenticated;
revoke all on public.hush_room_messages from anon, authenticated;
revoke all on public.hush_room_files from anon, authenticated;
grant all on public.hush_room_state to service_role;
grant all on public.hush_room_messages to service_role;
grant all on public.hush_room_files to service_role;
grant usage, select on sequence public.hush_room_messages_seq_seq to service_role;

-- Private bucket. Uploads are encrypted by the Hush server before they reach
-- Storage, and only the server's secret key can read the bucket.
insert into storage.buckets (id, name, public, file_size_limit)
values ('hush-room-files', 'hush-room-files', false, 52430000)
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit;

-- Atomic server message helpers (row-per-channel JSON array model).
create or replace function public.hush_server_append_message(
  p_server_id text,
  p_channel_id text,
  p_message jsonb,
  p_max integer default 500
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_msgs jsonb;
  v_max integer := greatest(1, least(coalesce(p_max, 500), 5000));
  v_len integer;
begin
  insert into public.hush_server_messages (server_id, channel_id, messages, updated_at)
  values (p_server_id, p_channel_id, '[]'::jsonb, now())
  on conflict (server_id, channel_id) do nothing;

  select messages into v_msgs
  from public.hush_server_messages
  where server_id = p_server_id and channel_id = p_channel_id
  for update;

  v_msgs := coalesce(v_msgs, '[]'::jsonb) || jsonb_build_array(p_message);
  v_len := jsonb_array_length(v_msgs);
  if v_len > v_max then
    select coalesce(jsonb_agg(elem order by ord), '[]'::jsonb)
      into v_msgs
      from jsonb_array_elements(v_msgs) with ordinality as t(elem, ord)
     where ord > (v_len - v_max);
  end if;

  update public.hush_server_messages
     set messages = v_msgs, updated_at = now()
   where server_id = p_server_id and channel_id = p_channel_id;

  return v_msgs;
end;
$$;

create or replace function public.hush_server_replace_message(
  p_server_id text,
  p_channel_id text,
  p_message_id text,
  p_message jsonb default null
)
returns boolean
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_msgs jsonb;
begin
  select messages into v_msgs
  from public.hush_server_messages
  where server_id = p_server_id and channel_id = p_channel_id
  for update;
  if v_msgs is null then return false; end if;

  select coalesce(jsonb_agg(
    case when elem->>'id' = p_message_id then coalesce(p_message, elem) else elem end
    order by ord
  ), '[]'::jsonb)
    into v_msgs
    from jsonb_array_elements(v_msgs) with ordinality as t(elem, ord)
   where p_message is not null or elem->>'id' <> p_message_id;

  update public.hush_server_messages
     set messages = v_msgs, updated_at = now()
   where server_id = p_server_id and channel_id = p_channel_id;
  return true;
end;
$$;

revoke execute on function public.hush_server_append_message(text, text, jsonb, integer) from public, anon, authenticated;
revoke execute on function public.hush_server_replace_message(text, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.hush_server_append_message(text, text, jsonb, integer) to service_role;
grant execute on function public.hush_server_replace_message(text, text, text, jsonb) to service_role;

commit;
