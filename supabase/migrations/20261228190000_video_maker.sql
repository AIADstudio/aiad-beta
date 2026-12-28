-- Video maker (Creative Studio). Turns on the video_jobs plumbing that has sat unused.
-- NOT applied to the live project until the founder says yes.
--
-- Prices: 1 credit covers about $0.0133 of provider cost, the same as an image (3 credits,
-- $0.04) and a track (12 credits, $0.15).
--   standard = Muse Video 2,  $0.08  a second at fal's normal price ->  6 credits a second
--   premium  = Kling 4.5,     $0.246 a second                      -> 18 credits a second
-- So 150 credits a month can cost AIAD about $2 per artist at the very most.

-- 1. Settings: one row. enabled is the off switch; the limits protect the fal bill.
create table if not exists public.video_maker_settings (
  id                      boolean primary key default true check (id),
  enabled                 boolean not null default true,
  daily_spend_limit_usd   numeric not null default 25,   -- everyone together, rolling 24 hours
  max_running_per_user    integer not null default 2,
  max_starts_per_user_day integer not null default 20,   -- counts failed ones too
  updated_at              timestamptz not null default now()
);
insert into public.video_maker_settings (id) values (true) on conflict (id) do nothing;
alter table public.video_maker_settings enable row level security;   -- no policies: server only
revoke all on public.video_maker_settings from public, anon, authenticated;
grant select, update on public.video_maker_settings to service_role;

-- 2. What a job needs to remember.
alter table public.video_jobs
  add column if not exists shape            text,
  add column if not exists image_path       text,
  add column if not exists fal_status_url   text,
  add column if not exists fal_response_url text,
  add column if not exists est_cost_usd     numeric(8,3);

-- An artist reads their own jobs, without the provider details, and writes nothing.
revoke all on public.video_jobs from public, anon, authenticated;
grant select (id, user_id, tier, requested_seconds, estimated_credits, settled_credits,
              status, prompt, shape, output_url, error_reason, created_at, settled_at)
  on public.video_jobs to authenticated;

-- 3. Prices and lengths. An unlisted kind has no price, so it can't be started.
create or replace function public.video_credit_rate(p_tier text)
 returns integer language sql immutable set search_path to 'public'
as $$ select case p_tier when 'standard' then 6 when 'premium' then 18 else null end; $$;

create or replace function public.video_tier_durations(p_tier text)
 returns integer[] language sql immutable set search_path to 'public'
as $$ select case p_tier when 'standard' then array[5, 10, 15] when 'premium' then array[5] else null end; $$;

create or replace function public.video_cost_usd(p_tier text, p_seconds numeric)
 returns numeric language sql immutable set search_path to 'public'
as $$ select case p_tier when 'standard' then 0.08 when 'premium' then 0.246 else null end * p_seconds; $$;
revoke all on function public.video_cost_usd(text, numeric) from public, anon, authenticated;
grant execute on function public.video_cost_usd(text, numeric) to service_role;

-- 4. reserve_video_credits was callable from the browser, and its "is this you?" check
-- compares current_user, which inside a SECURITY DEFINER function is always the owner, so it
-- never refused anyone. Only the server reserves now.
revoke all on function public.reserve_video_credits(uuid, text, numeric, text, text) from public, anon, authenticated;
grant execute on function public.reserve_video_credits(uuid, text, numeric, text, text) to service_role;

-- 5. Start: every limit and the charge, in one transaction.
create or replace function public.start_video_job(
  p_user uuid, p_tier text, p_seconds integer, p_shape text, p_prompt text,
  p_model text, p_image_path text, p_expected_credits integer)
 returns jsonb language plpgsql security definer set search_path to 'public'
as $$
declare
  cfg public.video_maker_settings%rowtype;
  v_cost integer; v_usd numeric; v_n integer; v_spent numeric; r record;
begin
  -- One start at a time, so two quick presses can't both slip under a limit.
  perform pg_advisory_xact_lock(hashtext('aiad_video_maker'));

  select * into cfg from public.video_maker_settings where id;
  if not found or not cfg.enabled then return jsonb_build_object('ok', false, 'code', 'off'); end if;

  if not coalesce((public.aiad_access_state(p_user) ->> 'entitled')::boolean, false) then
    return jsonb_build_object('ok', false, 'code', 'card_required');
  end if;

  v_cost := public.video_credit_cost(p_tier, p_seconds);
  if v_cost is null or v_cost <= 0
     or not coalesce(p_seconds = any(public.video_tier_durations(p_tier)), false)
     or p_shape is null or p_shape not in ('9:16', '1:1', '16:9') then
    return jsonb_build_object('ok', false, 'code', 'bad_option');
  end if;
  -- Never charge a number the artist didn't see.
  if p_expected_credits is distinct from v_cost then
    return jsonb_build_object('ok', false, 'code', 'price_changed', 'credits', v_cost);
  end if;

  select count(*) into v_n from public.video_jobs
   where user_id = p_user and status in ('reserved', 'submitted') and created_at > now() - interval '1 day';
  if v_n >= cfg.max_running_per_user then return jsonb_build_object('ok', false, 'code', 'busy'); end if;

  select count(*) into v_n from public.video_jobs
   where user_id = p_user and created_at > now() - interval '1 day';
  if v_n >= cfg.max_starts_per_user_day then return jsonb_build_object('ok', false, 'code', 'user_day_limit'); end if;

  v_usd := public.video_cost_usd(p_tier, p_seconds);
  -- Anything that reached the provider counts, even if the artist got their credits back.
  select coalesce(sum(est_cost_usd), 0) into v_spent from public.video_jobs
   where created_at > now() - interval '1 day' and (status <> 'refunded' or fal_request_id is not null);
  if v_spent + v_usd > cfg.daily_spend_limit_usd then return jsonb_build_object('ok', false, 'code', 'day_limit'); end if;

  select * into r from public.reserve_video_credits(p_user, p_tier, p_seconds, p_prompt, p_model);
  if not r.ok then
    return jsonb_build_object('ok', false, 'code', 'insufficient_credits', 'credits', v_cost, 'remaining', r.balance_after);
  end if;

  update public.video_jobs set shape = p_shape, image_path = p_image_path, est_cost_usd = v_usd where id = r.job_id;
  return jsonb_build_object('ok', true, 'job_id', r.job_id, 'credits', v_cost, 'remaining', r.balance_after);
end;
$$;
revoke all on function public.start_video_job(uuid, text, integer, text, text, text, text, integer) from public, anon, authenticated;
grant execute on function public.start_video_job(uuid, text, integer, text, text, text, text, integer) to service_role;

-- 6. Finish: keep the charge and save the clip with the artist's other work, once.
create or replace function public.finish_video_job(p_job_id uuid, p_url text)
 returns jsonb language plpgsql security definer set search_path to 'public'
as $$
declare j public.video_jobs%rowtype;
begin
  select * into j from public.video_jobs where id = p_job_id for update;
  if not found then raise exception 'no such job: %', p_job_id using errcode = '22023'; end if;
  if j.status = 'succeeded' then return jsonb_build_object('ok', true, 'url', j.output_url); end if;
  if j.status not in ('reserved', 'submitted') then return jsonb_build_object('ok', false, 'status', j.status); end if;

  -- Requested length, not measured length: the artist pays the number on the button.
  perform public.settle_video_credits(p_job_id, j.requested_seconds, p_url, null);
  insert into public.creations (user_id, kind, title, url, meta)
  values (j.user_id, 'video', left(coalesce(nullif(btrim(j.prompt), ''), 'Clip'), 120), p_url,
          jsonb_build_object('video_job_id', j.id, 'shape', j.shape, 'seconds', j.requested_seconds, 'tier', j.tier));
  return jsonb_build_object('ok', true, 'url', p_url);
end;
$$;
revoke all on function public.finish_video_job(uuid, text) from public, anon, authenticated;
grant execute on function public.finish_video_job(uuid, text) to service_role;
