-- 20270104100000_master_sheet_daily_check.sql
-- Master sheet check, PR 3: the daily check, the differences it publishes, and the housekeeping around saved sheet reads.
--
--   * master_sheet_differences: what is different between the sheet and the app, one OPEN row per (sheet row, site, kind, field); a
--     difference that stops being true is resolved (resolved_at), not deleted. `contributors` keeps, for a headcount difference, the sites
--     whose counts were added up (so the IDOF tab can link each one). Sessions read it through the clients-viewer policy; nothing but the
--     publish RPC below writes it (the service role holds SELECT only), so a half-written check can never be seen.
--   * master_sheet_runs.error_kind: a fixed, small set naming WHY a read failed (the staff-facing text stays as it is).
--   * claim_master_sheet_check / publish_master_sheet_check: whole-check exclusion and atomic, newest-wins publication. Both take the same
--     advisory lock, so a takeover of an expired claim and a publish of that run can never interleave.
--   * prune_master_sheet_runs: the 30-day prune of old saved reads (a full copy of the tab each) and the sweep of reads left 'running'.
--
-- The three functions are SECURITY DEFINER because the service role holds no write grant on the differences table, and they are callable
-- by the service role only (the cron and the app's own server code); no session role can run them.
--
-- Prod: only on the owner's explicit go for this migration, BEFORE the code merges (the cron would otherwise fail on a missing function).

SET LOCAL lock_timeout = '10s';

-- ---------------------------------------------------------------------------------------------------------------------
-- 1. Why a read failed (fixed set)
-- ---------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.master_sheet_runs ADD COLUMN IF NOT EXISTS error_kind text;
DO $c$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.master_sheet_runs'::regclass AND conname = 'master_sheet_runs_error_kind_check') THEN
    ALTER TABLE public.master_sheet_runs ADD CONSTRAINT master_sheet_runs_error_kind_check
      CHECK (error_kind IS NULL OR error_kind IN
        ('not-configured', 'access-denied', 'layout-changed', 'token-http', 'token-no-token', 'sheets-http', 'range-mismatch', 'save-failed', 'abandoned', 'unknown'));
  END IF;
END
$c$;
COMMENT ON COLUMN public.master_sheet_runs.error_kind IS 'Why the read failed, from a fixed set (the Tools page shows it); NULL on success. error holds the staff-facing text.';

-- ---------------------------------------------------------------------------------------------------------------------
-- 2. Differences
-- ---------------------------------------------------------------------------------------------------------------------
-- kind spec / status are per site (detachment_id set); headcount / sheet_arithmetic are per sheet row (sheet_row_id set, detachment_id NULL);
-- missing_from_sheet has only a detachment, row_gone only a sheet row. first_seen_run / last_seen_run have no FK on purpose: the 30-day prune
-- deletes old runs, and the history of a long-open difference must survive that.
CREATE TABLE IF NOT EXISTS public.master_sheet_differences (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sheet_row_id   text,
  detachment_id  uuid REFERENCES public.detachments(id) ON DELETE CASCADE,
  kind           text NOT NULL CHECK (kind IN ('spec', 'headcount', 'sheet_arithmetic', 'status')),
  field          text NOT NULL,
  sheet_value    text,
  app_value      text,
  contributors   jsonb,
  first_seen_run uuid,
  last_seen_run  uuid,
  first_seen_at  timestamptz NOT NULL DEFAULT now(),
  resolved_at    timestamptz,
  diff_key       text GENERATED ALWAYS AS (coalesce(sheet_row_id, '') || '|' || coalesce(detachment_id::text, '') || '|' || kind || '|' || field) STORED,
  CONSTRAINT master_sheet_differences_target CHECK (sheet_row_id IS NOT NULL OR detachment_id IS NOT NULL)
);
-- One OPEN row per key: the ON CONFLICT target of the publish upsert.
CREATE UNIQUE INDEX IF NOT EXISTS master_sheet_differences_open_key ON public.master_sheet_differences (diff_key) WHERE resolved_at IS NULL;
CREATE INDEX IF NOT EXISTS master_sheet_differences_detachment_idx ON public.master_sheet_differences (detachment_id);
CREATE INDEX IF NOT EXISTS master_sheet_differences_open_kind_idx ON public.master_sheet_differences (kind) WHERE resolved_at IS NULL;

ALTER TABLE public.master_sheet_differences ENABLE ROW LEVEL SECURITY;
-- Born closed: sessions read through the policy below; the service role reads too (the surfaces' counts) but cannot write (publish RPC only).
REVOKE ALL ON public.master_sheet_differences FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.master_sheet_differences TO authenticated;
GRANT SELECT ON public.master_sheet_differences TO service_role;

-- BEGIN POLICIES
DO $pol$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'master_sheet_differences'
                 AND policyname = 'master_sheet_differences: clients viewers read') THEN
    CREATE POLICY "master_sheet_differences: clients viewers read" ON public.master_sheet_differences
      FOR SELECT TO authenticated
      USING ((SELECT public.master_sheet_can_view()));
  END IF;
END
$pol$;
-- END POLICIES

-- ---------------------------------------------------------------------------------------------------------------------
-- 2b. Rows are only saved into a run that is still running
-- ---------------------------------------------------------------------------------------------------------------------
-- The FK only proves the run exists. A batch still uncommitted when a takeover (or the prune) failed its run and deleted "its" rows would commit
-- AFTER that delete and stay until the 30-day prune. FOR SHARE on the run row conflicts with the takeover's UPDATE of it: the takeover waits for
-- an in-flight batch to commit (and then deletes its rows in a later statement), and a batch that starts after the run was failed is refused.
CREATE OR REPLACE FUNCTION public.master_sheet_rows_run_running()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
BEGIN
  PERFORM 1 FROM public.master_sheet_runs WHERE id = NEW.run_id AND outcome = 'running' FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'master_sheet_run_not_running' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION public.master_sheet_rows_run_running() IS
  'SECURITY DEFINER on purpose (the inserting role holds no row-lock privilege on master_sheet_runs). Refuses a saved row whose run is no longer running, holding a share lock on the run until the batch commits.';
REVOKE ALL ON FUNCTION public.master_sheet_rows_run_running() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS master_sheet_rows_run_running ON public.master_sheet_rows;
CREATE TRIGGER master_sheet_rows_run_running BEFORE INSERT ON public.master_sheet_rows
  FOR EACH ROW EXECUTE FUNCTION public.master_sheet_rows_run_running();

-- The worker's catch fails its read here: the run and its rows in ONE transaction (fail, then delete in two requests could be cut between, and every sweep only
-- looks at runs still 'running'). Only a 'running' run is failed (a takeover's record and an 'ok' read keep theirs); the DELETE is its own statement, after the lock wait (2b).
CREATE OR REPLACE FUNCTION public.fail_master_sheet_read(p_run_id uuid, p_error text, p_kind text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
DECLARE
  v_n integer;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN RAISE EXCEPTION 'master_sheet_check_isolation' USING ERRCODE = 'P0001'; END IF;
  UPDATE public.master_sheet_runs SET outcome = 'failed', finished_at = now(), error = p_error, error_kind = p_kind WHERE id = p_run_id AND outcome = 'running';
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n > 0 THEN DELETE FROM public.master_sheet_rows WHERE run_id = p_run_id; END IF;
  RETURN v_n > 0;
END
$fn$;
COMMENT ON FUNCTION public.fail_master_sheet_read(uuid, text, text) IS 'SECURITY DEFINER on purpose (one transaction: fail the run + drop its rows); service role only. True when this call failed the run.';
REVOKE ALL ON FUNCTION public.fail_master_sheet_read(uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fail_master_sheet_read(uuid, text, text) TO service_role;

-- ---------------------------------------------------------------------------------------------------------------------
-- 3. Claim a check (whole-check exclusion)
-- ---------------------------------------------------------------------------------------------------------------------
-- Returns the new run's id, or NULL when a younger check is still running. A check that has run past 6 minutes is abandoned first (the
-- route's maxDuration is 300 s, so a live run never outlives its claim). The advisory lock is the same one publish takes.
CREATE OR REPLACE FUNCTION public.claim_master_sheet_check(p_trigger text, p_user uuid)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_id    uuid;
  v_moved uuid[];
BEGIN
  IF p_trigger IS NULL OR p_trigger NOT IN ('cron', 'manual') THEN
    RAISE EXCEPTION 'master_sheet_check_bad_trigger' USING ERRCODE = 'P0001';
  END IF;
  -- The exists-check below must read AFTER the lock wait with a fresh snapshot, which only READ COMMITTED gives: under REPEATABLE READ a waiting claim
  -- would not see the claim ahead of it and both would start. Refused up front, as master_sheet_set_link does.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'master_sheet_check_isolation' USING ERRCODE = 'P0001';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('master_sheet_check'));
  -- An abandoned check keeps its saved read (outcome is left alone when the read finished) but can never publish. A read it left unfinished
  -- is failed FIRST (this takes the run's row lock, so the worker's guarded 'ok' write either already committed and is seen here, or waits and
  -- then matches nothing) and loses its partial rows only if THIS statement moved it running -> failed (the prune's sweep only finds reads still 'running').
  -- The delete is a separate statement: it must take a fresh snapshot AFTER the update's wait, to see a batch that committed meanwhile (2b).
  WITH moved AS (
    UPDATE public.master_sheet_runs
       SET check_outcome = 'failed', outcome = 'failed', finished_at = coalesce(finished_at, now()),
           error = 'The check ran past its time limit and was stopped.', error_kind = 'abandoned'
     WHERE kind = 'check' AND check_outcome = 'running' AND outcome = 'running' AND started_at < now() - interval '6 minutes'
    RETURNING id
  )
  SELECT coalesce(array_agg(id), '{}') INTO v_moved FROM moved;
  DELETE FROM public.master_sheet_rows WHERE run_id = ANY(v_moved);
  UPDATE public.master_sheet_runs
     SET check_outcome = 'failed', finished_at = coalesce(finished_at, now()),
         error = 'The check ran past its time limit and was stopped.', error_kind = 'abandoned'
   WHERE kind = 'check' AND check_outcome = 'running' AND started_at < now() - interval '6 minutes';
  IF EXISTS (SELECT 1 FROM public.master_sheet_runs WHERE kind = 'check' AND check_outcome = 'running') THEN
    RETURN NULL;
  END IF;
  INSERT INTO public.master_sheet_runs (trigger, triggered_by, kind, outcome, check_outcome)
  VALUES (p_trigger, p_user, 'check', 'running', 'running')
  RETURNING id INTO v_id;
  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION public.claim_master_sheet_check(text, uuid) IS
  'SECURITY DEFINER on purpose (the advisory lock + takeover of an expired claim must be one transaction); service role only. Returns the claimed check run id, or NULL while a younger check runs.';
REVOKE ALL ON FUNCTION public.claim_master_sheet_check(text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_master_sheet_check(text, uuid) TO service_role;

-- ---------------------------------------------------------------------------------------------------------------------
-- 4. Publish a check (atomic, newest wins)
-- ---------------------------------------------------------------------------------------------------------------------
-- p_diffs = [{sheet_row_id, detachment_id, kind, field, sheet_value, app_value, contributors}]. In ONE transaction: refuse unless the run is
-- still the live claim with a successful read and no newer check has published; upsert the open differences (keeping first_seen_*), resolve every open difference
-- not in the payload, mark the run published. A refusal is a normal return (skipped), never an error; any error rolls everything back.
CREATE OR REPLACE FUNCTION public.publish_master_sheet_check(p_run_id uuid, p_diffs jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_run      public.master_sheet_runs%ROWTYPE;
  v_resolved integer;
  v_open     integer;
BEGIN
  IF jsonb_typeof(p_diffs) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'master_sheet_check_bad_payload' USING ERRCODE = 'P0001';
  END IF;
  -- The newer_published check below reads after the lock wait and relies on a fresh snapshot (READ COMMITTED), as the claim does.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'master_sheet_check_isolation' USING ERRCODE = 'P0001';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('master_sheet_check'));
  SELECT * INTO v_run FROM public.master_sheet_runs WHERE id = p_run_id AND kind = 'check' FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('published', false, 'skipped', true, 'reason', 'no_such_check');
  END IF;
  IF v_run.check_outcome IS DISTINCT FROM 'running' OR v_run.started_at < now() - interval '6 minutes' THEN
    RETURN jsonb_build_object('published', false, 'skipped', true, 'reason', 'claim_expired');
  END IF;
  -- Only a finished, successful read may publish: an empty payload on a read still running (or failed) would resolve every open difference.
  IF v_run.outcome IS DISTINCT FROM 'ok' THEN
    RETURN jsonb_build_object('published', false, 'skipped', true, 'reason', 'read_not_ok');
  END IF;
  IF EXISTS (SELECT 1 FROM public.master_sheet_runs WHERE kind = 'check' AND published_at IS NOT NULL AND run_seq > v_run.run_seq) THEN
    RETURN jsonb_build_object('published', false, 'skipped', true, 'reason', 'newer_published');
  END IF;

  INSERT INTO public.master_sheet_differences AS d (sheet_row_id, detachment_id, kind, field, sheet_value, app_value, contributors, first_seen_run, last_seen_run)
  SELECT DISTINCT ON (x.sheet_row_id, x.detachment_id, x.kind, x.field)
         x.sheet_row_id, x.detachment_id, x.kind, x.field, x.sheet_value, x.app_value, x.contributors, p_run_id, p_run_id
    FROM jsonb_to_recordset(p_diffs) AS x(sheet_row_id text, detachment_id uuid, kind text, field text, sheet_value text, app_value text, contributors jsonb)
   ORDER BY x.sheet_row_id, x.detachment_id, x.kind, x.field
  ON CONFLICT (diff_key) WHERE resolved_at IS NULL DO UPDATE
     SET sheet_value = EXCLUDED.sheet_value, app_value = EXCLUDED.app_value, contributors = EXCLUDED.contributors, last_seen_run = EXCLUDED.last_seen_run;

  UPDATE public.master_sheet_differences SET resolved_at = now() WHERE resolved_at IS NULL AND last_seen_run IS DISTINCT FROM p_run_id;
  GET DIAGNOSTICS v_resolved = ROW_COUNT;
  SELECT count(*)::integer INTO v_open FROM public.master_sheet_differences WHERE resolved_at IS NULL;

  UPDATE public.master_sheet_runs SET check_outcome = 'ok', published_at = now() WHERE id = p_run_id;
  RETURN jsonb_build_object('published', true, 'open', v_open, 'resolved', v_resolved);
END
$fn$;
COMMENT ON FUNCTION public.publish_master_sheet_check(uuid, jsonb) IS
  'SECURITY DEFINER on purpose (the service role has no write grant on master_sheet_differences); service role only. Publishes one check atomically: refuses an expired claim or an older check, upserts the open differences, resolves the rest.';
REVOKE ALL ON FUNCTION public.publish_master_sheet_check(uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.publish_master_sheet_check(uuid, jsonb) TO service_role;

-- ---------------------------------------------------------------------------------------------------------------------
-- 5. Prune old saved reads (#2507)
-- ---------------------------------------------------------------------------------------------------------------------
-- Every read keeps a full parsed copy of the tab. Deletes runs older than p_keep_days (rows and previews cascade) EXCEPT the newest
-- successful read (pairing reads it), the newest published check and any run an unused, unexpired preview still points at. Also marks a read
-- left 'running' for over 15 minutes (a request killed mid-read) failed and drops its partial rows.
CREATE OR REPLACE FUNCTION public.prune_master_sheet_runs(p_keep_days integer DEFAULT 30)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_abandoned integer;
  v_deleted   integer;
  v_stale     uuid[];
BEGIN
  IF p_keep_days IS NULL OR p_keep_days < 1 THEN
    RAISE EXCEPTION 'master_sheet_prune_bad_days' USING ERRCODE = 'P0001';
  END IF;
  -- READ COMMITTED only, as the claim: the row delete below must take a fresh snapshot after the update's lock wait.
  IF current_setting('transaction_isolation') <> 'read committed' THEN RAISE EXCEPTION 'master_sheet_check_isolation' USING ERRCODE = 'P0001'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('master_sheet_check'));

  WITH stale AS (
    UPDATE public.master_sheet_runs
       SET outcome = 'failed',
           check_outcome = CASE WHEN check_outcome = 'running' THEN 'failed' ELSE check_outcome END,
           finished_at = coalesce(finished_at, now()),
           error = 'The read did not finish and was stopped.',
           error_kind = 'abandoned'
     WHERE outcome = 'running' AND started_at < now() - interval '15 minutes'
    RETURNING id
  )
  SELECT coalesce(array_agg(id), '{}') INTO v_stale FROM stale;
  v_abandoned := cardinality(v_stale);
  DELETE FROM public.master_sheet_rows WHERE run_id = ANY(v_stale); -- its own statement, as in the claim (2b)

  WITH keep AS (
    (SELECT id FROM public.master_sheet_runs WHERE outcome = 'ok' ORDER BY run_seq DESC LIMIT 1)
    UNION
    (SELECT id FROM public.master_sheet_runs WHERE kind = 'check' AND published_at IS NOT NULL ORDER BY run_seq DESC LIMIT 1)
    UNION
    (SELECT run_id FROM public.master_sheet_import_previews WHERE consumed_at IS NULL AND expires_at > now())
  ), del AS (
    DELETE FROM public.master_sheet_runs r
     WHERE r.started_at < now() - make_interval(days => p_keep_days)
       AND NOT EXISTS (SELECT 1 FROM keep k WHERE k.id = r.id)
    RETURNING 1
  )
  SELECT count(*)::integer INTO v_deleted FROM del;

  RETURN jsonb_build_object('deleted', v_deleted, 'abandoned', v_abandoned);
END
$fn$;
COMMENT ON FUNCTION public.prune_master_sheet_runs(integer) IS
  'SECURITY DEFINER on purpose (one transaction under the check lock); service role only. Deletes saved sheet reads older than p_keep_days (keeping the newest ok read, the newest published check and unexpired previews'' runs) and fails reads left running over 15 minutes.';
REVOKE ALL ON FUNCTION public.prune_master_sheet_runs(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prune_master_sheet_runs(integer) TO service_role;
