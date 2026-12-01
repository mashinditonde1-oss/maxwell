create table public.maxwell_messages (
  id uuid primary key default gen_random_uuid(),
  application_id uuid not null references public.applications(id) on delete cascade,
  sender_id uuid not null references auth.users(id) on delete cascade,
  body text not null check (char_length(btrim(body)) between 1 and 2000),
  created_at timestamptz not null default now()
);

create index maxwell_messages_thread_idx
  on public.maxwell_messages (application_id, created_at);

alter table public.maxwell_messages enable row level security;
revoke all on public.maxwell_messages from public, anon, authenticated;
grant select, insert on public.maxwell_messages to authenticated;

create policy maxwell_messages_participant_read on public.maxwell_messages
  for select to authenticated
  using (
    exists (
      select 1 from public.applications app
      where app.id = application_id
        and (
          app.applicant_id = (select auth.uid())
          or exists (
            select 1 from public.maxwell_admins admin
            where admin.user_id = (select auth.uid())
          )
        )
    )
  );

create policy maxwell_messages_participant_insert on public.maxwell_messages
  for insert to authenticated
  with check (
    sender_id = (select auth.uid())
    and exists (
      select 1 from public.applications app
      where app.id = application_id
        and (
          app.applicant_id = (select auth.uid())
          or exists (
            select 1 from public.maxwell_admins admin
            where admin.user_id = (select auth.uid())
          )
        )
    )
  );

alter publication supabase_realtime add table public.maxwell_messages;
