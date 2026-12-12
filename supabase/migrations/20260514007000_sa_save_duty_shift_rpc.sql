-- RPC: lets an SA save duty-shift times for a detachment in their scope.
-- SECURITY DEFINER bypasses the "detachments: admin write" RLS policy, but
-- only for the four duty-time columns. The function:
--   1) verifies the caller is an admin OR an SA mapped to the detachment via
--      detachment_supervisors (position='Security Assistant')
--   2) updates only duty_ds_start / duty_ds_end / duty_ns_start / duty_ns_end
-- auth.uid() still resolves to the caller inside the function, so the
-- detachment_shift_audit trigger captures the correct changed_by.

create or replace function public.sa_save_duty_shift(
  p_detachment_id uuid,
  p_shift text,
  p_start time,
  p_end time
) returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  is_admin boolean;
  in_scope boolean;
begin
  if p_shift not in ('ds', 'ns') then
    raise exception 'shift must be ds or ns';
  end if;

  select 'admin' = any(coalesce(roles, array[]::text[]))
    into is_admin
  from public.profiles where id = auth.uid();

  if not coalesce(is_admin, false) then
    select exists (
      select 1
      from public.detachment_supervisors ds
      join public.employees e on e.id = ds.employee_id
      where ds.detachment_id = p_detachment_id
        and ds.position = 'Security Assistant'
        and e.user_id = auth.uid()
    ) into in_scope;
    if not in_scope then
      raise exception 'Forbidden: this detachment is not in your scope.';
    end if;
  end if;

  if p_shift = 'ds' then
    update public.detachments
       set duty_ds_start = p_start, duty_ds_end = p_end
     where id = p_detachment_id;
  else
    update public.detachments
       set duty_ns_start = p_start, duty_ns_end = p_end
     where id = p_detachment_id;
  end if;
end;
$$;

revoke all on function public.sa_save_duty_shift(uuid, text, time, time) from public;
grant execute on function public.sa_save_duty_shift(uuid, text, time, time) to authenticated;

comment on function public.sa_save_duty_shift is 'SA-or-admin path to update duty-shift times. SECURITY DEFINER so SAs can write past the admin-only RLS policy on detachments; restricted to the four duty-time columns. auth.uid() still resolves to the caller, so detachment_shift_audit captures changed_by correctly.';
