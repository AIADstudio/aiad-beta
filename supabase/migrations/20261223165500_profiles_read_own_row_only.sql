-- Runs after the site reads other people through public_profiles.
drop policy if exists "Authenticated can read profiles" on public.profiles;
create policy "Users read own profile" on public.profiles for select to authenticated
  using (id = (select auth.uid()) or (select public.is_founder()));
