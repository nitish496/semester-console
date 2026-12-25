-- Semester Console — Stage 3, part 2: phone reminders (web push).
-- Run once in Supabase → SQL Editor, AFTER the `reminders` edge function is
-- deployed. No keys in here: the function makes its own push keys on first
-- use and keeps them in private.push_config, which the API cannot reach.

-- where each device can be reached (one row per browser/phone that said yes)
create table if not exists public.push_subscriptions (
  endpoint   text primary key,
  user_id    uuid not null references auth.users (id) on delete cascade,
  p256dh     text not null,
  auth       text not null,
  tz         text not null default 'Asia/Kolkata',
  created_at timestamptz not null default now()
);
alter table public.push_subscriptions enable row level security;
create policy "see own devices" on public.push_subscriptions
  for select to authenticated using ((select auth.uid()) = user_id);
create policy "add own devices" on public.push_subscriptions
  for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "update own devices" on public.push_subscriptions
  for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "remove own devices" on public.push_subscriptions
  for delete to authenticated using ((select auth.uid()) = user_id);
revoke all on public.push_subscriptions from public, anon, authenticated;
grant select, insert, update, delete on public.push_subscriptions to authenticated;

-- what has already been sent, so nothing is sent twice
create table if not exists public.push_log (
  user_id uuid not null references auth.users (id) on delete cascade,
  rkey    text not null,
  sent_at timestamptz not null default now(),
  primary key (user_id, rkey)
);
revoke all on public.push_log from public, anon, authenticated;
alter table public.push_log enable row level security;   -- no policies: only the function touches it

-- the function's own settings (push keys, the cron password). Not exposed to the API.
create schema if not exists private;
create table if not exists private.push_config (key text primary key, value text not null);
insert into private.push_config (key, value)
  values ('cron_secret', encode(extensions.gen_random_bytes(24), 'hex'))
  on conflict (key) do nothing;

-- only the edge function (service role) can read or write that config
create or replace function public.push_config_get()
returns jsonb language sql security definer set search_path = '' as $$
  select coalesce(jsonb_object_agg(key, value), '{}'::jsonb) from private.push_config
$$;
create or replace function public.push_config_set(p_key text, p_value text)
returns void language sql security definer set search_path = '' as $$
  insert into private.push_config (key, value) values (p_key, p_value)
  on conflict (key) do nothing
$$;
revoke all on function public.push_config_get() from public, anon, authenticated;
revoke all on function public.push_config_set(text, text) from public, anon, authenticated;
grant execute on function public.push_config_get() to service_role;
grant execute on function public.push_config_set(text, text) to service_role;

-- every 15 minutes, ask the function to send whatever is due
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

select cron.unschedule('console-reminders')
  where exists (select 1 from cron.job where jobname = 'console-reminders');
select cron.schedule('console-reminders', '*/15 * * * *', $$
  select net.http_post(
    url     := 'https://gcdpdndograpsyzdzanj.supabase.co/functions/v1/reminders',
    headers := jsonb_build_object('Content-Type', 'application/json',
                 'x-cron-secret', (select value from private.push_config where key = 'cron_secret')),
    body    := '{"action":"run"}'::jsonb
  )
$$);
