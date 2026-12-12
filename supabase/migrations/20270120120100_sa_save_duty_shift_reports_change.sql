-- sa_save_duty_shift now reports whether the stored window really changed (#3086).
-- Why: saveDutyShift used to read the stored window, then call the RPC, then send the shift-change notice. The read and
-- the update were separate requests, so two overlapping identical saves both read the old window and both notified.
-- The UPDATE now matches only a row whose window differs, so under READ COMMITTED the second concurrent identical save
-- waits on the row lock, re-checks the WHERE against the committed row, updates 0 rows and returns false; the caller
-- notifies only when the result is not false.
-- Body = 20261008150000 section 4b verbatim (active-user check, shift check, admin / SA scope incl. the head arm,
-- security definer, `set search_path to 'public'`) except the two UPDATEs and the return type. A non-matching row (the
-- window already equals the request) is not written, so no audit row and no updated_at bump. A changed window still hits
-- the 12 h CHECK constraints (20270118090000) and raises as before: an invalid window is always distinct from the stored one.
-- admin-tier-ok: sa_save_duty_shift — the body is carried forward unchanged: the 'admin' literal is the existing admin scope bypass; moving it to the admin tier would widen who skips the scope check, a separate owner decision, not part of this change.
-- The return type changes (void -> boolean), so the function is dropped and recreated; grants are restated below.
do $drop$
begin
  drop function if exists public.sa_save_duty_shift(uuid, text, time without time zone, time without time zone);
end
$drop$;

create function public.sa_save_duty_shift(p_detachment_id uuid, p_shift text, p_start time without time zone, p_end time without time zone)
returns boolean
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  is_admin boolean;
  in_scope boolean;
  changed_rows integer;
begin
  if auth.uid() is not null and not public.is_active_user() then
    raise exception 'account is not active' using errcode = '42501';
  end if;

  IF p_shift NOT IN ('ds', 'ns') THEN
    RAISE EXCEPTION 'shift must be ds or ns';
  END IF;

  SELECT 'admin' = ANY(COALESCE(roles, ARRAY[]::text[]))
    INTO is_admin
  FROM public.profiles WHERE id = auth.uid();

  IF NOT COALESCE(is_admin, false) THEN
    SELECT EXISTS (
      SELECT 1
      FROM public.detachment_supervisors ds
      JOIN public.employees e        ON e.id = ds.employee_id
      JOIN public.detachments asg_d  ON asg_d.id = ds.detachment_id
      JOIN public.detachments tgt_d  ON tgt_d.id = p_detachment_id
      WHERE ds.position = 'Security Assistant'
        AND ( e.user_id = auth.uid()
              OR auth.uid() = ANY(e.linked_user_ids) )
        AND asg_d.client_id = tgt_d.client_id
    ) OR EXISTS (
      SELECT 1 FROM public.detachments hd
      WHERE hd.id = p_detachment_id
        AND hd.client_id IN (SELECT public.sa_head_client_ids())
    ) INTO in_scope;
    IF NOT in_scope THEN
      RAISE EXCEPTION 'Forbidden: this detachment is not in your scope.';
    END IF;
  END IF;

  IF p_shift = 'ds' THEN
    UPDATE public.detachments
       SET duty_ds_start = p_start, duty_ds_end = p_end
     WHERE id = p_detachment_id
       AND (duty_ds_start, duty_ds_end) IS DISTINCT FROM (p_start, p_end);
  ELSE
    UPDATE public.detachments
       SET duty_ns_start = p_start, duty_ns_end = p_end
     WHERE id = p_detachment_id
       AND (duty_ns_start, duty_ns_end) IS DISTINCT FROM (p_start, p_end);
  END IF;
  GET DIAGNOSTICS changed_rows = ROW_COUNT;
  RETURN changed_rows > 0;
end;
$function$;
-- Grants restated exactly as before (20260601140000 + 20260907090000): authenticated + service_role, never PUBLIC/anon.
revoke execute on function public.sa_save_duty_shift(uuid, text, time without time zone, time without time zone) from public, anon;
grant  execute on function public.sa_save_duty_shift(uuid, text, time without time zone, time without time zone) to authenticated, service_role;
