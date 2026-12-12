-- supabase/migrations/20261005150000_sa_payroll_dmc_window_unique.sql
--
-- SA payroll PR 1 follow-up A: one DMC per SA per pay WINDOW, even across the
-- "twin" payroll_periods rows (two rows per window — one per batch — with
-- different ids and identical start/end dates).
--
-- WHY. UNIQUE (sa_id, payroll_period_id) (025_sa_payroll_dmcs.sql) cannot see a
-- twin: two tabs started under different twin ids both INSERT cleanly and the SA
-- ends up with two drafts for the same work. The app resolves by window
-- (lib/sa-payroll/window-dmc.ts) and submit_sa_payroll_dmc refuses a second
-- submit, but nothing stopped the second DRAFT from being created.
--
-- 1. sa_payroll_dmc_window_guard() + BEFORE INSERT OR UPDATE OF sa_id,
--    payroll_period_id trigger. Takes the per-SA advisory lock — the SAME key as
--    submit_sa_payroll_dmc (20261003100000, hashtext('sa_payroll_sa:' || sa_id)),
--    which PR 4a's corrections RPCs also use — then refuses a row whose SA already
--    holds a DMC in a DIFFERENT payroll_periods row with the same dates (23505,
--    message names the window). Ordinary writers never took that lock before, but
--    this is a short insert-time critical section, and the submit RPC only ever
--    waits on it, never the reverse (no lock inversion: the trigger takes no
--    other lock while holding it). The lock serialises the two racers; the SELECT
--    after it runs on a fresh READ COMMITTED snapshot, so it sees the winner's
--    committed row.
--    * Only a TRUE twin is refused (payroll_period_id differs). The SAME period
--      twice falls through to UNIQUE (sa_id, payroll_period_id), so
--      INSERT … ON CONFLICT stays idempotent.
--    * SECURITY DEFINER + search_path = '' so the check sees every row regardless
--      of the session's RLS (own-or-admin would hide a twin held under a linked
--      login). The trigger fn needs no EXECUTE grant to fire; EXECUTE is revoked
--      from everyone (born closed).
--    * LOCK ORDER (read before adding a key-column UPDATE path, e.g. PR 4a): the trigger
--      takes the advisory lock AFTER the row lock the UPDATE already holds, whereas
--      submit_sa_payroll_dmc takes advisory THEN FOR UPDATE. A key UPDATE racing a
--      submit of the SAME DMC can therefore deadlock. Any future code that updates
--      sa_id / payroll_period_id must take the per-SA advisory lock BEFORE touching
--      the row. (Inserts have no pre-existing row lock, so they cannot invert.)
--    * ACCEPTED existence oracle: a BEFORE trigger runs before the RLS WITH CHECK, so a
--      session inserting a foreign sa_id can learn (23505 vs an RLS 42501) that a
--      twin-window DMC exists for that SA. Accepted: it needs a known employee UUID
--      AND a twin period id, leaks existence only, and the lock is held for one
--      statement.
--    * UPDATE OF fires only when sa_id / payroll_period_id appear in SET, and the
--      body skips the check when neither value actually changed — so existing
--      twin pairs (if any) can still have their other columns edited.
-- 2. submit_sa_payroll_dmc: reject NULL / negative / NaN hours with 22023 BEFORE the DMC
--    read and BEFORE the advisory lock, so a malformed call never queues behind
--    (or holds) the per-SA lock. The body is otherwise byte-identical to
--    20261003100000; SECURITY INVOKER, search_path and the service_role-only
--    grants are restated (CREATE OR REPLACE replaces proconfig wholesale).

-- BEGIN TWIN-GUARD
CREATE OR REPLACE FUNCTION public.sa_payroll_dmc_window_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_start date;
  v_end   date;
BEGIN
  -- An UPDATE that moves neither the SA nor the period cannot create a twin.
  IF TG_OP = 'UPDATE'
     AND NEW.sa_id IS NOT DISTINCT FROM OLD.sa_id
     AND NEW.payroll_period_id IS NOT DISTINCT FROM OLD.payroll_period_id THEN
    RETURN NEW;
  END IF;

  -- Per-SA serialization point: the same key submit_sa_payroll_dmc takes.
  PERFORM pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || NEW.sa_id::text));

  SELECT p.start_date, p.end_date INTO v_start, v_end
  FROM public.payroll_periods p WHERE p.id = NEW.payroll_period_id;
  IF NOT FOUND THEN
    RETURN NEW; -- the payroll_period_id foreign key reports this
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.sa_payroll_dmcs t
    JOIN public.payroll_periods tp ON tp.id = t.payroll_period_id
    WHERE t.sa_id = NEW.sa_id
      AND t.id <> NEW.id
      AND t.payroll_period_id <> NEW.payroll_period_id
      AND tp.start_date = v_start
      AND tp.end_date = v_end
  ) THEN
    RAISE EXCEPTION 'This Security Assistant already has a payroll DMC for the % to % window (under the twin payroll period); there is one DMC per SA per window.', v_start, v_end
      USING ERRCODE = '23505';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.sa_payroll_dmc_window_guard() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE TRIGGER sa_payroll_dmc_window_guard
  BEFORE INSERT OR UPDATE OF sa_id, payroll_period_id ON public.sa_payroll_dmcs
  FOR EACH ROW EXECUTE FUNCTION public.sa_payroll_dmc_window_guard();

CREATE OR REPLACE FUNCTION public.submit_sa_payroll_dmc(
  p_dmc_id              uuid,
  p_actor               uuid,
  p_mcdo_hours          numeric,
  p_operation_hours     numeric,
  p_admin_hours         numeric,
  p_fingerprint         text,
  p_fingerprint_version integer
)
RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_sa_id uuid;
  v_row   public.sa_payroll_dmcs%ROWTYPE;
  v_start date;
  v_end   date;
BEGIN
  IF p_actor IS NULL OR p_fingerprint IS NULL OR p_fingerprint_version IS NULL THEN
    RAISE EXCEPTION 'submit_sa_payroll_dmc: actor and fingerprint are required' USING ERRCODE = '22023';
  END IF;

  -- NaN is refused explicitly: 'NaN'::numeric < 0 is false, so the < 0 test alone lets it through.
  IF p_mcdo_hours IS NULL OR p_operation_hours IS NULL OR p_admin_hours IS NULL
     OR p_mcdo_hours < 0 OR p_operation_hours < 0 OR p_admin_hours < 0
     OR p_mcdo_hours = 'NaN'::numeric OR p_operation_hours = 'NaN'::numeric OR p_admin_hours = 'NaN'::numeric THEN
    RAISE EXCEPTION 'submit_sa_payroll_dmc: hours are required and cannot be negative or NaN' USING ERRCODE = '22023';
  END IF;

  SELECT d.sa_id INTO v_sa_id FROM public.sa_payroll_dmcs d WHERE d.id = p_dmc_id;
  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;

  -- Per-SA serialization point (shared with PR 4a corrections).
  PERFORM pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || v_sa_id::text));

  SELECT d.* INTO v_row FROM public.sa_payroll_dmcs d WHERE d.id = p_dmc_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;
  IF v_row.submitted_at IS NOT NULL OR v_row.review_status <> 'pending' THEN
    RETURN 'already_submitted';
  END IF;

  SELECT p.start_date, p.end_date INTO v_start, v_end
  FROM public.payroll_periods p WHERE p.id = v_row.payroll_period_id;
  IF NOT FOUND THEN
    RETURN 'no_period';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.sa_payroll_dmcs t
    JOIN public.payroll_periods tp ON tp.id = t.payroll_period_id
    WHERE t.sa_id = v_row.sa_id
      AND t.id <> v_row.id
      AND tp.start_date = v_start
      AND tp.end_date = v_end
      AND (t.submitted_at IS NOT NULL OR t.review_status <> 'pending')
  ) THEN
    RETURN 'twin_submitted';
  END IF;

  UPDATE public.sa_payroll_dmcs
  SET review_status         = 'pending',
      submitted_at          = now(),
      submitted_by          = p_actor,
      total_mcdo_hours      = p_mcdo_hours,
      total_operation_hours = p_operation_hours,
      total_admin_hours     = p_admin_hours,
      source_fingerprint    = p_fingerprint,
      fingerprint_version   = p_fingerprint_version,
      approved_fingerprint  = NULL
  WHERE id = v_row.id;

  RETURN 'submitted';
END;
$$;

REVOKE ALL ON FUNCTION public.submit_sa_payroll_dmc(uuid, uuid, numeric, numeric, numeric, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_sa_payroll_dmc(uuid, uuid, numeric, numeric, numeric, text, integer) TO service_role;
-- END TWIN-GUARD
