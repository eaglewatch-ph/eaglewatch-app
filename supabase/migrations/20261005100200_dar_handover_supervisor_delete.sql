-- 20261005100200_dar_handover_supervisor_delete.sql
-- PR 2d: saveHandoverNote deletes the row when a supervisor clears the note,
-- but supervisors had INSERT/UPDATE and no DELETE policy, so clearing silently
-- did nothing. Same scope as dar_handover_notes_update_supervisor_or_coverage.
drop policy if exists dar_handover_notes_delete_supervisor_or_coverage on public.dar_handover_notes;
create policy dar_handover_notes_delete_supervisor_or_coverage on public.dar_handover_notes
  for delete to authenticated
  using (
    (select public.is_active_user())
    and (
      exists (
        select 1 from public.detachment_supervisors ds
          join public.employees e on e.id = ds.employee_id
         where ds.detachment_id = dar_handover_notes.detachment_id
           and (e.user_id = (select auth.uid()) or (select auth.uid()) = any (e.linked_user_ids)))
      or exists (
        select 1 from public.dar_supervisor_coverage cov
          join public.employees e on e.id = cov.covering_employee_id
         where cov.detachment_id = dar_handover_notes.detachment_id
           and dar_handover_notes.work_date >= cov.covering_from
           and dar_handover_notes.work_date <= cov.covering_until
           and cov.revoked_at is null
           and (e.user_id = (select auth.uid()) or (select auth.uid()) = any (e.linked_user_ids)))
    )
  );
