-- Per-song numbers and top countries: typed by the artist on Analytics, shown on the
-- public artist page. Stored in artist_stats.self_reported -> 'music_numbers'.

create or replace function public.record_music_numbers(p_numbers jsonb)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare
  v_uid   uuid := auth.uid();
  v_clean jsonb;
  v_out   jsonb;
begin
  if v_uid is null then raise exception 'not authenticated'; end if;
  if p_numbers is null or jsonb_typeof(p_numbers) <> 'object' then raise exception 'numbers required'; end if;

  -- Keep only the known fields, whole numbers and short names. Twelve digits is the ceiling.
  with songs as (
    select jsonb_strip_nulls(jsonb_build_object(
             'title',           left(btrim(e ->> 'title'), 80),
             'spotify_streams', case when e ->> 'spotify_streams' ~ '^[0-9]{1,12}$' then (e ->> 'spotify_streams')::bigint end,
             'apple_plays',     case when e ->> 'apple_plays'     ~ '^[0-9]{1,12}$' then (e ->> 'apple_plays')::bigint end,
             'shazams',         case when e ->> 'shazams'         ~ '^[0-9]{1,12}$' then (e ->> 'shazams')::bigint end,
             'video_views',     case when e ->> 'video_views'     ~ '^[0-9]{1,12}$' then (e ->> 'video_views')::bigint end)) j, ord
      from jsonb_array_elements(case when jsonb_typeof(p_numbers -> 'songs') = 'array' then p_numbers -> 'songs' else '[]'::jsonb end) with ordinality t(e, ord)
     where ord <= 10 and jsonb_typeof(e) = 'object' and btrim(coalesce(e ->> 'title', '')) <> ''
  ), countries as (
    select jsonb_build_object('name', left(btrim(e ->> 'name'), 60), 'listeners', (e ->> 'listeners')::bigint) j, ord
      from jsonb_array_elements(case when jsonb_typeof(p_numbers -> 'countries') = 'array' then p_numbers -> 'countries' else '[]'::jsonb end) with ordinality t(e, ord)
     where ord <= 10 and jsonb_typeof(e) = 'object' and btrim(coalesce(e ->> 'name', '')) <> '' and e ->> 'listeners' ~ '^[0-9]{1,12}$'
  )
  select jsonb_strip_nulls(jsonb_build_object(
           'songs',          (select jsonb_agg(j order by ord) from songs),
           'countries',      (select jsonb_agg(j order by ord) from countries),
           'spotify_period', case when p_numbers ->> 'spotify_period' in ('7d','28d','12m','all') then p_numbers ->> 'spotify_period' end,
           'apple_period',   case when p_numbers ->> 'apple_period'   in ('7d','28d','12m','all') then p_numbers ->> 'apple_period' end,
           'updated_at',     now()))
    into v_clean;

  insert into public.artist_stats (user_id, self_reported, updated_at)
  values (v_uid, jsonb_build_object('music_numbers', v_clean), now())
  on conflict (user_id) do update set
    self_reported = coalesce(artist_stats.self_reported, '{}'::jsonb) || jsonb_build_object('music_numbers', v_clean),
    updated_at    = now()
  returning self_reported -> 'music_numbers' into v_out;
  return v_out;
end $$;
revoke all on function public.record_music_numbers(jsonb) from public, anon;
grant execute on function public.record_music_numbers(jsonb) to authenticated, service_role;

-- Counts that look mistyped are kept off the public page until the artist changes them.
-- Matched on the exact value, so a corrected number shows by itself.
create table if not exists public.public_stats_holds (
  user_id uuid not null references auth.users(id) on delete cascade,
  field   text not null,
  value   bigint not null,
  reason  text,
  created_at timestamptz not null default now(),
  primary key (user_id, field)
);
alter table public.public_stats_holds enable row level security;
revoke all on public.public_stats_holds from anon, authenticated;

-- Same as before plus stats.music, minus held values.
create or replace function public.public_artist_profile(p_username text)
returns jsonb language sql stable security definer set search_path to 'public' as $$
  select jsonb_build_object(
    'id', p.id,
    'display_name', coalesce(nullif(btrim(ap.artist_name), ''), p.username),
    'username', p.username,
    'avatar_url', coalesce(nullif(p.avatar_url, ''), ap.avatar_url),
    'role', p.role, 'industry', p.industry, 'tagline', ap.tagline, 'store_title', ap.store_title,
    'verified', p.verified, 'founding_number', p.founding_number,
    'follower_count', (select count(*) from fan_support fs where fs.artist_id = p.id),
    'created_at', p.created_at,
    'stats', coalesce((
      select b.j - coalesce((select array_agg(h.field) from public_stats_holds h
                              where h.user_id = p.id and b.j ->> h.field = h.value::text), '{}'::text[])
        from artist_stats s
       cross join lateral (select jsonb_strip_nulls(jsonb_build_object(
        'monthly_listeners',   public._as_bigint(s.self_reported ->> 'spotify_monthly_listeners'),
        'spotify_followers',   public._as_bigint(s.self_reported ->> 'spotify_followers'),
        'youtube_subscribers', coalesce(public._as_bigint(s.self_reported ->> 'youtube_subscribers'), public._as_bigint(s.youtube_stats ->> 'subscribers')),
        'instagram_followers', public._as_bigint(s.self_reported ->> 'instagram_followers'),
        'tiktok_followers',    public._as_bigint(s.self_reported ->> 'tiktok_followers'),
        'spotify_name',        nullif(btrim(coalesce(s.spotify_stats ->> 'name', '')), ''),
        'spotify_image',       nullif(btrim(coalesce(s.spotify_stats ->> 'image', '')), ''),
        'updated_at',          s.self_reported ->> 'updated_at',
        'music',               s.self_reported -> 'music_numbers'
      )) j) b
       where s.user_id = p.id
    ), '{}'::jsonb),
    'posts', coalesce((
      select jsonb_agg(jsonb_build_object('id', ap2.id, 'content', ap2.content, 'media', coalesce(ap2.media, '[]'::jsonb), 'media_type', ap2.media_type, 'media_url', ap2.media_url, 'created_at', ap2.created_at) order by ap2.created_at desc)
      from artist_posts ap2 where ap2.user_id = p.id and coalesce(ap2.visibility, 'all') = 'all' and coalesce(ap2.archived, false) = false
    ), '[]'::jsonb)
  )
  from profiles p left join artist_profiles ap on ap.user_id = p.id
  where lower(p.username) = lower(p_username) and p.role = 'artist' and coalesce(ap.is_public, true) limit 1;
$$;
