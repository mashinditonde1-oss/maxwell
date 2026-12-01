create extension if not exists pgcrypto with schema extensions;

create table public.maxwell_profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  alias text not null unique check (alias ~ '^[a-z0-9_-]{3,24}$'),
  created_at timestamptz not null default now(),
  constraint maxwell_profiles_id_alias_key unique (id, alias)
);

create table public.maxwell_admins (
  singleton boolean primary key default true check (singleton),
  user_id uuid not null unique references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

create table public.applications (
  id uuid primary key default gen_random_uuid(),
  applicant_id uuid not null references auth.users(id) on delete cascade,
  alias text not null,
  why text not null check (char_length(why) between 1 and 1200),
  joy text not null default '' check (char_length(joy) <= 120),
  date_idea text not null default '' check (char_length(date_idea) <= 120),
  green_flag text not null default '' check (char_length(green_flag) <= 400),
  photo_paths text[] not null default '{}' check (cardinality(photo_paths) <= 3),
  status text not null default 'Received' check (status in ('Received', 'Let’s talk', 'Not a match')),
  created_at timestamptz not null default now(),
  constraint applications_alias_matches_profile
    foreign key (applicant_id, alias) references public.maxwell_profiles(id, alias)
);

create index applications_created_at_idx on public.applications (created_at desc);
create index applications_applicant_id_idx on public.applications (applicant_id);

create table public.maxwell_bootstrap (
  singleton boolean primary key default true check (singleton),
  code_hash text not null,
  used_at timestamptz
);

insert into public.maxwell_bootstrap (singleton, code_hash)
values (true, '47f9129fbccf453476a64541841aeba24d23b45f22c72214e735674cda8f3664');

create table public.maxwell_signup_limits (
  ip_hash text primary key,
  window_started_at timestamptz not null,
  attempts integer not null default 1
);

alter table public.maxwell_profiles enable row level security;
alter table public.maxwell_admins enable row level security;
alter table public.applications enable row level security;
alter table public.maxwell_bootstrap enable row level security;
alter table public.maxwell_signup_limits enable row level security;

revoke all on public.maxwell_profiles, public.maxwell_admins, public.applications,
  public.maxwell_bootstrap, public.maxwell_signup_limits from public, anon, authenticated;
grant select on public.maxwell_profiles, public.maxwell_admins to authenticated;
grant select, insert on public.applications to authenticated;
grant update (status) on public.applications to authenticated;
grant all on public.maxwell_profiles, public.maxwell_admins, public.applications,
  public.maxwell_bootstrap, public.maxwell_signup_limits to service_role;

create policy maxwell_profiles_self_or_admin_read on public.maxwell_profiles
  for select to authenticated
  using (
    id = (select auth.uid())
    or exists (
      select 1 from public.maxwell_admins a
      where a.user_id = (select auth.uid())
    )
  );

create policy maxwell_admin_self_read on public.maxwell_admins
  for select to authenticated
  using (user_id = (select auth.uid()));

create policy applications_owner_or_admin_read on public.applications
  for select to authenticated
  using (
    applicant_id = (select auth.uid())
    or exists (
      select 1 from public.maxwell_admins a
      where a.user_id = (select auth.uid())
    )
  );

create policy applications_owner_insert on public.applications
  for insert to authenticated
  with check (
    applicant_id = (select auth.uid())
    and alias = (
      select p.alias from public.maxwell_profiles p
      where p.id = (select auth.uid())
    )
  );

create policy applications_admin_status_update on public.applications
  for update to authenticated
  using (
    exists (select 1 from public.maxwell_admins a where a.user_id = (select auth.uid()))
  )
  with check (
    exists (select 1 from public.maxwell_admins a where a.user_id = (select auth.uid()))
  );

create or replace function public.claim_maxwell_admin(p_code text, p_user_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_code is null or p_user_id is null then
    return false;
  end if;

  update public.maxwell_bootstrap b
  set used_at = clock_timestamp()
  where b.singleton is true
    and b.used_at is null
    and b.code_hash = encode(extensions.digest(p_code, 'sha256'), 'hex')
    and not exists (select 1 from public.maxwell_admins);

  if not found then
    return false;
  end if;

  insert into public.maxwell_admins (singleton, user_id)
  values (true, p_user_id);
  return true;
end;
$$;

revoke all on function public.claim_maxwell_admin(text, uuid) from public, anon, authenticated;
grant execute on function public.claim_maxwell_admin(text, uuid) to service_role;

create or replace function public.maxwell_allow_registration(p_ip_hash text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare current_attempts integer;
begin
  if p_ip_hash is null or length(p_ip_hash) <> 64 then
    return false;
  end if;

  insert into public.maxwell_signup_limits (ip_hash, window_started_at, attempts)
  values (p_ip_hash, clock_timestamp(), 1)
  on conflict (ip_hash) do update
    set attempts = case
      when public.maxwell_signup_limits.window_started_at < clock_timestamp() - interval '1 hour' then 1
      else public.maxwell_signup_limits.attempts + 1
    end,
    window_started_at = case
      when public.maxwell_signup_limits.window_started_at < clock_timestamp() - interval '1 hour' then clock_timestamp()
      else public.maxwell_signup_limits.window_started_at
    end
  returning attempts into current_attempts;

  return current_attempts <= 8;
end;
$$;

revoke all on function public.maxwell_allow_registration(text) from public, anon, authenticated;
grant execute on function public.maxwell_allow_registration(text) to service_role;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'maxwell-application-photos',
  'maxwell-application-photos',
  false,
  5242880,
  array['image/jpeg', 'image/png', 'image/webp']
);

create policy maxwell_photos_owner_or_admin_read on storage.objects
  for select to authenticated
  using (
    bucket_id = 'maxwell-application-photos'
    and (
      (storage.foldername(name))[1] = (select auth.uid())::text
      or exists (
        select 1 from public.maxwell_admins a
        where a.user_id = (select auth.uid())
      )
    )
  );

create policy maxwell_photos_owner_upload on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'maxwell-application-photos'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

create policy maxwell_photos_owner_delete on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'maxwell-application-photos'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );
