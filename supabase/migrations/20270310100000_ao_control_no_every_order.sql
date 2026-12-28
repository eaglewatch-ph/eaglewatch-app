-- 20270310100000_ao_control_no_every_order.sql
--
-- Every new Assignment Order gets a control number, however it is filed (#396, owner decision 2026-12-23).
--
-- WHY. Only the quick-file form asked for a number (gm_file_movement's assign_ao_control_no); every other writer left it NULL and the printed order read
-- "Control No. —".
--
-- WHAT. 1. public._next_ao_control_no(day): the owner-only core holding the day counter upsert of _assign_ao_control_no (20270109100200), nobody may call it.
--          _assign_ao_control_no keeps its gate, range check, app.ao_issued bookkeeping, lock_timeout, grants and comment, and calls the core.
--       2. ao_control_no_fill_insert (BEFORE INSERT) numbers every assignment_order / for_interview / for_ojt stored without one, whatever its status.
--          BEFORE triggers fire in name order: it sorts AFTER ao_control_no_days_gate_insert and ao_control_no_days_unreused_insert, whose WHEN therefore
--          still sees NULL (a supervisor's pending order is numbered without tripping the 42501 gate). No later BEFORE INSERT trigger assigns
--          movement_type or effective_date. It does not record app.ao_issued: the two triggers that read it have already run.
--       3. ao_control_no_fill_update (BEFORE UPDATE OF movement_type, effective_date): gm_edit_movement can turn a report INTO an AO-like type, and a
--          corrected out-of-range date makes an unnumbered order numberable. Its WHEN needs a real change of one of the two (gm_edit_movement lists both
--          in every SET), so an ordinary edit numbers nothing. A number already there is never replaced; a changed date keeps it.
--          The observe trigger (UPDATE OF ao_control_no) does not fire for a value set here; the core has already raised the counter.
-- A NULL date or one outside 2000..2099 leaves the number NULL: a filing is never refused for it.
--
-- LOCK ORDER: guard employee row -> store -> (movement row) -> day counter, held to commit. Checked against the live bodies of every writer:
--   * _gm_file_movement_core, gm_submit_movement, gm_edit_movement, materialize_one_request, hr_create_employee_v2: one guard, locked before the
--     insert; afterwards only that guard's row is written.
--   * bulk_apply_guard_movement pre-locks every guard (id order) and the target store; _reseed_employees_run pre-locks every matched employee and runs
--     alone (advisory lock). Neither locks a further existing employee after its first insert.
--   * cron_materialize_due_requests posts several requests in one transaction, so it can hold a day counter while waiting for a later guard. It waits at
--     most 1s (its own lock_timeout) and defers that request: no deadlock can persist. Other same-day filings wait until its run commits.
--   * close_stale_leave_returns (run by the owner's roster import) locks guard by guard inside one transaction: a filing for a later guard of the sweep,
--     dated the same day as an order the sweep already filed, can deadlock. Postgres detects it and aborts one side whole; rerun. Accepted.
-- The trigger function carries NO lock_timeout on purpose: a function SET would override the caller's (the cron's 1s would become 5s).
--
-- ROLLBACK (owner's go only): DROP TRIGGER ao_control_no_fill_insert / ao_control_no_fill_update ON public.guard_movement_reports; DROP FUNCTION
-- public.ao_control_no_fill(); re-create _assign_ao_control_no from 20270109100200 and DROP FUNCTION public._next_ao_control_no(date). Numbers stay.

-- the CREATE TRIGGERs lock guard_movement_reports: on a busy table fail fast (then rerun) instead of queueing every new filing behind this apply
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public._next_ao_control_no(p_day date)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_prefix text := to_char(p_day, 'YY-MM-DD') || '-';
  v_seq    integer;
BEGIN
  -- Read as the definer (no RLS gaps). The conflicting counter row's lock serialises same-day callers; the value computed before the wait may be
  -- stale, hence greatest(counter + 1, ...) on the conflict path.
  INSERT INTO public.ao_control_no_days AS d (day, last_seq)
  VALUES (p_day, greatest(
    (SELECT count(*) FROM public.guard_movement_reports r
      WHERE r.effective_date = p_day AND r.movement_type IN ('assignment_order', 'for_interview', 'for_ojt')) + 1,
    (SELECT COALESCE(max(x.o_seq), 0) + 1 FROM public.guard_movement_reports r, LATERAL public._ao_control_no_parse(r.ao_control_no) x
      WHERE r.ao_control_no LIKE v_prefix || '%' AND x.o_day = p_day)))
  ON CONFLICT (day) DO UPDATE SET last_seq = greatest(d.last_seq + 1, EXCLUDED.last_seq), updated_at = now()
  RETURNING d.last_seq INTO v_seq;
  RETURN v_prefix || v_seq::text;
END
$function$;
REVOKE ALL ON FUNCTION public._next_ao_control_no(date) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION public._next_ao_control_no(date) IS 'Owner-only core of the AO control number allocator (#396): raises the day counter and returns YY-MM-DD-SEQ. No gate of its own, so EXECUTE for nobody: _assign_ao_control_no and the fill trigger call it as definers.';

CREATE OR REPLACE FUNCTION public._assign_ao_control_no(p_day date)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
 SET lock_timeout TO '5s'
AS $function$
DECLARE
  v_no text;
BEGIN
  -- the same gate gm_file_movement applies to an AO filing: a direct call by a non-filer must not burn numbers
  IF auth.uid() IS NULL OR NOT COALESCE(public.is_active_user() AND public.is_admin_tier(), false) THEN
    RAISE EXCEPTION '_assign_ao_control_no: not authorized' USING ERRCODE = '42501';
  END IF;
  IF p_day IS NULL THEN
    RAISE EXCEPTION '_assign_ao_control_no: a day is required' USING ERRCODE = '22023';
  END IF;
  -- R1-B10: the printed prefix keeps two year digits and the parser reads them as 20YY: only 2000..2099 can be numbered without two days sharing a prefix
  IF p_day < DATE '2000-01-01' OR p_day > DATE '2099-12-31' THEN
    RAISE EXCEPTION '_assign_ao_control_no: the day must be between 2000-01-01 and 2099-12-31' USING ERRCODE = '22023';
  END IF;
  v_no := public._next_ao_control_no(p_day);
  -- remember what THIS transaction issued, so the insert trigger 7b does not mistake the number its own filing carries for a re-used one
  PERFORM set_config('app.ao_issued', COALESCE(NULLIF(current_setting('app.ao_issued', true), ''), ',') || v_no || ',', true);
  RETURN v_no;
END
$function$;
REVOKE ALL ON FUNCTION public._assign_ao_control_no(date) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public._assign_ao_control_no(date) TO authenticated;

CREATE OR REPLACE FUNCTION public.ao_control_no_fill()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  NEW.ao_control_no := public._next_ao_control_no(NEW.effective_date);
  RETURN NEW;
END
$function$;
REVOKE ALL ON FUNCTION public.ao_control_no_fill() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION public.ao_control_no_fill() IS 'BEFORE INSERT / UPDATE OF movement_type, effective_date (#396): gives an AO-like report that has none its control number. The trigger WHEN clauses choose the rows. SECURITY DEFINER, EXECUTE for nobody.';

CREATE OR REPLACE TRIGGER ao_control_no_fill_insert
  BEFORE INSERT ON public.guard_movement_reports
  FOR EACH ROW WHEN (NEW.ao_control_no IS NULL AND NEW.movement_type IN ('assignment_order', 'for_interview', 'for_ojt')
                     AND NEW.effective_date BETWEEN DATE '2000-01-01' AND DATE '2099-12-31')
  EXECUTE FUNCTION public.ao_control_no_fill();

CREATE OR REPLACE TRIGGER ao_control_no_fill_update
  BEFORE UPDATE OF movement_type, effective_date ON public.guard_movement_reports
  FOR EACH ROW WHEN (NEW.ao_control_no IS NULL AND NEW.movement_type IN ('assignment_order', 'for_interview', 'for_ojt')
                     AND NEW.effective_date BETWEEN DATE '2000-01-01' AND DATE '2099-12-31'
                     AND (OLD.movement_type IS DISTINCT FROM NEW.movement_type OR OLD.effective_date IS DISTINCT FROM NEW.effective_date))
  EXECUTE FUNCTION public.ao_control_no_fill();

-- effect check (catalog only, so it holds on an empty replay too)
DO $check$
DECLARE
  problems text[] := '{}';
BEGIN
  IF (SELECT count(*) FROM pg_trigger WHERE tgrelid = 'public.guard_movement_reports'::regclass AND tgname IN ('ao_control_no_fill_insert', 'ao_control_no_fill_update')) <> 2 THEN
    problems := problems || 'the two fill triggers are not both present'::text;
  END IF;
  IF has_function_privilege('authenticated', 'public._next_ao_control_no(date)', 'EXECUTE') OR has_function_privilege('anon', 'public._next_ao_control_no(date)', 'EXECUTE')
     OR has_function_privilege('service_role', 'public._next_ao_control_no(date)', 'EXECUTE') THEN
    problems := problems || 'the allocator core is callable by an API role'::text;
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION '20270310100000: %', array_to_string(problems, '; ');
  END IF;
END
$check$;
