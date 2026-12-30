-- supabase/migrations/20270323100000_confirm_clean_dtr_entry.sql
--
-- EW #535. The supervisors' portal "Confirm N clean" wrote each entry with a compare-and-set on the DTR row alone, so three changes made after the app's checks
-- went unseen: a flag the recompute put on the cell (it does not move updated_at), a payroll period closed while the batch ran, and a sound-off restored or added
-- that opened a DAR disagreement on an absent / leave cell (the cell is not rewritten). This function confirms ONE entry in one transaction and reads all three
-- again under locks. It adds one function; nothing existing is replaced.
--
-- public.confirm_clean_dtr_entry(p_entry_id, p_actor, p_expected, p_session) RETURNS text
--   'confirmed'  confirmed_by = p_actor, confirmed_at = now(). The confirmation audit trigger records p_actor (it reads NEW.confirmed_by).
--   'closed'     the actor is outside the admin tier and the payroll period covering the date is closed; nothing written.
--   'changed'    anything else that stops it (gone, moved, flagged, an extension, hand-edited, already confirmed, the cell is held by another writer, the
--                sound-off differs from the one the app compared, the row is outside the actor's scope, a flag recompute of the site and date is still queued);
--                nothing written.
--   42501 dtr_own_record_refused: the actor is outside the admin tier and owns the record (the row trigger's own message).
--
-- WHICH RIGHTS ARE CHECKED WHERE. The function is SECURITY DEFINER and service_role only, so neither row security nor the session-role triggers on dtr_entries
-- judge its write.
--   Here, from p_actor: the admin tier (an active profile), the own-record refusal, the closed period, and the row scope of the policy "dtr: sa confirm update"
--     (actor_scope_detachment_ids, or a coverage window that holds the date). A cell with no site is never confirmed here.
--   In the app, before the call (lib/dtr-actions.ts confirmCleanDtrEntries): the session and role (requireSAScope), the narrower action scope
--     (getSaActionableDetachmentIds: assignments and head clients, never coverage), the rate limit, and the DAR / sound-off comparison itself
--     (lib/dmc/dar-source.ts). SQL does not repeat that rule: on a date the DAR owns (dar_owns_hours) it only requires the sound-off session the app compared
--     (p_session) to still be the one soundoff_sessions_for returns.
--
-- LOCK ORDER (resolve_dtr_conflict's): the employee row FOR SHARE, the guard-day lock (dar_claim_lock), the site row FOR SHARE and the pay-membership advisory
-- lock SHARED (dar__closed_sites, non-admins only), then the cell FOR UPDATE NOWAIT.
--   NOWAIT: the flag recompute row-locks EVERY cell of a site and date until its writer commits, so a multi-guard DAR save can hold this cell and then ask for
--   this guard-day lock. Waiting for the cell here would close that cycle. A cell somebody else holds is being written: it is 'changed', and the supervisor
--   presses again.
--   No `dtr_resolve:` advisory lock (resolve_dtr_conflict takes it because its DAR amendment recomputes flags on other cells): this UPDATE sets confirmed_by /
--   confirmed_at only, which are not in trg_dtr_recompute_flags' UPDATE OF list.
--   Left as it is for resolve_dtr_conflict too: a payroll period write or a site merge at the same moment as a multi-guard writer can still end in 40P01, which
--   aborts one whole transaction and changes no data (the app retries the call).
--
-- WHY AN EMPTY flag_type IS NOT ENOUGH. When the site's cells are contended the flag recompute is deferred: the writer commits with a dtr_flags_dirty ticket and
-- the other cells keep their old flag until the drain runs (a minute or more later). A ticket for the cell's site and date therefore means "not judged yet". The
-- drain deletes the ticket and writes the flags in one transaction that holds the site's cells, so once this cell is locked the function sees the ticket or the
-- final flag, never neither.
--
-- WHY THE SOUND-OFF RE-READ CANNOT BE OVERTAKEN. It is a later statement of a VOLATILE function under READ COMMITTED (a fresh snapshot), after both locks. An
-- edit, trash, restore or delete of a sound-off takes the guard-day lock (rederive_dtr_cell), and so does a new sound-off that writes a cell
-- (dtr_entries_hand_insert_lock_trg). A new sound-off at a DAR-owned site and date writes no cell, but it locks the existing cell FOR UPDATE
-- (dtr_log_soundoff_refusal) before it can commit, so it waits for this function.
--   KNOWN AND ACCEPTED: a backfilled sound-off that only moves ANOTHER End's work date onto or off this date writes a different date's cell and takes neither
--   lock. It never writes this cell, before or after, so the result is the same as filing it just after the confirm: the cell stays confirmed and the DMC shows
--   the disagreement (conflicts are derived for confirmed cells too).
--
-- Goes live before the app code that calls it (the earlier app code never calls it).
-- ROLLBACK (after the app that calls it is rolled back):
--   do $rb$ begin execute 'drop function if exists public.confirm_clean_dtr_entry(uuid, uuid, jsonb, jsonb)'; end $rb$;
--
-- replay-ok: reads only objects earlier migrations created.

-- 0. Prerequisites.
do $pre$
begin
  if to_regprocedure('public.dar_claim_lock(uuid, date)') is null or to_regprocedure('public.dar__closed_sites(uuid[], date, boolean)') is null
     or to_regprocedure('public.dar_owns_hours(uuid, date)') is null or to_regprocedure('public.soundoff_sessions_for(uuid[], date, date)') is null
     or to_regprocedure('public.has_admin_tier_role(text[])') is null or to_regprocedure('public.actor_scope_detachment_ids(uuid)') is null
     or to_regclass('public.dar_supervisor_coverage') is null or to_regclass('public.dtr_entries') is null
     or to_regclass('public.dtr_flags_dirty') is null then
    raise exception 'confirm_clean_dtr_entry: a function or table it needs is missing; nothing changed';
  end if;
end
$pre$;

CREATE OR REPLACE FUNCTION public.confirm_clean_dtr_entry(p_entry_id uuid, p_actor uuid, p_expected jsonb, p_session jsonb)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_guard uuid;
  v_date  date;
  v_det   uuid;
  v_owns  boolean;
  v_admin boolean;
  v_cell  public.dtr_entries%ROWTYPE;
  v_s     record;
  v_found boolean;
  v_sent  boolean := coalesce(jsonb_typeof(p_session), 'null') <> 'null';
BEGIN
  IF p_entry_id IS NULL OR p_actor IS NULL
     OR NOT coalesce(p_expected ?& ARRAY['detachment_id', 'store_id', 'status', 'time_in', 'time_out', 'hours_rendered', 'hours_worked', 'updated_at'], false) THEN
    RAISE EXCEPTION 'An entry, an actor and the values read are required.' USING ERRCODE = '22023';
  END IF;

  -- Which guard-day to lock. Read without a lock, and compared again once the cell is locked.
  SELECT d.guard_id, d.work_date, d.detachment_id INTO v_guard, v_date, v_det FROM public.dtr_entries d WHERE d.id = p_entry_id;
  IF v_det IS NULL THEN
    RETURN 'changed';
  END IF;

  SELECT (e.user_id = p_actor OR p_actor = ANY (coalesce(e.linked_user_ids, '{}'::uuid[]))) INTO v_owns
    FROM public.employees e WHERE e.id = v_guard FOR SHARE;

  PERFORM public.dar_claim_lock(v_guard, v_date);

  v_admin := coalesce((SELECT public.has_admin_tier_role(pr.roles) FROM public.profiles pr WHERE pr.id = p_actor AND pr.status = 'active'), false);
  IF NOT v_admin AND coalesce(v_owns, false) THEN
    RAISE EXCEPTION 'dtr_own_record_refused' USING ERRCODE = '42501';
  END IF;

  -- Locks what a period close / reopen / edit holds exclusive, then reads the period with a fresh snapshot.
  IF NOT v_admin THEN
    IF cardinality(public.dar__closed_sites(ARRAY[v_det], v_date, true)) > 0 THEN
      RETURN 'closed';
    END IF;
  END IF;

  BEGIN
    SELECT * INTO v_cell FROM public.dtr_entries d WHERE d.id = p_entry_id FOR UPDATE NOWAIT;
  EXCEPTION WHEN lock_not_available THEN
    RETURN 'changed';
  END;

  IF v_cell.id IS NULL
     OR v_cell.guard_id       IS DISTINCT FROM v_guard
     OR v_cell.work_date      IS DISTINCT FROM v_date
     OR v_cell.detachment_id  IS DISTINCT FROM v_det
     OR v_cell.detachment_id  IS DISTINCT FROM (p_expected->>'detachment_id')::uuid
     OR v_cell.store_id       IS DISTINCT FROM (p_expected->>'store_id')::uuid
     OR v_cell.status         IS DISTINCT FROM (p_expected->>'status')
     OR v_cell.time_in        IS DISTINCT FROM (p_expected->>'time_in')::timestamptz
     OR v_cell.time_out       IS DISTINCT FROM (p_expected->>'time_out')::timestamptz
     OR v_cell.hours_rendered IS DISTINCT FROM (p_expected->>'hours_rendered')::numeric
     OR v_cell.hours_worked   IS DISTINCT FROM (p_expected->>'hours_worked')::numeric
     OR v_cell.updated_at     IS DISTINCT FROM (p_expected->>'updated_at')::timestamptz
     OR v_cell.confirmed_at IS NOT NULL
     OR v_cell.flag_type IS NOT NULL
     OR v_cell.is_extension IS DISTINCT FROM false
     OR v_cell.manually_edited_at IS NOT NULL THEN
    RETURN 'changed';
  END IF;

  -- A deferred recompute: the empty flag above is not the final one yet. Its own statement, after the cell lock (a fresh snapshot).
  IF EXISTS (SELECT 1 FROM public.dtr_flags_dirty q WHERE q.detachment_id = v_det AND q.work_date = v_date) THEN
    RETURN 'changed';
  END IF;

  -- The row scope of "dtr: sa confirm update", for an explicit actor. Read after the last wait.
  IF NOT v_admin
     AND NOT coalesce(v_det = ANY (public.actor_scope_detachment_ids(p_actor)), false)
     AND NOT EXISTS (
       SELECT 1 FROM public.dar_supervisor_coverage c
         JOIN public.employees e ON e.id = c.covering_employee_id
         JOIN public.profiles pr ON pr.id = p_actor
        WHERE c.detachment_id = v_det
          AND c.revoked_at IS NULL
          AND v_date BETWEEN c.covering_from AND coalesce(c.covering_until, 'infinity'::date)
          AND (e.user_id = p_actor OR p_actor = ANY (coalesce(e.linked_user_ids, '{}'::uuid[])))
          AND pr.status = 'active'
          AND coalesce(pr.roles, '{}'::text[]) && ARRAY['sa', 'supervisor']::text[])
  THEN
    RETURN 'changed';
  END IF;

  IF public.dar_owns_hours(v_det, v_date) THEN
    SELECT x.start_at, x.end_at, x.is_day_off, x.hours_rendered INTO v_s
      FROM public.soundoff_sessions_for(ARRAY[v_det], v_date, v_date) x
     WHERE x.guard_id = v_guard;
    v_found := FOUND;
    IF v_found IS DISTINCT FROM v_sent THEN
      RETURN 'changed';
    END IF;
    IF v_found AND (
         (p_session->>'start_at')::timestamptz IS DISTINCT FROM v_s.start_at
         OR (p_session->>'end_at')::timestamptz IS DISTINCT FROM v_s.end_at
         OR (p_session->>'is_day_off')::boolean IS DISTINCT FROM v_s.is_day_off
         OR (p_session->>'hours')::numeric IS DISTINCT FROM v_s.hours_rendered) THEN
      RETURN 'changed';
    END IF;
  END IF;

  UPDATE public.dtr_entries SET confirmed_by = p_actor, confirmed_at = now() WHERE id = p_entry_id;
  RETURN 'confirmed';
END;
$function$;
COMMENT ON FUNCTION public.confirm_clean_dtr_entry(uuid, uuid, jsonb, jsonb) IS
  'Confirms one DTR cell for the supervisors portal''s one-step confirm, only if it is still as read, unflagged, in an open period (non-admins) and with the sound-off the app compared: confirmed | closed | changed. Service role only. EW #535.';
REVOKE ALL ON FUNCTION public.confirm_clean_dtr_entry(uuid, uuid, jsonb, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_clean_dtr_entry(uuid, uuid, jsonb, jsonb) TO service_role;

-- Postconditions.
do $post$
declare
  v_sig constant text := 'public.confirm_clean_dtr_entry(uuid, uuid, jsonb, jsonb)';
begin
  if has_function_privilege('authenticated', v_sig, 'EXECUTE') or has_function_privilege('anon', v_sig, 'EXECUTE')
     or has_function_privilege('public', v_sig, 'EXECUTE') or not has_function_privilege('service_role', v_sig, 'EXECUTE') then
    raise exception 'confirm_clean_dtr_entry grants are not service_role only';
  end if;
  if not exists (select 1 from pg_proc p where p.oid = to_regprocedure(v_sig) and p.prosecdef and p.provolatile = 'v'
                    and p.proconfig = array['search_path=public, pg_temp']) then
    raise exception 'confirm_clean_dtr_entry is not a VOLATILE SECURITY DEFINER function with its search_path pin';
  end if;
end
$post$;
