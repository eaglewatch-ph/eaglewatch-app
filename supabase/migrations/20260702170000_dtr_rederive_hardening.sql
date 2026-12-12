-- PR A hardening (follow-up to 20260702160000, from the Fable final review).
--
-- Two edge defects in the re-derivation machinery:
--
--   (A) Anchor-cascade gap. Re-deriving only the changed sound-off's own
--       old/new work_date misses the fact that adding/removing/moving a Start
--       (or End) can re-anchor OTHER unchanged End rows. E.g. deleting an NS
--       Start (keeping its morning End) re-orphans the End onto its own PHT
--       date — but that date was never re-derived, so the worked End vanished
--       from dtr_entries entirely. Fix: after the direct cell(s), also re-derive
--       every cell the guard's start/end sound-offs anchor to within ±2 days of
--       the change (only for anchor-moving ops: DELETE, or type/timestamp edit).
--
--   (B) DAR-cell destruction. apply_soundoff_to_dtr's start/end branches set
--       source='soundoff' on conflict even over a DAR-sourced leave/holiday/
--       absent cell (status is preserved, source is not). rederive_dtr_cell then
--       DELETEs "source='soundoff'" cells — so a leave cell a mis-tap Start had
--       touched would be destroyed, not restored, on the next edit/delete. Fix:
--       rederive_dtr_cell now also skips leave/holiday/absent cells, owning their
--       status exactly like the day_off no-op guard and the manual freeze do.

-- (B) — protect DAR-authoritative statuses in the re-derivation freeze.
CREATE OR REPLACE FUNCTION public.rederive_dtr_cell(p_guard_id uuid, p_work_date date)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_manual timestamptz;
  v_status text;
  r RECORD;
BEGIN
  IF p_work_date IS NULL THEN RETURN; END IF;

  -- Manual cells AND DAR-authoritative leave/holiday/absent cells win over
  -- sound-offs in both directions — never rebuild them. (Mirrors the day_off
  -- no-op guard in apply_soundoff_to_dtr.)
  SELECT manually_edited_at, status INTO v_manual, v_status
    FROM public.dtr_entries
   WHERE guard_id = p_guard_id AND work_date = p_work_date;
  IF v_manual IS NOT NULL OR v_status IN ('leave', 'holiday', 'absent') THEN RETURN; END IF;

  DELETE FROM public.dtr_entries
   WHERE guard_id = p_guard_id AND work_date = p_work_date
     AND source = 'soundoff' AND manually_edited_at IS NULL;

  FOR r IN
    SELECT g.guard_id, g.store_id, g.detachment_id, g.shift, g.type,
           g.submitted_at, g.hours_rendered
      FROM public.guard_soundoffs g
     WHERE g.guard_id = p_guard_id
       AND public.soundoff_work_date(g.guard_id, g.type, g.submitted_at) = p_work_date
     ORDER BY g.submitted_at ASC
  LOOP
    PERFORM public.apply_soundoff_to_dtr(
      r.guard_id, r.store_id, r.detachment_id, r.shift, r.type,
      r.submitted_at, r.hours_rendered);
  END LOOP;
END;
$function$;

-- (A) — re-derive every cell the guard's start/end sound-offs anchor to within
-- ±2 days of a reference time (covers ends whose anchor moved). ±2 days safely
-- brackets any single NS shift (≤ ~24h) plus a day of slack on each side.
CREATE OR REPLACE FUNCTION public.rederive_dtr_neighborhood(p_guard_id uuid, p_ref timestamptz)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  d date;
BEGIN
  IF p_ref IS NULL THEN RETURN; END IF;
  FOR d IN
    SELECT DISTINCT public.soundoff_work_date(g.guard_id, g.type, g.submitted_at)
      FROM public.guard_soundoffs g
     WHERE g.guard_id = p_guard_id
       AND g.type IN ('start', 'end')
       AND g.submitted_at BETWEEN p_ref - interval '2 days' AND p_ref + interval '2 days'
  LOOP
    PERFORM public.rederive_dtr_cell(p_guard_id, d);
  END LOOP;
END;
$function$;

CREATE OR REPLACE FUNCTION public.rederive_dtr_from_soundoff_change()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_old_date date;
  v_new_date date;
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- The removed row's own cell (may now be empty) + any end re-anchored by
    -- its removal.
    PERFORM public.rederive_dtr_cell(OLD.guard_id,
      public.soundoff_work_date(OLD.guard_id, OLD.type, OLD.submitted_at));
    PERFORM public.rederive_dtr_neighborhood(OLD.guard_id, OLD.submitted_at);
    RETURN OLD;
  ELSE  -- UPDATE
    v_new_date := public.soundoff_work_date(NEW.guard_id, NEW.type, NEW.submitted_at);
    PERFORM public.rederive_dtr_cell(NEW.guard_id, v_new_date);
    v_old_date := public.soundoff_work_date(OLD.guard_id, OLD.type, OLD.submitted_at);
    IF OLD.guard_id IS DISTINCT FROM NEW.guard_id
       OR v_old_date IS DISTINCT FROM v_new_date THEN
      PERFORM public.rederive_dtr_cell(OLD.guard_id, v_old_date);
    END IF;
    -- Only a type/timestamp/guard change can re-anchor OTHER end rows; skip the
    -- neighborhood sweep for cheap hours/shift/detachment edits (no anchor move)
    -- so they don't needlessly un-confirm neighbouring cells.
    IF OLD.type IS DISTINCT FROM NEW.type
       OR OLD.submitted_at IS DISTINCT FROM NEW.submitted_at
       OR OLD.guard_id IS DISTINCT FROM NEW.guard_id THEN
      PERFORM public.rederive_dtr_neighborhood(NEW.guard_id, NEW.submitted_at);
      IF OLD.guard_id IS DISTINCT FROM NEW.guard_id
         OR OLD.submitted_at IS DISTINCT FROM NEW.submitted_at THEN
        PERFORM public.rederive_dtr_neighborhood(OLD.guard_id, OLD.submitted_at);
      END IF;
    END IF;
    RETURN NEW;
  END IF;
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.rederive_dtr_neighborhood(uuid,timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.rederive_dtr_neighborhood(uuid,timestamptz)
  TO service_role;
