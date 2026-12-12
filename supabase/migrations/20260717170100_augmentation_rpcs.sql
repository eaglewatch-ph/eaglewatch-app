-- 20260717170100_augmentation_rpcs.sql
-- PR5b Task 5b-4: atomic approve / unapprove / end-date / complete RPCs for augmentation
-- reports, plus a BEFORE-INSERT trigger defaulting end_date := report_date.
-- The approve INSERT column list mirrors lib/augmentation/ledger-mapping.ts:reportToIdofRow
-- field-for-field — keep the two in lockstep.
BEGIN;

-- 0. Default end_date to report_date on insert if omitted (Postgres can't default a
--    column to another column's value, so use a trigger).
CREATE OR REPLACE FUNCTION public.augmentation_default_end_date()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.end_date IS NULL THEN NEW.end_date := NEW.report_date; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS augmentation_reports_default_end_date ON public.augmentation_reports;
CREATE TRIGGER augmentation_reports_default_end_date
  BEFORE INSERT ON public.augmentation_reports
  FOR EACH ROW EXECUTE FUNCTION public.augmentation_default_end_date();

-- 1. Approve: insert the temporary IDOF line, link it, flip status. Guarded against double-approve.
CREATE OR REPLACE FUNCTION public.approve_augmentation_report(p_report_id uuid, p_reviewer uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE r public.augmentation_reports%ROWTYPE; v_idof uuid; v_rt text; v_ds int; v_ns int; v_name text;
BEGIN
  SELECT * INTO r FROM public.augmentation_reports WHERE id = p_report_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'report % not found', p_report_id; END IF;
  IF r.review_status <> 'pending' OR r.idof_entry_id IS NOT NULL THEN
    RAISE EXCEPTION 'report % is not pending / already has a ledger row', p_report_id; END IF;

  v_rt := CASE WHEN r.report_kind = 'temporary_reduction' THEN 'decrease' ELSE 'increase' END;
  v_ds := CASE WHEN r.shift = 'day'   THEN r.guards_count ELSE 0 END;
  v_ns := CASE WHEN r.shift = 'night' THEN r.guards_count ELSE 0 END;
  SELECT full_name INTO v_name FROM public.employees WHERE id = r.augmenting_guard_id;

  INSERT INTO public.idof_entries (
    detachment_id, post_assignment, post_type, request_type, shift,
    start_date, end_date, hours_per_day,
    mon_ds_count,tue_ds_count,wed_ds_count,thu_ds_count,fri_ds_count,sat_ds_count,sun_ds_count,
    mon_ns_count,tue_ns_count,wed_ns_count,thu_ns_count,fri_ns_count,sat_ns_count,sun_ns_count,
    mon_count,tue_count,wed_count,thu_count,fri_count,sat_count,sun_count,
    remarks, created_by, augmentation_report_id, import_source
  ) VALUES (
    r.detachment_id, 'General', 'temporary', v_rt, r.shift,
    r.report_date, r.end_date, COALESCE(r.hours, 12),
    v_ds,v_ds,v_ds,v_ds,v_ds,v_ds,v_ds,
    v_ns,v_ns,v_ns,v_ns,v_ns,v_ns,v_ns,
    r.guards_count,r.guards_count,r.guards_count,r.guards_count,r.guards_count,r.guards_count,r.guards_count,
    'Augmentation report — ' || COALESCE(v_name,'guard') || ': ' || left(r.reason,180),
    r.submitted_by, r.id, NULL
  ) RETURNING id INTO v_idof;

  UPDATE public.augmentation_reports
    SET idof_entry_id = v_idof, review_status = 'approved',
        reviewer_id = p_reviewer, reviewed_at = now(), updated_at = now()
    WHERE id = p_report_id;
  RETURN v_idof;
END $$;

-- 2. Un-approve ("approved in error"): delete the ledger row, unlink, reject with reason.
CREATE OR REPLACE FUNCTION public.unapprove_augmentation_report(p_report_id uuid, p_reviewer uuid, p_reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE r public.augmentation_reports%ROWTYPE;
BEGIN
  SELECT * INTO r FROM public.augmentation_reports WHERE id = p_report_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'report % not found', p_report_id; END IF;
  IF r.review_status <> 'approved' THEN RAISE EXCEPTION 'report % is not approved', p_report_id; END IF;
  IF coalesce(btrim(p_reason),'') = '' THEN RAISE EXCEPTION 'reason required'; END IF;
  IF r.idof_entry_id IS NOT NULL THEN DELETE FROM public.idof_entries WHERE id = r.idof_entry_id; END IF;
  UPDATE public.augmentation_reports
    SET idof_entry_id = NULL, review_status = 'rejected', reviewer_notes = p_reason,
        reviewer_id = p_reviewer, reviewed_at = now(), updated_at = now()
    WHERE id = p_report_id;
END $$;

-- 3. End early / extend: update report end_date and (if approved) the linked ledger row's end_date.
CREATE OR REPLACE FUNCTION public.set_augmentation_report_end_date(p_report_id uuid, p_end_date date, p_actor uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE r public.augmentation_reports%ROWTYPE;
BEGIN
  SELECT * INTO r FROM public.augmentation_reports WHERE id = p_report_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'report % not found', p_report_id; END IF;
  IF p_end_date < r.report_date THEN RAISE EXCEPTION 'end_date < report_date'; END IF;
  UPDATE public.augmentation_reports SET end_date = p_end_date, updated_at = now() WHERE id = p_report_id;
  IF r.idof_entry_id IS NOT NULL THEN
    UPDATE public.idof_entries SET end_date = p_end_date WHERE id = r.idof_entry_id;
  END IF;
END $$;

-- 4. Complete (closeout): optionally trim/extend end_date + ledger, then mark completed.
CREATE OR REPLACE FUNCTION public.complete_augmentation_report(p_report_id uuid, p_actor uuid, p_final_end_date date DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE r public.augmentation_reports%ROWTYPE;
BEGIN
  SELECT * INTO r FROM public.augmentation_reports WHERE id = p_report_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'report % not found', p_report_id; END IF;
  IF r.review_status <> 'approved' THEN RAISE EXCEPTION 'report % is not approved', p_report_id; END IF;
  IF p_final_end_date IS NOT NULL AND p_final_end_date <> r.end_date THEN
    IF p_final_end_date < r.report_date THEN RAISE EXCEPTION 'end_date < report_date'; END IF;
    UPDATE public.augmentation_reports SET end_date = p_final_end_date WHERE id = p_report_id;
    IF r.idof_entry_id IS NOT NULL THEN
      UPDATE public.idof_entries SET end_date = p_final_end_date WHERE id = r.idof_entry_id;
    END IF;
  END IF;
  UPDATE public.augmentation_reports
    SET review_status = 'completed', completed_at = now(), completed_by = p_actor, updated_at = now()
    WHERE id = p_report_id;
END $$;

GRANT EXECUTE ON FUNCTION public.approve_augmentation_report(uuid,uuid)          TO service_role;
GRANT EXECUTE ON FUNCTION public.unapprove_augmentation_report(uuid,uuid,text)   TO service_role;
GRANT EXECUTE ON FUNCTION public.set_augmentation_report_end_date(uuid,date,uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.complete_augmentation_report(uuid,uuid,date)    TO service_role;

COMMIT;
