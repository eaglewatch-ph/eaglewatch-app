-- Guard Onboarding LMS — defense-in-depth follow-up.
-- The training-content storage policies (added in 20260606120000) gated only on the
-- admin role; the table-level RLS policies AND-in is_active_user() but the storage
-- policies did not. Recreate the three storage policies with the active-user gate so an
-- inactive-but-valid-JWT admin is denied at the DB, consistent with the rls_p4_storage
-- hardening and the table policies in this feature.

drop policy if exists training_content_select on storage.objects;
create policy training_content_select on storage.objects for select to authenticated
  using (bucket_id='training-content' and (select public.is_active_user())
         and exists (select 1 from public.profiles p
              where p.id=(select auth.uid()) and p.roles && array['admin']::text[]));

drop policy if exists training_content_insert on storage.objects;
create policy training_content_insert on storage.objects for insert to authenticated
  with check (bucket_id='training-content' and (select public.is_active_user())
         and exists (select 1 from public.profiles p
              where p.id=(select auth.uid()) and p.roles && array['admin']::text[]));

drop policy if exists training_content_delete on storage.objects;
create policy training_content_delete on storage.objects for delete to authenticated
  using (bucket_id='training-content' and (select public.is_active_user())
         and exists (select 1 from public.profiles p
              where p.id=(select auth.uid()) and p.roles && array['admin']::text[]));
