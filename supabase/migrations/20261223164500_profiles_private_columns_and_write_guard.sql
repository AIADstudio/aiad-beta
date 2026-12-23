-- profiles: any signed-in user could read every row (email, zip, plan) and set any
-- column on their own row, including plan, all_access, verified and founding_*.

-- 1. What other people may see. auth.uid() is not null keeps signed-out reads empty,
--    exactly as the profiles policy did. Deliberately not security_invoker: it is the
--    one path to other people's rows once the policy below is own-row only.
create or replace view public.public_profiles as
select id, username, avatar_url, coalesce(verified, false) as verified,
       case when role in ('artist','collaborator','supervisor') then full_name end as full_name
  from public.profiles
 where auth.uid() is not null;
revoke all on public.public_profiles from public, anon, authenticated;
grant select on public.public_profiles to anon, authenticated, service_role;

-- 2. What a browser may write. current_user is authenticated/anon only for a direct
--    client write; SECURITY DEFINER functions and the service role pass through.
--    Values are put back rather than refused, so existing screens keep saving the rest.
--    Named a0_ to run before trg_founding_artist and trg_enforce_artist_minimum_plan.
create or replace function public.guard_profile_client_writes()
returns trigger language plpgsql security invoker set search_path to 'public' as $$
declare
  auth_email text := nullif(auth.jwt() ->> 'email', '');
begin
  if current_user not in ('authenticated', 'anon') then return new; end if;
  if tg_op = 'INSERT' then
    if new.email is not null then new.email := auth_email; end if;
    new.created_at := timezone('utc', now());
    new.verified := false;            new.verified_pending := false;
    new.founding_member := false;     new.founding_number := null;
    new.founding_role := null;        new.founding_free_until := null;
    new.plan := 'free';               new.plan_tier := null;
    new.billing_interval := null;     new.all_access := false;
    new.is_internal := false;
    new.terms_accepted_at := null;    new.terms_version := null;
    new.signup_country := null;       new.signup_city := null;
    new.signup_country_code := null;
    return new;
  end if;
  new.id := old.id;
  if new.email is distinct from old.email
     and lower(new.email) is distinct from lower(auth_email) then new.email := old.email; end if;
  new.created_at := old.created_at;
  new.verified := old.verified;                 new.verified_pending := old.verified_pending;
  new.founding_member := old.founding_member;   new.founding_number := old.founding_number;
  new.founding_role := old.founding_role;       new.founding_free_until := old.founding_free_until;
  -- Artist signup moves a free row to the starter plan itself. Nothing else may.
  if not (new.plan = 'artist_starter' and coalesce(old.plan, 'free') = 'free' and new.role = 'artist')
    then new.plan := old.plan; end if;
  new.plan_tier := old.plan_tier;               new.billing_interval := old.billing_interval;
  new.all_access := old.all_access;             new.is_internal := old.is_internal;
  new.terms_accepted_at := old.terms_accepted_at; new.terms_version := old.terms_version;
  new.signup_country := old.signup_country;     new.signup_city := old.signup_city;
  new.signup_country_code := old.signup_country_code;
  return new;
end $$;
drop trigger if exists a0_guard_profile_client_writes on public.profiles;
create trigger a0_guard_profile_client_writes before insert or update on public.profiles
  for each row execute function public.guard_profile_client_writes();
