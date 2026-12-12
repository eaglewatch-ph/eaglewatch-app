-- Exit sub-reason review fixes (Experience D5, adversarial-review round).
--
-- 1) bulk_undo_guard_movement: the episode-reopen UPDATE resets
--    exit_reason/end_date/detachment_id/position but predates this feature's
--    exit_sub_reason/exit_movement_id columns — undoing an applied terminal
--    movement whose sub-reason had been recorded left the stale sub-reason on
--    a now-OPEN episode (exit_movement_id got cleared only as a side effect
--    of the movement DELETE's ON DELETE SET NULL; exit_sub_reason has no such
--    cascade). Full LIVE definition (pg_get_functiondef 2026-08-12) + the two
--    columns added to the reopen UPDATE; everything else verbatim.
--
-- 2) _episode_lifecycle_on_status_change: prefer APPLIED movements in the
--    close-branch lookup. With forced same-type duplicates (one pending, one
--    applied), plain created_at DESC could stamp the episode with the
--    never-applied duplicate. Both app apply paths write the movement row's
--    final review_status BEFORE the employees flip (submit.ts inserts it
--    final; transitionMovement updates the row, then employees), and the
--    bulk-apply RPC inserts 'acknowledged' before the flip — so ranking
--    applied statuses first picks the movement that caused the close, and
--    the created_at DESC fallback keeps the old behavior for any writer
--    that flips employees first.

CREATE OR REPLACE FUNCTION public.bulk_undo_guard_movement(p_movement_ids uuid[], p_episode_ids uuid[])
 RETURNS integer
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  v_actor uuid := auth.uid();
  i int;
  v_mid uuid;
  v_epi uuid;
  v_guard uuid;
  v_prior_status text;
  v_prior_det uuid;
  v_mtype text;
  v_count int := 0;
begin
  if v_actor is null then raise exception 'not authenticated'; end if;

  for i in 1 .. coalesce(array_length(p_movement_ids, 1), 0) loop
    v_mid := p_movement_ids[i];
    v_epi := p_episode_ids[i];

    select r.guard_id, r.prior_status, r.prior_detachment_id, r.movement_type
      into v_guard, v_prior_status, v_prior_det, v_mtype
      from public.guard_movement_reports r
     where r.id = v_mid and r.review_status = 'acknowledged' and r.applied_to_status = true
     for update;
    if not found then continue; end if;

    if v_prior_status is not null then
      if v_mtype = 'assignment_order' then
        update public.employees set status = v_prior_status, detachment_id = v_prior_det where id = v_guard;
      else
        update public.employees set status = v_prior_status where id = v_guard;
      end if;
    end if;

    if v_epi is not null then
      delete from public.employee_employment_episodes
       where employee_id = v_guard and exit_reason is null;
      update public.employee_employment_episodes
         set exit_reason = null, end_date = null, detachment_id = null, position = null,
             exit_sub_reason = null, exit_movement_id = null
       where id = v_epi;
    end if;

    delete from public.guard_movement_reports where id = v_mid;
    v_count := v_count + 1;
  end loop;

  return v_count;
end;
$function$;

CREATE OR REPLACE FUNCTION public._episode_lifecycle_on_status_change()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_terminal text[] := ARRAY['resigned','dismissed','backout','awol_permanent','deceased'];
  v_was_terminal boolean := OLD.status = ANY(v_terminal);
  v_is_terminal  boolean := NEW.status = ANY(v_terminal);
  v_last_end     date;
  v_start        date;
  v_today_pht    date    := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_exit_move_id uuid;
  v_exit_sub     text;
BEGIN
  IF v_is_terminal AND NOT v_was_terminal THEN
    SELECT m.id, m.exit_sub_reason
      INTO v_exit_move_id, v_exit_sub
      FROM public.guard_movement_reports m
     WHERE m.guard_id = NEW.id
       AND m.movement_type = NEW.status
       AND m.review_status NOT IN ('cancelled','withdrawn','needs_review')
       AND m.created_at >= now() - interval '60 days'
     ORDER BY (m.review_status IN ('acknowledged','deployed','borrowed')) DESC,
              m.created_at DESC
     LIMIT 1;

    UPDATE public.employee_employment_episodes
       SET end_date      = GREATEST(COALESCE(NEW.end_date, v_today_pht), start_date),
           exit_reason   = NEW.status,
           detachment_id = NEW.detachment_id,
           position      = NEW.position,
           exit_movement_id = v_exit_move_id,
           exit_sub_reason  = v_exit_sub
     WHERE employee_id = NEW.id AND exit_reason IS NULL;

    UPDATE public.employees
       SET detachment_id = NULL
     WHERE id = NEW.id AND detachment_id IS NOT NULL;
  END IF;

  IF v_was_terminal AND NOT v_is_terminal THEN
    SELECT max(end_date) INTO v_last_end
      FROM public.employee_employment_episodes
     WHERE employee_id = NEW.id
       AND exit_reason IS NOT NULL
       AND end_date IS NOT NULL;

    v_start := COALESCE(NEW.start_date, v_today_pht);

    IF v_last_end IS NOT NULL AND v_start <= v_last_end THEN
      v_start := GREATEST(v_today_pht, v_last_end + 1);
    END IF;

    INSERT INTO public.employee_employment_episodes
      (employee_id, guard_code, start_date, source)
    VALUES
      (NEW.id, NEW.guard_code, v_start, 'movement');

    UPDATE public.employees
       SET end_date = NULL
     WHERE id = NEW.id AND end_date IS NOT NULL;
  END IF;

  RETURN NEW;
END;
$function$;

-- Idempotent hygiene: clear any open episode already carrying exit-fact
-- residue (none expected — the feature is hours old — but replay-safe and
-- makes the invariant "open episode ⇒ no exit facts" true by construction).
UPDATE public.employee_employment_episodes
   SET exit_sub_reason = NULL, exit_movement_id = NULL
 WHERE exit_reason IS NULL
   AND (exit_sub_reason IS NOT NULL OR exit_movement_id IS NOT NULL);
