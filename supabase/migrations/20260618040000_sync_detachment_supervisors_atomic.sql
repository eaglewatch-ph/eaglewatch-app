-- Atomic replace of a detachment's supervisor assignments.
--
-- BUG FIXED: the previous save path (syncSupervisors) issued an unconditional
-- DELETE of all detachment_supervisors for the detachment, then a SEPARATE,
-- non-transactional batch INSERT whose error was never checked. If the INSERT
-- failed (e.g. a duplicate person hitting the (detachment_id, employee_id)
-- UNIQUE key, or the detachment_supervisors_sa_uniqueness trigger raising
-- "at most one Security Assistant"), the DELETE had already committed and the
-- error was swallowed by supabase-js → the entire supervisor roster was
-- silently wiped while the user was told "Saved."
--
-- This function performs the delete + re-insert inside ONE transaction (a
-- single function call), so any failure rolls the DELETE back and surfaces the
-- error instead of destroying data. It also de-dupes by employee_id (keeping
-- the first occurrence) so a repeated person can't fail the batch at all.
--
-- SECURITY INVOKER: runs as the calling user, preserving the same RLS posture
-- as the previous direct table writes. The AFTER trigger that mirrors
-- sa_store_assignments still fires per row exactly as before.

create or replace function public.sync_detachment_supervisors(
  p_detachment_id uuid,
  p_rows jsonb
)
returns void
language plpgsql
security invoker
set search_path = public
as $$
begin
  delete from public.detachment_supervisors where detachment_id = p_detachment_id;

  insert into public.detachment_supervisors
    (detachment_id, employee_id, position, shift, promotion_order_label)
  select distinct on (x.employee_id)
    p_detachment_id, x.employee_id, x.position, x.shift, x.promotion_order_label
  from (
    select (elem->>'employee_id')::uuid                as employee_id,
           nullif(elem->>'position', '')              as position,
           nullif(elem->>'shift', '')                 as shift,
           nullif(elem->>'promotion_order_label', '') as promotion_order_label,
           ord
    from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb))
         with ordinality as t(elem, ord)
  ) x
  where x.employee_id is not null
  order by x.employee_id, x.ord;
end;
$$;

grant execute on function public.sync_detachment_supervisors(uuid, jsonb) to authenticated;
grant execute on function public.sync_detachment_supervisors(uuid, jsonb) to service_role;
