grant delete on public.maxwell_messages to authenticated;

create policy maxwell_messages_admin_delete on public.maxwell_messages
  for delete to authenticated
  using (
    exists (
      select 1 from public.applications app
      where app.id = application_id
        and exists (
          select 1 from public.maxwell_admins admin
          where admin.user_id = (select auth.uid())
        )
    )
  );
