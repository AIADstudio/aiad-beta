-- Applied live Dec 22 2026 (migration agent_model_auto_update).
-- Which Claude model AIAD's agents run on, and the record of every automatic move.
-- Read by supabase/functions/_shared/agent-model.ts, written by the agent-model-check
-- function. H, Dec 22 2026: agents run on Opus and move to a newer Opus by themselves.
-- To hold a model: update public.agent_model set model = '...', auto_update = false;
create table public.agent_model (
  id              boolean primary key default true check (id),
  model           text not null check (model ~ '^claude-[a-z0-9-]+$'),
  previous_model  text,
  auto_update     boolean not null default true,
  changed_at      timestamptz not null default now(),
  last_checked_at timestamptz,
  last_result     text
);
create table public.agent_model_log (
  id         bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  result     text not null check (result in ('switched','failed','error')),
  from_model text,
  candidate  text,
  self_test  boolean not null default false,
  detail     jsonb not null default '{}'::jsonb
);
create index agent_model_log_candidate_idx on public.agent_model_log (candidate, created_at desc);

-- Service role only: RLS on, no policies, and no grants to app users.
alter table public.agent_model enable row level security;
alter table public.agent_model_log enable row level security;
revoke all on public.agent_model, public.agent_model_log from anon, authenticated;

-- Starts on the model in use that day; the first real check made the move to 5.6.
insert into public.agent_model (model) values ('claude-opus-5-5');

-- The key the scheduler presents to the function. Made here, never shown.
do $$
begin
  if not exists (select 1 from vault.secrets where name = 'agent_model_check_secret') then
    perform vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'agent_model_check_secret',
      'Shared secret the scheduler presents to the agent-model-check edge function');
  end if;
end $$;

create or replace function public.agent_model_check_authorized(p_secret text)
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((select extensions.digest(p_secret, 'sha256') = extensions.digest(s.decrypted_secret, 'sha256')
    from vault.decrypted_secrets s where s.name = 'agent_model_check_secret'), false)
$$;
revoke all on function public.agent_model_check_authorized(text) from public, anon, authenticated;
grant execute on function public.agent_model_check_authorized(text) to service_role;

create or replace function public.run_agent_model_check(p_body jsonb default '{}'::jsonb)
returns bigint language plpgsql security definer set search_path = '' as $$
declare v_secret text;
begin
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'agent_model_check_secret';
  if v_secret is null then raise exception 'agent_model_check_secret missing'; end if;
  return net.http_post(
    url := 'https://uapiytquwuhtewqieegx.supabase.co/functions/v1/agent-model-check',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-check-secret', v_secret),
    body := p_body,
    timeout_milliseconds := 20000);
end $$;
revoke all on function public.run_agent_model_check(jsonb) from public, anon, authenticated;

-- Four times a day. Scheduled separately from the migration.
select cron.schedule('agent-model-check', '17 */6 * * *', 'select public.run_agent_model_check();');
