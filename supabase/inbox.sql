-- Semester Console — Stage 3: the inbox the Gmail scanner writes into.
-- Run once in Supabase → SQL Editor, after schema.sql. No keys in here.
--
-- How the scanner gets in without a powerful key:
--   · The app asks for a "connection key" (new_ingest_token). Only a hash of it
--     is stored; the key itself is shown once and pasted into Apps Script.
--   · The scanner calls submit_inbox(key, items) with the public publishable
--     key. That function can do exactly one thing: add suggestions to the
--     inbox of the user the key belongs to. It cannot read anything.
--   · Everything else (reading, approving, ignoring) needs a normal sign-in,
--     and Row Level Security limits it to your own rows.

create table if not exists public.inbox_items (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references auth.users (id) on delete cascade,
  msg_id     text not null,                      -- Gmail message id, so a mail is never suggested twice
  title      text not null,
  kind       text not null default 'deadline',   -- exam | deadline | quiz | event | notice
  due        timestamptz,
  all_day    boolean not null default true,
  course     text not null default '',
  note       text not null default '',
  source     text not null default '',           -- sender + subject, so you can tell where it came from
  status     text not null default 'new' check (status in ('new','approved','ignored')),
  created_at timestamptz not null default now(),
  unique (user_id, msg_id, title)
);
create index if not exists inbox_items_user_status on public.inbox_items (user_id, status);

alter table public.inbox_items enable row level security;

create policy "read own inbox" on public.inbox_items
  for select to authenticated
  using ((select auth.uid()) = user_id);

create policy "triage own inbox" on public.inbox_items
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

-- only the status can be changed; without the revoke, Supabase's default grants
-- would allow every column
revoke all on public.inbox_items from public, anon, authenticated;
grant select, update (status) on public.inbox_items to authenticated;

-- one connection key per user; only its hash is kept
create table if not exists public.ingest_tokens (
  user_id    uuid primary key references auth.users (id) on delete cascade,
  token_hash text not null unique,
  created_at timestamptz not null default now()
);
revoke all on public.ingest_tokens from public, anon, authenticated;
alter table public.ingest_tokens enable row level security;   -- no policies: only the functions below touch it

-- signed in: make (or replace) your connection key. Returns it once.
create or replace function public.new_ingest_token()
returns text
language plpgsql security definer set search_path = ''
as $$
declare
  uid uuid := auth.uid();
  tok text;
begin
  if uid is null then raise exception 'sign in first'; end if;
  tok := 'sc_' || encode(extensions.gen_random_bytes(24), 'hex');
  insert into public.ingest_tokens (user_id, token_hash)
    values (uid, encode(extensions.digest(tok, 'sha256'), 'hex'))
  on conflict (user_id) do update set token_hash = excluded.token_hash, created_at = now();
  return tok;
end $$;

-- the scanner: add up to 25 suggestions for the key's owner. Returns how many were new.
create or replace function public.submit_inbox(p_token text, p_items jsonb)
returns integer
language plpgsql security definer set search_path = ''
as $$
declare
  uid uuid;
  n integer;
begin
  select t.user_id into uid from public.ingest_tokens t
    where t.token_hash = encode(extensions.digest(coalesce(p_token, ''), 'sha256'), 'hex');
  if uid is null then raise exception 'unknown connection key'; end if;
  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) > 25 then
    raise exception 'items must be an array of at most 25';
  end if;

  insert into public.inbox_items (user_id, msg_id, title, kind, due, all_day, course, note, source)
  select uid,
         left(coalesce(i->>'msg_id', ''), 64),
         left(coalesce(nullif(trim(i->>'title'), ''), 'Untitled'), 160),
         case when i->>'kind' in ('exam','deadline','quiz','event','notice') then i->>'kind' else 'deadline' end,
         case when (i->>'due') ~ '^\d{4}-\d{2}-\d{2}' then (i->>'due')::timestamptz else null end,
         coalesce((i->>'all_day')::boolean, true),
         left(coalesce(i->>'course', ''), 16),
         left(coalesce(i->>'note', ''), 400),
         left(coalesce(i->>'source', ''), 200)
  from jsonb_array_elements(p_items) as i
  where coalesce(i->>'msg_id', '') <> ''
  on conflict (user_id, msg_id, title) do nothing;
  get diagnostics n = row_count;
  return n;
end $$;

revoke all on function public.new_ingest_token() from public, anon;
grant execute on function public.new_ingest_token() to authenticated;
revoke all on function public.submit_inbox(text, jsonb) from public;
grant execute on function public.submit_inbox(text, jsonb) to anon, authenticated;
