-- Semester Console — database schema.
-- Run once in Supabase → SQL Editor. Safe to keep in the repo: it contains
-- no keys, only the table shape and the access rules.
--
-- One row per signed-in user, holding the whole console as one JSON document
-- (the same shape the app has always saved), so backup/restore and the
-- existing migrate() logic keep working unchanged.

create table if not exists public.console_state (
  user_id    uuid primary key references auth.users (id) on delete cascade,
  state      jsonb not null,
  updated_at timestamptz not null default now()
);

-- Row Level Security is what actually keeps the data private: the publishable
-- key in the app is public, so without these rules anyone could read the table.
alter table public.console_state enable row level security;

create policy "read own console" on public.console_state
  for select to authenticated
  using ((select auth.uid()) = user_id);

create policy "create own console" on public.console_state
  for insert to authenticated
  with check ((select auth.uid()) = user_id);

create policy "update own console" on public.console_state
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

-- Signed-in users only; the anonymous role gets nothing. (Supabase grants new
-- tables to both roles by default, so take that back first.)
revoke all on public.console_state from public, anon, authenticated;
grant select, insert, update on public.console_state to authenticated;
