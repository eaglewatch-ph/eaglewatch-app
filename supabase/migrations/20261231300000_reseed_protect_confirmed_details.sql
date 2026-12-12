-- 20261231300000_reseed_protect_confirmed_details.sql
--
-- The roster import keeps what a guard confirmed in ewiapp (contact number, civil status) and saves the old site's values, per run.
--
-- WHY. The weekly roster import treats the sheet (the old site's export) as the master and overwrites a guard's contact number and civil status
-- every round, including after the guard confirmed fresh values in the Accessibility form. Owner decision 2026-11-23 (option A, sticky): once a
-- guard has confirmed after the day the old site's value last changed, the import leaves ewiapp's value alone, until the old site's value changes
-- again. Street and city are never overwritten on an existing row (unchanged). Every apply also saves the old site's raw cells per run, which the
-- "Old site differences" tab (a later PR) reads.
--
-- RETRY RULES (a failed or interrupted import is re-run; the protection must decide a retry the way the failed chunk decided).
--   Rule 1: an import never goes back to an older sheet. An apply is refused (22023, before anything is written, after the advisory lock) when its export day
--     is older than the export day of ANY run's saved rows, the run's own earlier chunks included, so a run re-dated after it committed a chunk cannot go back (old_site_guard_details; rows exist only for chunks that committed, so an abandoned run
--     that never applied blocks nothing; the first apply after this migration has nothing to compare with). The same day is allowed (a retry of the same sheet,
--     or a second export the same day).
--     Repair, owner's go only, when a bad (wrong or too-new) failed run blocks the right older sheet: as the database owner (service_role holds SELECT only)
--     run  DELETE FROM public.old_site_guard_details WHERE import_run_id = <that run>;  then apply the older sheet. That run's saved cells are lost; the
--     employees keep whatever its chunks wrote.
--   Rule 2: "since" (the export day the old site's value was first seen unchanged) is read from the newest earlier saved row of ANY run, failed or open too:
--     a failed chunk that committed also committed its saved row, and a chunk that never ran left none (the guard falls back to the run before). An apply also
--     reads its own run's earlier chunks. Per field, a cell that cannot be read is skipped and the next older row is used: phone = the cell's FIRST comma segment
--     (the one the parser takes) is not blank and not one of the parser's no-value spellings (digit-free text such as 'unlisted' IS a reading: the parser writes it as typed, and
--     two different texts are different values); civil status = one of the parser's allowed
--     values (single, married, widowed, separated, divorced). A row whose own cell is unreadable carries the since of the last readable row, so A -> 'N/A' -> A
--     and A -> blank -> A do not reset it (this applies to successful runs too). When a later chunk of the same run has no readable cell for a guard, the saved
--     row keeps the earlier chunk's cell and its since.
--   Nothing remembers when a failed chunk wrote: a guard's confirmation protects a value only when it is at or after the Manila midnight that ends the day
--     the old site's value last changed, as the saved rows show. Accepted limits (owner 2026-11-23): a guard who confirms ON the sheet's export day loses to
--     that sheet; when a failed run saw a value different from the one now held (the guard's, say) and the retry sheet carries the older value again, that is a
--     change from the failed row and the sheet wins over a confirmation made before the retry's own day.
--
-- WHAT CHANGES.
--   1. public._reseed_employees_run is re-created as the 20261227100100 statement plus planned hunks (the licence behaviour is kept whole), with two
--      new trailing arguments (p_export_day date, p_import_run_id bigint). The (jsonb, boolean) version is DROPPED first. Protection works by
--      blanking the protected incoming value in _roster_in (matched rows only), so COALESCE(NULL, existing) keeps ewiapp's value and the three
--      UPDATE public.employees blocks and the counters stay byte-identical. The employee row lock the licence body takes right before its blocked
--      list moves UP to the protection block (the counters read the blanked values) and weakens from FOR UPDATE to FOR NO KEY UPDATE: a guard's own
--      insert that references the employee (FOR KEY SHARE) must not queue behind a whole chunk; it still excludes HR edits, the submit RPC and the UPDATEs.
--      An apply now REQUIRES p_export_day and p_import_run_id, an open run whose recorded export day (coalesce(covered_through, run_day)) equals
--      p_export_day, no newer run, and an export day not older than any earlier committed apply (rule 1) (SQLSTATE 22023, before anything is written; an apply first takes an advisory lock, so applies run one at a time). A dry run accepts NULLs: with no export day it protects nothing and
--      returns export_day_missing = true.
--   2. public.submit_accessibility_report is re-created with its ownership read as a row lock (FOR NO KEY UPDATE), SET lock_timeout = '5s', and a
--      server-side recompute of contact_number / civil_status against the locked row, so an import chunk and a guard's submit can never overwrite
--      each other unseen: whichever holds the row commits first, the other then reads the committed result. The recomputed fields are listed in the
--      report by the locked row (not by the form), and a "no changes" report that only the recompute flagged writes only those fields.
--   3. Two service-role-only tables: old_site_guard_details (one row per run per employee, the old site's raw cells and the date each value was first
--      seen unchanged) and old_site_diff_marks (the later PR's "reviewed" ticks), and four IMMUTABLE helpers (the normalisers _old_site_norm_phone,
--      _old_site_norm_civil and the readability tests _old_site_phone_readable, _old_site_civil_readable).
--   4. A BEFORE INSERT OR UPDATE guard on accessibility_reports for signed-in session roles: submitted_at is the server's now() on insert, and
--      submitted_at / employee_id / submitted_by never change on update, and an insert must name the caller's own employee row. The protection treats a report's submitted_at as the guard's confirmation
--      time (reports dated in the future, possible before this guard, are ignored); before this, authenticated held INSERT and UPDATE on those columns
--      (the policies check only submitted_by).
--
--   5. public.begin_roster_import_run() is re-created as the 20261105120000 body plus one statement: it takes the apply-wide advisory lock before it inserts a run, so a newer run
--      cannot open between an apply's last newer-run check and its movement stamps (its comment, signature, owner and ACL are unchanged).
--
-- Unchanged on purpose: the three UPDATE public.employees blocks, every counter, the licence list and bulk grant, SECURITY DEFINER, both SET clauses
-- of the import function (search_path, statement_timeout: hard rule h33), its service-role-only ACL (h28), the signature, owner and ACL of the submit
-- RPC (EXECUTE for authenticated and service_role only), the insert path of the import, and street / city handling.
--
-- HARD PRE-CHECKS on production before applying (owner go; dry run first inside begin; ... rollback;; never supabase db push):
--   select md5(prosrc) from pg_proc where oid = 'public._reseed_employees_run(jsonb, boolean)'::regprocedure;
--   -- must equal 6243f4e530308a7972dad49261d5959f  (the function body of 20261227100100_licence_posting_wired_paths.sql: the text between its opening and closing dollar-quote tags,
--   -- leading and trailing newline included). If production still holds 0d0dc99cbbb08a1049f01016f0a97894 (20261126100000), the licence migrations go
--   -- live first, on their own go. A mismatch = STOP: report it, do not apply.
--   select md5(prosrc) from pg_proc where oid = 'public.submit_accessibility_report(uuid, text, text, text, text, text, text, text, text, text, text, boolean, text[])'::regprocedure;
--   -- must equal 7cab4642c2a087100e619ae42b41db13  (the function body of 20260427070000_self_service_rpcs_for_profile_and_accessibility.sql). A mismatch = STOP.
--   select count(*) from public.accessibility_reports where submitted_at > now();
--   -- the number of future-dated reports this migration pulls back to now() (section 3); normally 0. Report a non-zero count before applying.
-- Verify the effect afterwards: exactly one _reseed_employees_run, the (jsonb, boolean, date, bigint) one, prosecdef true, proconfig
-- {search_path=public, statement_timeout=600s}, proacl exactly postgres + service_role; submit_accessibility_report prosecdef true, proconfig
-- {search_path=public, lock_timeout=5s}, proacl postgres + authenticated + service_role and no PUBLIC / anon entry; select count(*) from
-- public.accessibility_reports where submitted_at > now() returns 0; old_site_guard_details and
-- old_site_diff_marks have relrowsecurity true and a relacl naming only postgres and service_role (SELECT; SELECT, INSERT, UPDATE, DELETE); the
-- accessibility_reports guard trigger exists and is enabled. Reload the PostgREST schema cache after applying.
--
-- ROLLBACK, two modes (owner's go only). Both also re-create the previous begin_roster_import_run: sed -n '171,204p' supabase/migrations/20261105120000_stats_import_files_returns.sql (then its REVOKE / GRANT).
--   (a) Before the first tracked apply (the new tables hold nothing): DROP FUNCTION public._reseed_employees_run(jsonb, boolean, date, bigint);
--       re-create the previous statement (lines 2425-3391 of 20261227100100_licence_posting_wired_paths.sql):
--         sed -n '2425,3391p' supabase/migrations/20261227100100_licence_posting_wired_paths.sql
--       then its ACL (REVOKE ALL ON FUNCTION public._reseed_employees_run(jsonb,boolean) FROM PUBLIC, anon, authenticated, service_role; GRANT EXECUTE ... TO service_role); re-create
--       the previous submit statement (lines 35-111 of 20260427070000_self_service_rpcs_for_profile_and_accessibility.sql):
--         sed -n '35,111p' supabase/migrations/20260427070000_self_service_rpcs_for_profile_and_accessibility.sql
--       and its ACL (REVOKE ALL ... FROM PUBLIC, anon; GRANT EXECUTE ... TO authenticated, service_role); DROP TRIGGER trg_accessibility_reports_confirmation_guard
--       ON public.accessibility_reports; DROP FUNCTION public.accessibility_reports_confirmation_guard(); DROP TABLE public.old_site_diff_marks,
--       public.old_site_guard_details; ALTER TABLE public.accessibility_reports DROP COLUMN submitted_at_repaired; DROP FUNCTION public._old_site_norm_phone(text), public._old_site_norm_civil(text), public._old_site_phone_readable(text), public._old_site_civil_readable(text).
--   (b) After data exists: the same function, submit and ACL steps, but KEEP both tables (they hold the "since" history; the guard trigger may stay or
--       go). In the SAME step revert the dated parser, runner and reseed_round.py checks to their previous commit, before any further import, and verify the
--       old named REST call after a schema-cache reload.

-- ============================================================================================================
-- 1. normalisers (the comparison key of the old site's values; the stored raw cells are never normalised)
-- ============================================================================================================
CREATE OR REPLACE FUNCTION public._old_site_norm_civil(t text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  -- the sheet parser's no-value spellings (clean() in the reseed script) count as empty: a stored 'N/A' and a blank cell are the same old-site state
  -- trimmed with every character Python's str.strip() removes (the sheet parser trims its first segment with it): space, tab, newline, VT, FF, CR, U+001C-U+001F, U+0085, U+00A0,
  -- U+1680, U+2000-U+200A, U+2028, U+2029, U+202F, U+205F, U+3000 (a superset of the placeholder-key trigger's class)
  SELECT CASE WHEN lower(x.v) IN ('', 'none', 'nan', 'n/a', 'na', 'n.a.', '-', '--', '–', '—', '.', 'null', 'unknown') THEN NULL
              ELSE lower(x.v) END
    FROM (SELECT regexp_replace(t, '^[ \t\n\r\f\v\u001c-\u001f\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[ \t\n\r\f\v\u001c-\u001f\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$', '', 'g') AS v) x
$$;

CREATE OR REPLACE FUNCTION public._old_site_norm_phone(t text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  -- the FIRST comma-separated number (as the sheet parser takes it: parse_contact keeps the first comma segment), digits only; +63 / 63 and a bare 9xxxxxxxxx become
  -- 09xxxxxxxxx. A first segment with no digit is the text the parser writes as typed: its key is 'text:' plus the lower-cased text, so two different texts
  -- ('unlisted', 'office only') differ; an empty first segment or a no-value spelling has no key (NULL: the parser takes nothing from the cell).
  SELECT CASE WHEN x.d = '' THEN 'text:' || public._old_site_norm_civil(x.seg)
              WHEN x.d ~ '^63[0-9]{10}$' THEN '0' || substr(x.d, 3)
              WHEN x.d ~ '^9[0-9]{9}$' THEN '0' || x.d
              ELSE x.d END
    FROM (SELECT split_part(t, ',', 1) AS seg, regexp_replace(split_part(t, ',', 1), '[^0-9]', '', 'g') AS d) x
$$;

-- readability of one raw cell, per field: an unreadable cell is no observation of the old site and is skipped when "since" looks back (rule 2)
CREATE OR REPLACE FUNCTION public._old_site_phone_readable(t text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  -- the parser takes something from the cell: its first comma segment is neither empty nor a no-value spelling (the list of _old_site_norm_civil); digit-free text counts, the parser writes it as typed
  SELECT public._old_site_norm_phone(t) IS NOT NULL
$$;

CREATE OR REPLACE FUNCTION public._old_site_civil_readable(t text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  -- the values the sheet parser accepts for civil status (ALLOWED_CIVIL in scripts/reseed_employees_from_xls_2026_11_13.py; a parity test keeps them equal)
  SELECT COALESCE(public._old_site_norm_civil(t) = ANY (ARRAY['single', 'married', 'widowed', 'separated', 'divorced']), false)
$$;

REVOKE ALL ON FUNCTION public._old_site_norm_phone(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._old_site_norm_civil(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._old_site_phone_readable(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._old_site_civil_readable(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._old_site_norm_phone(text) TO service_role;
GRANT EXECUTE ON FUNCTION public._old_site_norm_civil(text) TO service_role;
GRANT EXECUTE ON FUNCTION public._old_site_phone_readable(text) TO service_role;
GRANT EXECUTE ON FUNCTION public._old_site_civil_readable(text) TO service_role;

-- ============================================================================================================
-- 2. tables (service role only: RLS on, no policy, every grant stated)
-- ============================================================================================================
CREATE TABLE IF NOT EXISTS public.old_site_guard_details (
  import_run_id      bigint      NOT NULL REFERENCES public.roster_import_runs(run_id) ON DELETE CASCADE,
  employee_id        uuid        NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  contact_number     text,
  civil_status       text,
  street             text,
  city               text,
  contact_since      date,
  civil_status_since date,
  export_day         date        NOT NULL,
  captured_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (import_run_id, employee_id)
);
CREATE INDEX IF NOT EXISTS old_site_guard_details_employee_run_idx ON public.old_site_guard_details (employee_id, import_run_id DESC);

COMMENT ON TABLE public.old_site_guard_details IS
  'The old site''s raw cells (stripped text) for each guard of each roster import run that applied a chunk (failed or open runs too), written only by _reseed_employees_run on apply; contact_since / civil_status_since = the sheet export day the value was first seen unchanged (read from the newest earlier row of any run whose cell for that field is readable; an unreadable cell carries the since). Service role only.';

ALTER TABLE public.old_site_guard_details ENABLE ROW LEVEL SECURITY;
-- table-grant-ok: old_site_guard_details — written only by the SECURITY DEFINER _reseed_employees_run, read only through service_role; no policy and no session grant on purpose (raw contact numbers).
REVOKE ALL ON public.old_site_guard_details FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.old_site_guard_details TO service_role;

CREATE TABLE IF NOT EXISTS public.old_site_diff_marks (
  employee_id uuid        PRIMARY KEY REFERENCES public.employees(id) ON DELETE CASCADE,
  export_day  date        NOT NULL,
  marked_by   uuid        REFERENCES public.profiles(id) ON DELETE SET NULL,
  marked_at   timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.old_site_diff_marks IS
  'A reviewer''s "checked" tick per guard for the old-site differences list; marked_by is cleared when the staff account is deleted, the tick stays. Written by server actions through service_role only.';

ALTER TABLE public.old_site_diff_marks ENABLE ROW LEVEL SECURITY;
-- table-grant-ok: old_site_diff_marks — written and read only by server code through service_role; no policy and no session grant on purpose.
REVOKE ALL ON public.old_site_diff_marks FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.old_site_diff_marks TO service_role;

-- ============================================================================================================
-- 3. accessibility_reports: a signed-in session cannot choose a report's time, owner or employee
-- ============================================================================================================
-- Before this, authenticated held INSERT/UPDATE on every column and the policies check only submitted_by = auth.uid(), so a session could write a report
-- with any submitted_at (and name another employee). The import reads submitted_at as the guard's confirmation time. Only a session
-- role (current_setting('role') authenticated or anon) is restricted: service_role, migrations and the table owner pass untouched; the admin edit action never
-- changes these three columns.
-- The insert path also takes the employee row lock (FOR NO KEY UPDATE, the submit RPC's and the import's), so a guard's direct insert cannot commit between an import chunk's
-- confirmation read and its employee write: it waits for the chunk (lock_timeout 5 s, like the submit RPC) and the next import sees it. A guard has no UPDATE policy on employees,
-- so the lock is taken as the function's owner (SECURITY DEFINER); the session roles are therefore recognised by the role setting (current_setting('role')), not by current_user.
-- A report dated in the future (a session could write one before this guard existed) is pulled back to now(), so it cannot start counting as a guard's
-- confirmation on the day its recorded date arrives; the guard could have made the same report by submitting the form today. A no-op when none exist.
-- The pulled-back time is kept for display only: the row is flagged submitted_at_repaired and the import never counts it as a confirmation, now or later.
-- The pull-back runs AFTER the trigger below is installed: CREATE TRIGGER takes SHARE ROW EXCLUSIVE, which waits for every open insert to commit, and the
-- trigger then stamps every later session insert with now(), so no future-dated report can slip in between the scan and the guard. The migration role
-- passes the guard untouched.
-- submitted_at_repaired: set only by the pull-back below; a repaired report is never a confirmation (its now() is not a moment the guard confirmed anything).
-- Session roles cannot set or change it: the trigger below forces it to false on insert and keeps OLD on update (the table-level session grants stay as they are).
ALTER TABLE public.accessibility_reports ADD COLUMN IF NOT EXISTS submitted_at_repaired boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION public.accessibility_reports_confirmation_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
BEGIN
  IF current_setting('role') NOT IN ('authenticated', 'anon') THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    -- a session may file a report only for its own employee row (user_id or linked_user_ids), as the submit RPC checks; the read is the row lock
    PERFORM 1 FROM public.employees e
      WHERE e.id = NEW.employee_id
        AND (e.user_id = auth.uid() OR auth.uid() = ANY (COALESCE(e.linked_user_ids, '{}'::uuid[])))
        FOR NO KEY UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Not authorized for this employee' USING ERRCODE = '42501';
    END IF;
    NEW.submitted_at := now();
    NEW.submitted_at_repaired := false;
    RETURN NEW;
  END IF;
  NEW.submitted_at := OLD.submitted_at;
  NEW.employee_id  := OLD.employee_id;
  NEW.submitted_by := OLD.submitted_by;
  NEW.submitted_at_repaired := OLD.submitted_at_repaired;
  RETURN NEW;
END
$$;

-- Trigger functions need no EXECUTE for callers; born-closed convention all the same.
REVOKE ALL ON FUNCTION public.accessibility_reports_confirmation_guard() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.accessibility_reports_confirmation_guard() TO service_role;

DROP TRIGGER IF EXISTS trg_accessibility_reports_confirmation_guard ON public.accessibility_reports;
CREATE TRIGGER trg_accessibility_reports_confirmation_guard
  BEFORE INSERT OR UPDATE ON public.accessibility_reports
  FOR EACH ROW EXECUTE FUNCTION public.accessibility_reports_confirmation_guard();

-- replay-ok: a single UPDATE (not a DO block, no RAISE); it matches nothing on an empty from-zero replay and names no production row.
UPDATE public.accessibility_reports SET submitted_at = clock_timestamp(), submitted_at_repaired = true WHERE submitted_at > clock_timestamp();

-- A future-dated report also stamped profiles.last_accessibility_at (the insert trigger raises it, raise-only), so the guard's accounts passed the 15-day accessibility gate
-- until that date. Re-derive the stamp of every profile now in the future from the surviving reports, exactly as recompute_last_accessibility_on_delete() does (newest report
-- across every employee row the profile is linked to; NULL when none survives: the gate is imposed again). A no-op when no profile holds a future stamp.
-- replay-ok: a single UPDATE (not a DO block, no RAISE); it matches nothing on an empty from-zero replay and names no production row.
UPDATE public.profiles p SET last_accessibility_at = (SELECT max(ar.submitted_at) FROM public.accessibility_reports ar JOIN public.employees e ON e.id = ar.employee_id WHERE e.user_id = p.id OR p.id = ANY (COALESCE(e.linked_user_ids, '{}'))) WHERE p.last_accessibility_at > clock_timestamp();

-- ============================================================================================================
-- 4. the roster import function (20261227100100_licence_posting_wired_paths.sql statement + hunks)
-- ============================================================================================================
DROP FUNCTION public._reseed_employees_run(jsonb, boolean);

CREATE OR REPLACE FUNCTION public._reseed_employees_run(payload jsonb, p_apply boolean DEFAULT false, p_export_day date DEFAULT NULL, p_import_run_id bigint DEFAULT NULL)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
 SET statement_timeout TO '600s'
AS $function$
DECLARE
  v_direct    int := 0;
  v_prev      int := 0;
  v_name      int := 0;
  v_inserted  int := 0;
  v_changes   jsonb := '{}'::jsonb;
  v_status_tr jsonb := '[]'::jsonb;
  v_samp_stat jsonb := '[]'::jsonb;
  v_samp_det  jsonb := '[]'::jsonb;
  v_code_supp int := 0;
  v_samp_code jsonb := '[]'::jsonb;
  v_samp_exit jsonb := '[]'::jsonb;
  v_exit_ins  int := 0;
  v_post      jsonb := null;
  v_terminal  text[] := ARRAY['resigned','dismissed','backout','awol_permanent','deceased'];
  -- prior-code marker bookkeeping (see header)
  v_marker_ins int := 0;
  v_resyncs    int := 0;
  v_lost       int := 0;
  -- movement filing (2026-08-12 root-cause fix — see header)
  v_system_actor uuid   := '00000000-0000-0000-0000-0000000005a5';
  v_run_date     date   := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_out_statuses text[] := ARRAY[
    'on_sick_leave','on_emergency_leave','on_vacation_leave','on_educational_leave',
    'on_paternity_leave','on_maternity_leave','on_201_completion_leave','on_training_leave',
    'suspended','under_investigation','awol_unverified','awol_confirmed','awol_notice_sent'];
  v_mv_would   int   := 0;
  v_mv_filed   int   := 0;
  v_mv_no_det  int   := 0;
  v_mv_dup     int   := 0;
  v_samp_mv    jsonb := '[]'::jsonb;
  -- AWOL-date dating (20261103140100): the AWOL out-statuses whose movement may be dated by the
  -- sheet's AWOL Date, and the counters for how many were (would be) filed that way.
  v_awol_statuses text[] := ARRAY['awol_unverified','awol_confirmed','awol_notice_sent'];
  v_mv_awol_would int := 0;
  v_mv_awol_dated int := 0;
  -- Return filing (20261105120100): the guards the sheet moves OFF an out-status back to duty. Counters, samples, and the loop record.
  v_ret_would  int   := 0;
  v_ret_no_det int   := 0;
  v_ret_filed  int   := 0;
  v_samp_ret   jsonb := '[]'::jsonb;
  v_ret        record;
  -- Import stamp (20261108120100): one moment taken AFTER the employees UPDATEs hold their row locks (apply only); see the
  -- block before "File the movements".
  v_flip_at    timestamptz;
  -- expired-licence duty block (plan 2026-11-17): every in-scope person this run puts on a posted status whose licence is expired / missing, COMPLETE (no cap)
  v_lic_blocked jsonb := '[]'::jsonb;
  v_lic_total   int := 0;
  -- confirmed-details protection: what the old site said last time, and which incoming values stay out of the UPDATEs
  v_prot       jsonb := '{}'::jsonb;
  v_samp_prot  jsonb := '[]'::jsonb;
  v_conf       jsonb := '{}'::jsonb;
  v_samp_conf  jsonb := '[]'::jsonb;
  v_run_export date;
  v_last_export date;
BEGIN
  -- ── apply preconditions (an apply is tracked, dated and ordered; refused BEFORE anything is written) ──────────────────
  IF p_apply THEN
    -- FIRST statement: one apply at a time. Only matched employees are row-locked below, so two overlapping runs could both insert the same unmatched new
    -- guard (the unique guard-code index ignores NULL codes). Taken before the newer-run check and before _roster_in is matched, so a newer run's chunk
    -- waits for the older chunk to commit and then matches against the rows it inserted. A dry run takes no lock. The key is hashtext of one fixed name,
    -- as the repo's other advisory locks are keyed.
    PERFORM pg_advisory_xact_lock(hashtext('roster_import_apply'));
    IF p_export_day IS NULL THEN
      RAISE EXCEPTION 'roster import apply needs the sheet export day (p_export_day)' USING ERRCODE = '22023';
    END IF;
    IF p_import_run_id IS NULL THEN
      RAISE EXCEPTION 'roster import apply needs the import run id (p_import_run_id)' USING ERRCODE = '22023';
    END IF;
    -- the run row is share-locked until this chunk commits: finish_roster_import_run waits for the chunk, never the reverse
    SELECT COALESCE(r.covered_through, r.run_day) INTO v_run_export
      FROM public.roster_import_runs r
     WHERE r.run_id = p_import_run_id AND r.finished_at IS NULL
       FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'roster import run % does not exist or is already finished', p_import_run_id USING ERRCODE = '22023';
    END IF;
    IF v_run_export IS DISTINCT FROM p_export_day THEN
      RAISE EXCEPTION 'roster import run % records export day %, not %', p_import_run_id, v_run_export, p_export_day USING ERRCODE = '22023';
    END IF;
    IF EXISTS (SELECT 1 FROM public.roster_import_runs r WHERE r.run_id > p_import_run_id) THEN
      RAISE EXCEPTION 'roster import run % is not the newest run: a newer run exists', p_import_run_id USING ERRCODE = '22023';
    END IF;
    -- rule 1 (see the header): never back to an older sheet than an earlier committed apply. Rows exist only for chunks that committed; the lock above keeps
    -- another apply from committing one while this reads. The caller's own earlier chunks count too: set_roster_import_export_day may re-date an open run after
    -- it committed a chunk, and its own newer rows must not be overwritten by an older sheet. No earlier rows (the first apply, or only abandoned runs) = no restriction.
    SELECT max(g.export_day) INTO v_last_export FROM public.old_site_guard_details g;
    IF p_export_day < v_last_export THEN
      RAISE EXCEPTION 'roster import apply refused: export day % is older than export day % of an earlier run that already committed', p_export_day, v_last_export USING ERRCODE = '22023';
    END IF;
  END IF;

  CREATE TEMP TABLE _roster_in (
    row_id              serial PRIMARY KEY,
    name                text,
    guard_code          text,
    prev_codes          text[] NOT NULL DEFAULT '{}',
    status              text,
    birth_date          date,
    height_feet         int,
    height_inches       int,
    gender              text,
    civil_status        text,
    religion            text,
    educational_attainment text,
    contact_number      text,
    email               text,
    street              text,
    city                text,
    date_hired          date,
    sss_number          text,
    bir_tin             text,
    philhealth_prn      text,
    atm_number          text,
    net_worth           numeric,
    detachment_id       uuid,
    date_resigned       date,
    date_dismissed      date,
    date_backed_out     date,
    awol_date           date,
    matched_employee_id uuid,
    match_via           text,
    -- The employee's previous_guard_codes as they stood BEFORE this run, the
    -- code the prev_code branch is about to rename away, and (apply only) the
    -- id of the employee this row INSERTed. All three feed the marker set.
    prev_before          text[] NOT NULL DEFAULT '{}',
    superseded_code      text,
    inserted_employee_id uuid,
    -- the old site's raw cells (stripped text only), the date each value was first seen unchanged, and the protection decision
    os_contact           text,
    os_civil             text,
    os_street            text,
    os_city              text,
    contact_since        date,
    civil_since          date,
    contact_protected    boolean NOT NULL DEFAULT false,
    civil_protected      boolean NOT NULL DEFAULT false,
    os_conflict          boolean NOT NULL DEFAULT false
  ) ON COMMIT DROP;

  -- One row per (employee, code) that must end this run visible in the array.
  CREATE TEMP TABLE _prior_code_desired (
    employee_id uuid,
    row_id      int,
    code        text
  ) ON COMMIT DROP;

  -- One row per guard whose sheet status moves them ONTO an out-guard status
  -- (movement filing, see header). Populated BEFORE the apply UPDATEs so
  -- old_status/old_det are the real pre-run values.
  CREATE TEMP TABLE _movement_targets (
    employee_id uuid PRIMARY KEY,
    new_status  text NOT NULL,
    old_status  text,
    old_det     uuid,
    new_det     uuid,
    -- the movement's effective_date: the sheet's AWOL Date when it is trustworthy
    -- (dated = true, AWOL out-statuses only), else the run date. Decided ONCE here, before the
    -- apply UPDATEs, so dry run, apply and the same-day duplicate check all use the same date.
    eff_date    date NOT NULL,
    dated       boolean NOT NULL DEFAULT false
  ) ON COMMIT DROP;

  -- One row per matched guard whose sheet status moves them OFF an out-guard status back to duty (on_duty / borrowed),
  -- the pair statistics arm D used to infer. Populated in the report section, before the apply UPDATEs, so old_status/old_det
  -- are the real pre-run values. It feeds the dry-run counters and samples and the prior_detachment_id of a filed return;
  -- the apply itself files from the status flips that actually happened (see "Return filing" below), never from this table.
  CREATE TEMP TABLE _return_targets (
    employee_id uuid PRIMARY KEY,
    old_status  text NOT NULL,
    new_status  text NOT NULL,
    old_det     uuid,
    new_det     uuid
  ) ON COMMIT DROP;

  INSERT INTO _roster_in (
    name, guard_code, prev_codes, status, birth_date, height_feet, height_inches,
    gender, civil_status, religion, educational_attainment, contact_number, email,
    street, city, date_hired, sss_number, bir_tin, philhealth_prn, atm_number,
    net_worth, detachment_id, date_resigned, date_dismissed, date_backed_out, awol_date,
    os_contact, os_civil, os_street, os_city
  )
  SELECT
    NULLIF(r->>'name',''),
    NULLIF(r->>'guard_code',''),
    COALESCE(ARRAY(SELECT jsonb_array_elements_text(r->'prev_codes')), '{}')::text[],
    NULLIF(r->>'status',''),
    NULLIF(r->>'birth_date','')::date,
    NULLIF(r->>'height_feet','')::int,
    NULLIF(r->>'height_inches','')::int,
    NULLIF(r->>'gender',''),
    NULLIF(r->>'civil_status',''),
    NULLIF(r->>'religion',''),
    NULLIF(r->>'educational_attainment',''),
    NULLIF(r->>'contact_number',''),
    NULLIF(r->>'email',''),
    NULLIF(r->>'street',''),
    NULLIF(r->>'city',''),
    NULLIF(r->>'date_hired','')::date,
    NULLIF(r->>'sss_number',''),
    NULLIF(r->>'bir_tin',''),
    NULLIF(r->>'philhealth_prn',''),
    NULLIF(r->>'atm_number',''),
    NULLIF(r->>'net_worth','')::numeric,
    NULLIF(r->>'detachment_id','')::uuid,
    NULLIF(r->>'date_resigned','')::date,
    NULLIF(r->>'date_dismissed','')::date,
    NULLIF(r->>'date_backed_out','')::date,
    NULLIF(r->>'awol_date','')::date,
    NULLIF(r->>'old_site_contact',''),
    NULLIF(r->>'old_site_civil_status',''),
    NULLIF(r->>'old_site_street',''),
    NULLIF(r->>'old_site_city','')
  FROM jsonb_array_elements(payload) r;

  UPDATE _roster_in i SET matched_employee_id = e.id, match_via = 'direct'
  FROM public.employees e
  WHERE i.guard_code IS NOT NULL AND e.guard_code = i.guard_code;

  UPDATE _roster_in i SET matched_employee_id = sub.eid, match_via = 'prev_code'
  FROM (
    SELECT DISTINCT ON (i2.row_id) i2.row_id, e.id AS eid
    FROM _roster_in i2
    JOIN public.employees e ON e.guard_code = ANY(i2.prev_codes)
    WHERE i2.matched_employee_id IS NULL
      AND i2.guard_code IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM public.employees e2 WHERE e2.guard_code = i2.guard_code)
    ORDER BY i2.row_id, e.guard_code DESC
  ) sub
  WHERE i.row_id = sub.row_id;

  UPDATE _roster_in i SET matched_employee_id = sub.eid, match_via = 'name'
  FROM (
    SELECT DISTINCT ON (i2.row_id) i2.row_id, e.id AS eid
    FROM _roster_in i2
    JOIN public.employees e ON lower(trim(e.full_name)) = lower(trim(i2.name))
    WHERE i2.matched_employee_id IS NULL
      AND i2.name IS NOT NULL
      -- an OPEN DMC placeholder (is_placeholder, no guard code) is never matched by name: its id can be claimed later for another person, so the sheet's personal
      -- fields must not land on it. One that was given a guard code is a real guard (the claim can never reuse it) and matches like any other.
      AND NOT (e.is_placeholder AND e.guard_code IS NULL)
      AND (
        i2.guard_code IS NULL
        OR NOT EXISTS (SELECT 1 FROM public.employees e2 WHERE e2.guard_code = i2.guard_code)
      )
    ORDER BY i2.row_id, e.created_at ASC
  ) sub
  WHERE i.row_id = sub.row_id;

  UPDATE _roster_in i SET email = NULL
  WHERE i.email IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public.employees e
      WHERE e.email = i.email
        AND (i.matched_employee_id IS NULL OR e.id <> i.matched_employee_id)
    );

  UPDATE _roster_in i SET email = NULL
  WHERE i.email IS NOT NULL
    AND i.row_id > (
      SELECT MIN(i2.row_id) FROM _roster_in i2 WHERE i2.email = i.email
    );

  -- ── confirmed-details protection (contact number, civil status) ───────────────────────────────────────────────────────
  -- on apply the matched employee rows are locked FIRST (id order, like every other multi-row employee writer): the protection decision below, the
  -- licence list further down and the UPDATEs then all read the rows as they are NOW, so a guard's report or an HR edit that committed while this
  -- waited is seen, never overwritten unseen. FOR NO KEY UPDATE, not FOR UPDATE: a guard's own insert that references the employee (FOR KEY SHARE)
  -- must not queue behind a whole chunk. It still excludes the submit RPC, HR edits and the UPDATEs below.
  IF p_apply THEN
    PERFORM 1 FROM public.employees e
     WHERE e.id IN (SELECT i.matched_employee_id FROM _roster_in i WHERE i.matched_employee_id IS NOT NULL)
     ORDER BY e.id FOR NO KEY UPDATE;
    -- the wait above may have let a newer run open and commit its chunk for these guards: look again now, so this older sheet never overwrites it
    IF EXISTS (SELECT 1 FROM public.roster_import_runs r WHERE r.run_id > p_import_run_id) THEN
      RAISE EXCEPTION 'roster import run % is not the newest run: a newer run exists', p_import_run_id USING ERRCODE = '22023';
    END IF;
    -- the same wait may also have let a concurrent edit clear a coded placeholder's guard code after the match (any kind) saw it: a matched employee that is now an
    -- OPEN placeholder means this chunk's matching is stale, so it stops before anything is written; a re-run matches from a fresh snapshot (a direct or prev_code
    -- match needs a code, and silently dropping a name match could hide a same-name regular employee and insert a duplicate)
    IF EXISTS (SELECT 1 FROM _roster_in i JOIN public.employees e ON e.id = i.matched_employee_id
                WHERE e.is_placeholder AND e.guard_code IS NULL) THEN
      RAISE EXCEPTION 'roster import: an employee became an open placeholder while this chunk waited for its lock; re-run this chunk' USING ERRCODE = '22023';
    END IF;
  END IF;

  -- duplicate rows for one employee whose old-site cells disagree (in this chunk, or with the run's own earlier chunk): reported only; every row is still decided on its own below
  UPDATE _roster_in i SET os_conflict = true
   WHERE i.matched_employee_id IN (
     SELECT i2.matched_employee_id FROM _roster_in i2
      WHERE i2.matched_employee_id IS NOT NULL
      GROUP BY i2.matched_employee_id
     HAVING count(DISTINCT (i2.os_contact, i2.os_civil, i2.os_street, i2.os_city)::text) > 1)
      -- ... or whose raw cells differ from what an earlier chunk of THIS run saved for the guard (a pair split across chunks)
      OR (p_apply AND EXISTS (SELECT 1 FROM public.old_site_guard_details s
                               WHERE s.import_run_id = p_import_run_id AND s.employee_id = i.matched_employee_id
                                 AND (s.contact_number, s.civil_status, s.street, s.city) IS DISTINCT FROM (i.os_contact, i.os_civil, i.os_street, i.os_city)));

  IF p_export_day IS NOT NULL THEN
    -- since = the day the old site's value last CHANGED, as far as the saved rows show (rule 2 of the header): per field, the newest earlier row of ANY run
    -- (an apply also sees its own run's earlier chunks, so `<=`; a dry run has no run id and reads every run: the same previous state its apply sees) whose cell
    -- is readable, compared normalised (the phone's format may differ between rounds). A row whose own cell is unreadable keeps the since of that last readable
    -- row (no readable row: its own day). A guard whose readable cells for a field DISAGREE inside this chunk gets the export day for every such row (the value
    -- changed within the sheet): the same rows split over two chunks end the same way, where the later chunk's cell differs from the earlier chunk's saved one.
    UPDATE _roster_in i SET
      contact_since = CASE WHEN public._old_site_phone_readable(i.os_contact)
                           THEN CASE WHEN EXISTS (SELECT 1 FROM _roster_in j
                                                   WHERE j.matched_employee_id = i.matched_employee_id AND public._old_site_phone_readable(j.os_contact)
                                                     AND public._old_site_norm_phone(j.os_contact) IS DISTINCT FROM public._old_site_norm_phone(i.os_contact))
                                     THEN p_export_day
                                     WHEN pc.import_run_id IS NOT NULL
                                      AND public._old_site_norm_phone(pc.contact_number) IS NOT DISTINCT FROM public._old_site_norm_phone(i.os_contact)
                                     THEN pc.contact_since ELSE p_export_day END
                           ELSE COALESCE(pc.contact_since, p_export_day) END,
      civil_since   = CASE WHEN public._old_site_civil_readable(i.os_civil)
                           THEN CASE WHEN EXISTS (SELECT 1 FROM _roster_in j
                                                   WHERE j.matched_employee_id = i.matched_employee_id AND public._old_site_civil_readable(j.os_civil)
                                                     AND public._old_site_norm_civil(j.os_civil) IS DISTINCT FROM public._old_site_norm_civil(i.os_civil))
                                     THEN p_export_day
                                     WHEN pv.import_run_id IS NOT NULL
                                      AND public._old_site_norm_civil(pv.civil_status) IS NOT DISTINCT FROM public._old_site_norm_civil(i.os_civil)
                                     THEN pv.civil_status_since ELSE p_export_day END
                           ELSE COALESCE(pv.civil_status_since, p_export_day) END
    FROM public.employees e
    LEFT JOIN LATERAL (
      SELECT s.import_run_id, s.contact_number, s.contact_since
        FROM public.old_site_guard_details s
       WHERE s.employee_id = e.id
         AND (p_import_run_id IS NULL OR s.import_run_id <= p_import_run_id)
         AND public._old_site_phone_readable(s.contact_number)
       ORDER BY s.import_run_id DESC
       LIMIT 1
    ) pc ON true
    LEFT JOIN LATERAL (
      SELECT s.import_run_id, s.civil_status, s.civil_status_since
        FROM public.old_site_guard_details s
       WHERE s.employee_id = e.id
         AND (p_import_run_id IS NULL OR s.import_run_id <= p_import_run_id)
         AND public._old_site_civil_readable(s.civil_status)
       ORDER BY s.import_run_id DESC
       LIMIT 1
    ) pv ON true
    WHERE e.id = i.matched_employee_id;

    -- protected = a value ewiapp holds that the sheet would replace with a DIFFERENT one, confirmed by the guard's own account(s) at or after the
    -- Manila midnight that ends the day the old site's value was first seen. The report's own words do not matter, a "no changes" report counts, and
    -- nothing is written back from a report: ewiapp's CURRENT value stays (a later HR edit therefore stays too).
    -- The guard's latest qualifying report: own account, dated now or earlier, not repaired by the pull-back above; the order is total (time, then id).
    -- The future test uses clock_timestamp(), never now(), so a report that committed while this chunk waited for the row lock still counts.
    -- Same first number, but ewiapp holds more (a second number the guard typed) and the guard's confirmation qualifies: the sheet's single number would
    -- delete it, so the incoming value is blanked (ewiapp's text stays) without counting as protected.
    UPDATE _roster_in i SET
      contact_protected = (i.contact_number IS NOT NULL
                           AND NULLIF(btrim(e.contact_number), '') IS NOT NULL
                           AND public._old_site_norm_phone(i.contact_number) IS DISTINCT FROM public._old_site_norm_phone(e.contact_number)
                           AND c.last_at IS NOT NULL
                           AND c.last_at >= (i.contact_since + 1)::timestamp AT TIME ZONE 'Asia/Manila'),
      civil_protected   = (i.civil_status IS NOT NULL
                           AND NULLIF(btrim(e.civil_status), '') IS NOT NULL
                           AND public._old_site_norm_civil(i.civil_status) IS DISTINCT FROM public._old_site_norm_civil(e.civil_status)
                           AND c.last_at IS NOT NULL
                           AND c.last_at >= (i.civil_since + 1)::timestamp AT TIME ZONE 'Asia/Manila'),
      contact_number    = CASE WHEN i.contact_number IS NOT NULL
                                AND e.contact_number ~ ',[^0-9]*[0-9]'
                                AND public._old_site_norm_phone(i.contact_number) IS NOT DISTINCT FROM public._old_site_norm_phone(e.contact_number)
                                AND c.last_at IS NOT NULL
                                AND c.last_at >= (i.contact_since + 1)::timestamp AT TIME ZONE 'Asia/Manila'
                           THEN NULL ELSE i.contact_number END
    FROM public.employees e
    LEFT JOIN LATERAL (
      SELECT ar.submitted_at AS last_at
        FROM public.accessibility_reports ar
       WHERE ar.employee_id = e.id
         AND ar.submitted_at <= clock_timestamp()
         AND NOT ar.submitted_at_repaired
         AND (ar.submitted_by = e.user_id OR ar.submitted_by = ANY (COALESCE(e.linked_user_ids, '{}'::uuid[])))
       ORDER BY ar.submitted_at DESC, ar.id DESC
       LIMIT 1
    ) c ON true
    WHERE e.id = i.matched_employee_id;

    -- COALESCE(NULL, existing) in the UPDATE blocks below then keeps ewiapp's value; matched rows only, so the insert path is untouched
    UPDATE _roster_in i SET
      contact_number = CASE WHEN i.contact_protected THEN NULL ELSE i.contact_number END,
      civil_status   = CASE WHEN i.civil_protected   THEN NULL ELSE i.civil_status   END
    WHERE i.contact_protected OR i.civil_protected;

    -- rows that resolve to one employee write ONE value per field: the one the snapshot below keeps (the last row whose cell is readable, the highest row_id when none
    -- is), after the protection above. The UPDATE blocks below run per match type and read an arbitrary row of a duplicate pair, so without this the employee could
    -- end on another row's number than the snapshot records, and differently from the same rows split over two chunks.
    UPDATE _roster_in i SET contact_number = w.contact_number, civil_status = v.civil_status
      FROM (SELECT DISTINCT ON (j.matched_employee_id) j.matched_employee_id AS emp, j.contact_number
              FROM _roster_in j WHERE j.matched_employee_id IS NOT NULL
             ORDER BY j.matched_employee_id, public._old_site_phone_readable(j.os_contact) DESC, j.row_id DESC) w,
           (SELECT DISTINCT ON (j.matched_employee_id) j.matched_employee_id AS emp, j.civil_status
              FROM _roster_in j WHERE j.matched_employee_id IS NOT NULL
             ORDER BY j.matched_employee_id, public._old_site_civil_readable(j.os_civil) DESC, j.row_id DESC) v
     WHERE i.matched_employee_id = w.emp AND w.emp = v.emp
       AND (i.contact_number, i.civil_status) IS DISTINCT FROM (w.contact_number, v.civil_status);
  END IF;

  SELECT jsonb_build_object(
           'contact_number', count(*) FILTER (WHERE i.contact_protected),
           'civil_status',   count(*) FILTER (WHERE i.civil_protected),
           'guards',         count(DISTINCT i.matched_employee_id) FILTER (WHERE i.contact_protected OR i.civil_protected)),
         jsonb_build_object('employees', count(DISTINCT i.matched_employee_id) FILTER (WHERE i.os_conflict))
    INTO v_prot, v_conf
    FROM _roster_in i;

  SELECT COALESCE(jsonb_agg(t ORDER BY t->>'guard_code'), '[]'::jsonb) INTO v_samp_prot
    FROM (
      SELECT jsonb_build_object('guard_code', e.guard_code,
                                'fields', to_jsonb(array_remove(ARRAY[CASE WHEN bool_or(i.contact_protected) THEN 'contact_number' END,
                                                                     CASE WHEN bool_or(i.civil_protected) THEN 'civil_status' END], NULL))) AS t
        FROM _roster_in i
        JOIN public.employees e ON e.id = i.matched_employee_id
       GROUP BY e.id, e.guard_code
      HAVING bool_or(i.contact_protected) OR bool_or(i.civil_protected)
       ORDER BY e.guard_code
       LIMIT 12
    ) s;

  SELECT COALESCE(jsonb_agg(g ORDER BY g), '[]'::jsonb) INTO v_samp_conf
    FROM (
      SELECT DISTINCT to_jsonb(e.guard_code) AS g
        FROM _roster_in i
        JOIN public.employees e ON e.id = i.matched_employee_id
       WHERE i.os_conflict
       ORDER BY 1
       LIMIT 12
    ) s;

  -- ── prior-code markers: snapshot ──────────────────────────────────────────
  -- Must run BEFORE the apply block, which mutates both of the things captured
  -- here (previous_guard_codes on every branch, guard_code on prev_code).
  UPDATE _roster_in i SET
    prev_before     = COALESCE(e.previous_guard_codes, '{}'),
    superseded_code = CASE WHEN i.match_via = 'prev_code'
                            AND e.guard_code IS NOT NULL
                            AND e.guard_code <> i.guard_code
                           THEN e.guard_code END
  FROM public.employees e
  WHERE e.id = i.matched_employee_id;

  -- Desired set, matched rows: pre-run array ∪ sheet prev_codes ∪ the
  -- superseded code, minus the code the employee will END the run with, minus
  -- codes that already have a backing closed episode (same guard as
  -- 20260728010600). Note the final-code test mirrors the apply UPDATEs: the
  -- prev_code branch ends on i.guard_code, every other branch keeps e.guard_code
  -- (name-matched rows deliberately do NOT adopt the sheet code — invariant #16).
  INSERT INTO _prior_code_desired (employee_id, row_id, code)
  SELECT DISTINCT i.matched_employee_id, i.row_id, c.code
  FROM _roster_in i
  JOIN public.employees e ON e.id = i.matched_employee_id
  CROSS JOIN LATERAL unnest(
    i.prev_before
    || COALESCE(i.prev_codes, '{}'::text[])
    || CASE WHEN i.superseded_code IS NOT NULL THEN ARRAY[i.superseded_code] ELSE '{}'::text[] END
  ) AS c(code)
  WHERE c.code IS NOT NULL AND c.code <> ''
    AND c.code <> CASE WHEN i.match_via = 'prev_code' THEN i.guard_code
                       ELSE COALESCE(e.guard_code, '') END
    AND NOT EXISTS (
      SELECT 1 FROM public.employee_employment_episodes ep
      WHERE ep.employee_id = i.matched_employee_id
        AND ep.guard_code = c.code
        AND ep.exit_reason IS NOT NULL);

  -- Desired set, rows about to be INSERTed: the employee id is unknown until
  -- apply (resolved below), and a brand-new employee has no closed episodes, so
  -- every non-empty prev_code needs a marker. Without one, _episode_open_on_insert
  -- wipes the array inside the INSERT itself.
  INSERT INTO _prior_code_desired (employee_id, row_id, code)
  SELECT DISTINCT NULL::uuid, i.row_id, c.code
  FROM _roster_in i
  CROSS JOIN LATERAL unnest(COALESCE(i.prev_codes, '{}'::text[])) AS c(code)
  WHERE i.matched_employee_id IS NULL
    AND (i.guard_code IS NOT NULL OR i.name IS NOT NULL)
    AND c.code IS NOT NULL AND c.code <> ''
    AND c.code IS DISTINCT FROM i.guard_code;

  -- Prospective count; replaced with the real ROW_COUNT on apply.
  SELECT count(*) INTO v_marker_ins
  FROM (
    SELECT DISTINCT COALESCE(employee_id::text, 'row:' || row_id) AS k, code
    FROM _prior_code_desired
  ) m;

  SELECT
    COUNT(*) FILTER (WHERE match_via = 'direct'),
    COUNT(*) FILTER (WHERE match_via = 'prev_code'),
    COUNT(*) FILTER (WHERE match_via = 'name'),
    COUNT(*) FILTER (WHERE matched_employee_id IS NULL
                     AND (guard_code IS NOT NULL OR name IS NOT NULL))
  INTO v_direct, v_prev, v_name, v_inserted
  FROM _roster_in;

  SELECT jsonb_build_object(
    'matched',          count(*),
    'status',           count(*) FILTER (WHERE i.status IS NOT NULL AND i.status IS DISTINCT FROM e.status),
    'detachment',       count(*) FILTER (WHERE i.detachment_id IS NOT NULL AND i.detachment_id IS DISTINCT FROM e.detachment_id
                                             AND COALESCE(i.status, e.status) <> ALL (v_terminal)),
    'detach_newly_set', count(*) FILTER (WHERE i.detachment_id IS NOT NULL AND e.detachment_id IS NULL
                                             AND COALESCE(i.status, e.status) <> ALL (v_terminal)),
    'detach_moved',     count(*) FILTER (WHERE i.detachment_id IS NOT NULL AND e.detachment_id IS NOT NULL AND i.detachment_id <> e.detachment_id
                                             AND COALESCE(i.status, e.status) <> ALL (v_terminal)),
    'gender',           count(*) FILTER (WHERE i.gender IS NOT NULL AND i.gender IS DISTINCT FROM e.gender),
    'civil_status',     count(*) FILTER (WHERE i.civil_status IS NOT NULL AND i.civil_status IS DISTINCT FROM e.civil_status),
    'religion',         count(*) FILTER (WHERE i.religion IS NOT NULL AND i.religion IS DISTINCT FROM e.religion),
    'birth_date',       count(*) FILTER (WHERE i.birth_date IS NOT NULL AND i.birth_date IS DISTINCT FROM e.birth_date),
    'educational_attainment', count(*) FILTER (WHERE i.educational_attainment IS NOT NULL AND i.educational_attainment IS DISTINCT FROM e.educational_attainment),
    'contact_number',   count(*) FILTER (WHERE i.contact_number IS NOT NULL AND i.contact_number IS DISTINCT FROM e.contact_number),
    'email',            count(*) FILTER (WHERE i.email IS NOT NULL AND i.email IS DISTINCT FROM e.email),
    'sss_number',       count(*) FILTER (WHERE i.sss_number IS NOT NULL AND i.sss_number IS DISTINCT FROM e.sss_number),
    'bir_tin',          count(*) FILTER (WHERE i.bir_tin IS NOT NULL AND i.bir_tin IS DISTINCT FROM e.bir_tin),
    'philhealth_prn',   count(*) FILTER (WHERE i.philhealth_prn IS NOT NULL AND i.philhealth_prn IS DISTINCT FROM e.philhealth_prn),
    'atm_number',       count(*) FILTER (WHERE i.atm_number IS NOT NULL AND i.atm_number IS DISTINCT FROM e.atm_number),
    'net_worth',        count(*) FILTER (WHERE i.net_worth IS NOT NULL AND i.net_worth IS DISTINCT FROM e.net_worth),
    'start_date',       count(*) FILTER (WHERE i.date_hired IS NOT NULL AND i.date_hired IS DISTINCT FROM e.start_date),
    'end_date',         count(*) FILTER (WHERE (CASE
                                             WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                             THEN COALESCE(public._reseed_exit_date(
                                                    COALESCE(i.status, e.status),
                                                    COALESCE(i.date_hired, e.start_date),
                                                    i.date_resigned, i.date_dismissed,
                                                    i.date_backed_out, i.awol_date), e.end_date)
                                             ELSE NULL END) IS DISTINCT FROM e.end_date),
    'height',           count(*) FILTER (WHERE (i.height_feet IS NOT NULL AND i.height_feet IS DISTINCT FROM e.height_feet)
                                            OR (i.height_inches IS NOT NULL AND i.height_inches IS DISTINCT FROM e.height_inches))
  )
  INTO v_changes
  FROM _roster_in i
  JOIN public.employees e ON e.id = i.matched_employee_id;

  SELECT COALESCE(jsonb_agg(t ORDER BY (t->>'n')::int DESC), '[]'::jsonb)
  INTO v_status_tr
  FROM (
    SELECT jsonb_build_object('from', e.status, 'to', i.status, 'n', count(*)) AS t
    FROM _roster_in i
    JOIN public.employees e ON e.id = i.matched_employee_id
    WHERE i.status IS NOT NULL AND i.status IS DISTINCT FROM e.status
    GROUP BY e.status, i.status
    ORDER BY count(*) DESC
  ) s;

  SELECT COALESCE(jsonb_agg(t), '[]'::jsonb) INTO v_samp_stat
  FROM (
    SELECT jsonb_build_object('guard_code', e.guard_code, 'name', e.full_name,
                              'old', e.status, 'new', i.status) AS t
    FROM _roster_in i
    JOIN public.employees e ON e.id = i.matched_employee_id
    WHERE i.status IS NOT NULL AND i.status IS DISTINCT FROM e.status
    ORDER BY e.guard_code
    LIMIT 12
  ) s;

  SELECT COALESCE(jsonb_agg(t), '[]'::jsonb) INTO v_samp_det
  FROM (
    SELECT jsonb_build_object('guard_code', e.guard_code, 'name', e.full_name,
                              'old', od.name, 'new', nd.name) AS t
    FROM _roster_in i
    JOIN public.employees e ON e.id = i.matched_employee_id
    LEFT JOIN public.detachments od ON od.id = e.detachment_id
    LEFT JOIN public.detachments nd ON nd.id = i.detachment_id
    WHERE i.detachment_id IS NOT NULL
      AND e.detachment_id IS NOT NULL
      AND i.detachment_id <> e.detachment_id
    ORDER BY e.guard_code
    LIMIT 12
  ) s;

  SELECT COALESCE(jsonb_agg(t), '[]'::jsonb) INTO v_samp_exit
  FROM (
    SELECT jsonb_build_object('guard_code', e.guard_code, 'name', e.full_name,
                              'status', COALESCE(i.status, e.status),
                              'old', e.end_date, 'new', x.d,
                              'days_off', CASE WHEN e.end_date IS NOT NULL
                                               THEN x.d - e.end_date END) AS t
    FROM _roster_in i
    JOIN public.employees e ON e.id = i.matched_employee_id
    CROSS JOIN LATERAL (
      SELECT public._reseed_exit_date(
               COALESCE(i.status, e.status),
               COALESCE(i.date_hired, e.start_date),
               i.date_resigned, i.date_dismissed, i.date_backed_out, i.awol_date) AS d
    ) x
    WHERE x.d IS NOT NULL AND x.d IS DISTINCT FROM e.end_date
    ORDER BY (CASE WHEN e.end_date IS NULL THEN 0 ELSE abs(x.d - e.end_date) END) DESC,
             e.guard_code
    LIMIT 25
  ) s;

  -- Movement filing targets: sheet moves a MATCHED guard onto one of the 13
  -- out-guard tracker statuses (IS DISTINCT FROM → real change only, so the
  -- pre-existing orphan stock is untouched). Runs in the report section, i.e.
  -- before IF p_apply, so e.status/e.detachment_id are pre-apply values —
  -- both for the prior_* snapshot and for the dry-run would_file count.
  -- AWOL out-statuses: the effective_date is the sheet's AWOL Date when
  -- _reseed_trusted_awol_date() accepts it. Its inputs are the PRE-apply snapshots: the PHT date of
  -- the guard's latest status change (employees_status_audit — the apply below writes a new row at
  -- now(), which would wrongly reject every date) and the guard's employment start (post-apply
  -- start_date, and the open episode, whichever is later).
  INSERT INTO _movement_targets (employee_id, new_status, old_status, old_det, new_det, eff_date, dated)
  SELECT i.matched_employee_id, i.status, e.status, e.detachment_id,
         COALESCE(i.detachment_id, e.detachment_id),
         COALESCE(x.d, v_run_date), x.d IS NOT NULL
  FROM _roster_in i
  JOIN public.employees e ON e.id = i.matched_employee_id
  LEFT JOIN LATERAL (
    SELECT public._reseed_trusted_awol_date(
             i.awol_date, v_run_date,
             (SELECT (max(a.changed_at) AT TIME ZONE 'Asia/Manila')::date
                FROM public.employees_status_audit a WHERE a.employee_id = e.id),
             GREATEST(COALESCE(i.date_hired, e.start_date),
                      (SELECT max(ep.start_date) FROM public.employee_employment_episodes ep
                        WHERE ep.employee_id = e.id AND ep.end_date IS NULL
                          AND ep.source <> 'legacy_array'))) AS d
    WHERE i.status = ANY(v_awol_statuses)
  ) x ON true
  WHERE i.status IS NOT NULL
    AND i.status IS DISTINCT FROM e.status
    AND i.status = ANY(v_out_statuses)
  ON CONFLICT (employee_id) DO NOTHING;

  SELECT
    count(*) FILTER (WHERE t.new_det IS NOT NULL AND d.id IS NULL),
    count(*) FILTER (WHERE t.new_det IS NULL),
    count(*) FILTER (WHERE t.new_det IS NOT NULL AND d.id IS NOT NULL),
    count(*) FILTER (WHERE t.new_det IS NOT NULL AND d.id IS NULL AND t.dated)
  INTO v_mv_would, v_mv_no_det, v_mv_dup, v_mv_awol_would
  FROM _movement_targets t
  LEFT JOIN LATERAL (
    SELECT r.id FROM public.guard_movement_reports r
    WHERE r.guard_id = t.employee_id AND r.movement_type = t.new_status
      AND r.effective_date = t.eff_date AND r.duplicate_of IS NULL
    LIMIT 1
  ) d ON true;

  SELECT COALESCE(jsonb_agg(x), '[]'::jsonb) INTO v_samp_mv
  FROM (
    SELECT jsonb_build_object('guard_code', e.guard_code, 'name', e.full_name,
                              'type', t.new_status, 'from', t.old_status,
                              'effective_date', t.eff_date, 'dated', t.dated) AS x
    FROM _movement_targets t
    JOIN public.employees e ON e.id = t.employee_id
    ORDER BY e.guard_code
    LIMIT 12
  ) s;

  -- Return targets: sheet moves a MATCHED guard off one of the 13 out-statuses onto on_duty / borrowed. Pre-apply values,
  -- like _movement_targets. new_det = the detachment the apply UPDATEs leave the guard on (a sheet row without a detachment keeps
  -- the guard's own), the same rule _movement_targets uses. Insert-branch (new) employees never qualify: they have no prior status.
  -- ON CONFLICT: a guard on two qualifying sheet rows keeps one target.
  INSERT INTO _return_targets (employee_id, old_status, new_status, old_det, new_det)
  SELECT i.matched_employee_id, e.status, i.status, e.detachment_id,
         COALESCE(i.detachment_id, e.detachment_id)
  FROM _roster_in i
  JOIN public.employees e ON e.id = i.matched_employee_id
  WHERE i.status IN ('on_duty', 'borrowed')
    AND e.status = ANY(v_out_statuses)
  ON CONFLICT (employee_id) DO NOTHING;

  SELECT count(*) FILTER (WHERE t.new_det IS NOT NULL),
         count(*) FILTER (WHERE t.new_det IS NULL)
  INTO v_ret_would, v_ret_no_det
  FROM _return_targets t;

  SELECT COALESCE(jsonb_agg(x), '[]'::jsonb) INTO v_samp_ret
  FROM (
    SELECT jsonb_build_object('guard_code', e.guard_code, 'name', e.full_name,
                              'type', CASE t.new_status WHEN 'borrowed' THEN 'on_duty_borrowed' ELSE 'assignment_order' END,
                              'from', t.old_status, 'to', t.new_status,
                              'filed', t.new_det IS NOT NULL) AS x
    FROM _return_targets t
    JOIN public.employees e ON e.id = t.employee_id
    ORDER BY e.guard_code
    LIMIT 12
  ) s;

  SELECT count(*) INTO v_exit_ins
  FROM _roster_in i
  WHERE i.matched_employee_id IS NULL
    AND (i.guard_code IS NOT NULL OR i.name IS NOT NULL)
    AND public._reseed_exit_date(COALESCE(i.status, 'for_interview'), i.date_hired,
                                 i.date_resigned, i.date_dismissed,
                                 i.date_backed_out, i.awol_date) IS NOT NULL;

  SELECT count(*) INTO v_code_supp
  FROM _roster_in i
  JOIN public.employees e ON e.id = i.matched_employee_id
  WHERE i.match_via = 'name' AND i.guard_code IS NOT NULL
    AND e.guard_code IS NOT NULL AND i.guard_code <> e.guard_code;

  SELECT COALESCE(jsonb_agg(t), '[]'::jsonb) INTO v_samp_code
  FROM (
    SELECT jsonb_build_object('db_code', e.guard_code, 'sheet_code', i.guard_code,
                              'name', e.full_name) AS t
    FROM _roster_in i
    JOIN public.employees e ON e.id = i.matched_employee_id
    WHERE i.match_via = 'name' AND i.guard_code IS NOT NULL
      AND e.guard_code IS NOT NULL AND i.guard_code <> e.guard_code
    ORDER BY e.guard_code
    LIMIT 200
  ) s;

  -- prospective on a dry run and the same list on apply (computed from _roster_in before any write): the reseed never skips and never raises for a licence
  -- the matched employee rows were already locked (on apply) by the confirmed-details block above: the list below reads the rows the UPDATEs write
  SELECT COALESCE(jsonb_agg(jsonb_build_object('guard_code', x.code, 'name', x.nm, 'employee_type', x.typ, 'state', x.v, 'licence_expiry_date', x.exp)
                            ORDER BY x.code NULLS LAST, x.nm), '[]'::jsonb), count(*)::int
    INTO v_lic_blocked, v_lic_total
    FROM (
      SELECT COALESCE(e.guard_code, i.guard_code) AS code, COALESCE(e.full_name, i.name) AS nm, COALESCE(e.employee_type, 'guard') AS typ,
             e.license_expiry_date AS exp,
             public.licence_posting_verdict(e.id, COALESCE(e.employee_type, 'guard'), COALESCE(e.is_placeholder, false), e.license_expiry_date, v_run_date) AS v
        FROM _roster_in i
        LEFT JOIN public.employees e ON e.id = i.matched_employee_id
       WHERE COALESCE(i.status, CASE WHEN e.id IS NULL THEN 'for_interview' ELSE e.status END) IN ('on_duty', 'borrowed', 'issued_assignment_order')
         AND public.licence_is_posting(e.status, e.detachment_id, COALESCE(i.status, e.status, 'for_interview'),
                                       CASE WHEN e.id IS NULL THEN i.detachment_id ELSE COALESCE(i.detachment_id, e.detachment_id) END, e.id IS NULL)
    ) x
   WHERE x.v IN ('expired', 'missing');

  IF p_apply THEN
    -- a bulk grant lets every row of THIS transaction through the employees trigger; deleted right after the terminal clear below (a failed run rolls it back)
    PERFORM public.licence_grant_internal('bulk', NULL, NULL, NULL, '_reseed_employees_run');
    UPDATE public.employees e SET
      status                  = COALESCE(i.status, e.status),
      birth_date              = COALESCE(i.birth_date, e.birth_date),
      height_feet             = COALESCE(i.height_feet, e.height_feet),
      height_inches           = COALESCE(i.height_inches, e.height_inches),
      gender                  = COALESCE(i.gender, e.gender),
      civil_status            = COALESCE(i.civil_status, e.civil_status),
      religion                = COALESCE(i.religion, e.religion),
      educational_attainment  = COALESCE(i.educational_attainment, e.educational_attainment),
      contact_number          = COALESCE(i.contact_number, e.contact_number),
      email                   = COALESCE(i.email, e.email),
      sss_number              = COALESCE(i.sss_number, e.sss_number),
      bir_tin                 = COALESCE(i.bir_tin, e.bir_tin),
      philhealth_prn          = COALESCE(i.philhealth_prn, e.philhealth_prn),
      atm_number              = COALESCE(i.atm_number, e.atm_number),
      with_atm                = e.with_atm OR (i.atm_number IS NOT NULL),
      net_worth               = COALESCE(i.net_worth, e.net_worth),
      start_date              = COALESCE(i.date_hired, e.start_date),
      end_date                = CASE
                                  WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                  THEN COALESCE(
                                         public._reseed_exit_date(
                                           COALESCE(i.status, e.status),
                                           COALESCE(i.date_hired, e.start_date),
                                           i.date_resigned, i.date_dismissed,
                                           i.date_backed_out, i.awol_date),
                                         e.end_date)
                                  ELSE NULL END,
      detachment_id           = CASE WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                     THEN e.detachment_id
                                     ELSE COALESCE(i.detachment_id, e.detachment_id) END,
      previous_guard_codes    = (
        SELECT COALESCE(array_agg(DISTINCT c ORDER BY c DESC), '{}')
        FROM unnest(COALESCE(e.previous_guard_codes, '{}'::text[]) || COALESCE(i.prev_codes, '{}'::text[])) c
        WHERE c IS NOT NULL AND c <> '' AND c <> COALESCE(e.guard_code, '')
      )
    FROM _roster_in i
    WHERE i.matched_employee_id = e.id AND i.match_via = 'direct';

    UPDATE public.employees e SET
      guard_code              = i.guard_code,
      status                  = COALESCE(i.status, e.status),
      birth_date              = COALESCE(i.birth_date, e.birth_date),
      height_feet             = COALESCE(i.height_feet, e.height_feet),
      height_inches           = COALESCE(i.height_inches, e.height_inches),
      gender                  = COALESCE(i.gender, e.gender),
      civil_status            = COALESCE(i.civil_status, e.civil_status),
      religion                = COALESCE(i.religion, e.religion),
      educational_attainment  = COALESCE(i.educational_attainment, e.educational_attainment),
      contact_number          = COALESCE(i.contact_number, e.contact_number),
      email                   = COALESCE(i.email, e.email),
      sss_number              = COALESCE(i.sss_number, e.sss_number),
      bir_tin                 = COALESCE(i.bir_tin, e.bir_tin),
      philhealth_prn          = COALESCE(i.philhealth_prn, e.philhealth_prn),
      atm_number              = COALESCE(i.atm_number, e.atm_number),
      with_atm                = e.with_atm OR (i.atm_number IS NOT NULL),
      net_worth               = COALESCE(i.net_worth, e.net_worth),
      start_date              = COALESCE(i.date_hired, e.start_date),
      end_date                = CASE
                                  WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                  THEN COALESCE(
                                         public._reseed_exit_date(
                                           COALESCE(i.status, e.status),
                                           COALESCE(i.date_hired, e.start_date),
                                           i.date_resigned, i.date_dismissed,
                                           i.date_backed_out, i.awol_date),
                                         e.end_date)
                                  ELSE NULL END,
      detachment_id           = CASE WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                     THEN e.detachment_id
                                     ELSE COALESCE(i.detachment_id, e.detachment_id) END,
      previous_guard_codes    = (
        SELECT COALESCE(array_agg(DISTINCT c ORDER BY c DESC), '{}')
        FROM unnest(
          COALESCE(e.previous_guard_codes, '{}'::text[])
          || COALESCE(i.prev_codes, '{}'::text[])
          || CASE WHEN e.guard_code IS NOT NULL AND e.guard_code <> i.guard_code
                  THEN ARRAY[e.guard_code] ELSE '{}'::text[] END
        ) c
        WHERE c IS NOT NULL AND c <> '' AND c <> i.guard_code
      )
    FROM _roster_in i
    WHERE i.matched_employee_id = e.id AND i.match_via = 'prev_code';

    UPDATE public.employees e SET
      status                  = COALESCE(i.status, e.status),
      birth_date              = COALESCE(i.birth_date, e.birth_date),
      height_feet             = COALESCE(i.height_feet, e.height_feet),
      height_inches           = COALESCE(i.height_inches, e.height_inches),
      gender                  = COALESCE(i.gender, e.gender),
      civil_status            = COALESCE(i.civil_status, e.civil_status),
      religion                = COALESCE(i.religion, e.religion),
      educational_attainment  = COALESCE(i.educational_attainment, e.educational_attainment),
      contact_number          = COALESCE(i.contact_number, e.contact_number),
      email                   = COALESCE(i.email, e.email),
      sss_number              = COALESCE(i.sss_number, e.sss_number),
      bir_tin                 = COALESCE(i.bir_tin, e.bir_tin),
      philhealth_prn          = COALESCE(i.philhealth_prn, e.philhealth_prn),
      atm_number              = COALESCE(i.atm_number, e.atm_number),
      with_atm                = e.with_atm OR (i.atm_number IS NOT NULL),
      net_worth               = COALESCE(i.net_worth, e.net_worth),
      start_date              = COALESCE(i.date_hired, e.start_date),
      end_date                = CASE
                                  WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                  THEN COALESCE(
                                         public._reseed_exit_date(
                                           COALESCE(i.status, e.status),
                                           COALESCE(i.date_hired, e.start_date),
                                           i.date_resigned, i.date_dismissed,
                                           i.date_backed_out, i.awol_date),
                                         e.end_date)
                                  ELSE NULL END,
      detachment_id           = CASE WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                     THEN e.detachment_id
                                     ELSE COALESCE(i.detachment_id, e.detachment_id) END,
      previous_guard_codes    = (
        SELECT COALESCE(array_agg(DISTINCT c ORDER BY c DESC), '{}')
        FROM unnest(COALESCE(e.previous_guard_codes, '{}'::text[]) || COALESCE(i.prev_codes, '{}'::text[])) c
        WHERE c IS NOT NULL AND c <> '' AND c <> COALESCE(e.guard_code, '')
      )
    FROM _roster_in i
    WHERE i.matched_employee_id = e.id AND i.match_via = 'name';

    INSERT INTO public.employees (
      employee_type, guard_code, full_name, status,
      birth_date, height_feet, height_inches, gender, civil_status, religion,
      educational_attainment, contact_number, email,
      street, city, detachment_id,
      sss_number, bir_tin, philhealth_prn, atm_number, with_atm, net_worth,
      start_date, end_date, previous_guard_codes
    )
    SELECT
      'guard', i.guard_code, i.name, COALESCE(i.status, 'for_interview'),
      i.birth_date, i.height_feet, i.height_inches, i.gender, i.civil_status, i.religion,
      i.educational_attainment, i.contact_number, i.email,
      i.street, i.city, i.detachment_id,
      i.sss_number, i.bir_tin, i.philhealth_prn, i.atm_number, (i.atm_number IS NOT NULL), i.net_worth,
      i.date_hired,
      public._reseed_exit_date(COALESCE(i.status, 'for_interview'), i.date_hired,
                               i.date_resigned, i.date_dismissed,
                               i.date_backed_out, i.awol_date),
      COALESCE(i.prev_codes, '{}'::text[])
    FROM _roster_in i
    WHERE i.matched_employee_id IS NULL
      AND (i.guard_code IS NOT NULL OR i.name IS NOT NULL);

    UPDATE public.employees e
    SET detachment_id = NULL
    FROM _roster_in i
    WHERE i.matched_employee_id IS NULL
      AND (i.guard_code IS NOT NULL OR i.name IS NOT NULL)
      AND e.status = ANY(v_terminal)
      AND e.detachment_id IS NOT NULL
      AND ((i.guard_code IS NOT NULL AND e.guard_code = i.guard_code)
           OR (i.guard_code IS NULL AND i.name IS NOT NULL
               AND NOT (e.is_placeholder AND e.guard_code IS NULL)
               AND lower(trim(e.full_name)) = lower(trim(i.name))));

    -- the last statement that writes status / store: the bulk grant ends here
    DELETE FROM public.licence_posting_grants WHERE txid = txid_current() AND kind = 'bulk';

    -- ── prior-code markers: mint ────────────────────────────────────────────
    -- Deliberately AFTER the terminal-detachment clear above, and writing to a
    -- SEPARATE column: that statement (and the INSERT before it) select rows by
    -- `matched_employee_id IS NULL`, so reusing matched_employee_id to hold the
    -- new ids would silently turn both into no-ops on a future edit.
    UPDATE _roster_in i SET inserted_employee_id = sub.eid
    FROM (
      SELECT DISTINCT ON (i2.row_id) i2.row_id, e.id AS eid
      FROM _roster_in i2
      JOIN public.employees e
        ON (i2.guard_code IS NOT NULL AND e.guard_code = i2.guard_code)
        OR (i2.guard_code IS NULL AND i2.name IS NOT NULL
            AND NOT (e.is_placeholder AND e.guard_code IS NULL)
            AND lower(trim(e.full_name)) = lower(trim(i2.name)))
      WHERE i2.matched_employee_id IS NULL
        AND (i2.guard_code IS NOT NULL OR i2.name IS NOT NULL)
      ORDER BY i2.row_id, e.created_at DESC
    ) sub
    WHERE i.row_id = sub.row_id;

    UPDATE _prior_code_desired d SET employee_id = i.inserted_employee_id
    FROM _roster_in i
    WHERE d.employee_id IS NULL
      AND d.row_id = i.row_id
      AND i.inserted_employee_id IS NOT NULL;

    -- Movement filing (root-cause fix, see header). Insert-branch guards —
    -- brand-new employees created this run with an out-guard status — join the
    -- target set now that their ids exist; prior_status NULL (no prior state).
    -- Same dating rule; a brand-new employee has no status history, and starts on the sheet's hire date.
    INSERT INTO _movement_targets (employee_id, new_status, old_status, old_det, new_det, eff_date, dated)
    SELECT i.inserted_employee_id, i.status, NULL, NULL, i.detachment_id,
           COALESCE(x.d, v_run_date), x.d IS NOT NULL
    FROM _roster_in i
    LEFT JOIN LATERAL (
      SELECT public._reseed_trusted_awol_date(i.awol_date, v_run_date, NULL, i.date_hired) AS d
      WHERE i.status = ANY(v_awol_statuses)
    ) x ON true
    WHERE i.inserted_employee_id IS NOT NULL
      AND i.matched_employee_id IS NULL
      AND i.status IS NOT NULL
      AND i.status = ANY(v_out_statuses)
    ON CONFLICT (employee_id) DO NOTHING;

    -- Stamp after the lock (20261108120100). Every employees UPDATE above row-locks the guards it touched until this
    -- transaction ends, so a moment taken NOW is later than the commit of any writer that reached a guard first, and a writer
    -- that comes after waits for our commit and then sees the changed status. now() is the transaction START: a filing that
    -- began after it and committed before our UPDATE reached its guard would otherwise carry a LATER stamp than our flip, and
    -- the statistics (which order a flip against its neighbours by these stamps) would lose a movement_in. So the flips, the
    -- out-movements and the returns of this chunk all carry v_flip_at. The status trigger stamped this transaction's own
    -- audit rows changed_at = now(); they are still uncommitted, so no other session ever sees that value. They are the only
    -- rows of the chunk with no actor (the return loop below used to select them the same way).
    v_flip_at := clock_timestamp();
    UPDATE public.employees_status_audit a
       SET changed_at = v_flip_at
     WHERE a.changed_at = now()
       AND a.changed_by IS NULL
       AND a.employee_id IN (SELECT i.matched_employee_id FROM _roster_in i WHERE i.matched_employee_id IS NOT NULL);

    -- File the movements. Runs AFTER the employees UPDATE branches, so the
    -- status is already applied and applied_to_status = true is truthful.
    -- detachment_id is NOT NULL on guard_movement_reports → no-detachment
    -- targets are skipped (counted in skipped_no_detachment). Same-day rerun
    -- idempotency via the NOT EXISTS duplicate check; across days a rerun is
    -- naturally a no-op (status no longer distinct → never a target).
    -- expected_return stays NULL even for REQUIRES_END types: the sheet
    -- carries no dates and inventing one would be fabrication (see header).
    -- effective_date = t.eff_date (sheet AWOL Date when trusted, else the run date); the notes keep
    -- the "Auto-filed by roster reseed" prefix (the import-provenance trigger keys on it).
    -- Counted through RETURNING so awol_dated is exactly the rows that went in.
    WITH ins AS (
      INSERT INTO public.guard_movement_reports (
        guard_id, movement_type, detachment_id, effective_date,
        submitted_by, review_status, reviewer_id, reviewed_at, applied_to_status,
        prior_status, prior_detachment_id, notes, created_at
      )
      SELECT t.employee_id, t.new_status, t.new_det, t.eff_date,
             v_system_actor, 'acknowledged', v_system_actor, v_flip_at, true,
             t.old_status, t.old_det,
             'Auto-filed by roster reseed — sheet moved status '
               || COALESCE(t.old_status, '(new employee)') || ' → ' || t.new_status
               || CASE WHEN t.dated
                       THEN '; effective date = sheet AWOL Date'
                       ELSE '; sheet carries no dates, effective date = reseed run date' END,
             v_flip_at
      FROM _movement_targets t
      WHERE t.new_det IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM public.guard_movement_reports r
          WHERE r.guard_id = t.employee_id AND r.movement_type = t.new_status
            AND r.effective_date = t.eff_date AND r.duplicate_of IS NULL
        )
      RETURNING guard_id
    )
    SELECT count(*), count(*) FILTER (WHERE d.dated)
      INTO v_mv_filed, v_mv_awol_dated
      FROM ins JOIN _movement_targets d ON d.employee_id = ins.guard_id;

    -- Return filing (20261105120100; plan D1, [F1], [F7], [C6]). Runs AFTER the employees UPDATE branches, so the status is
    -- already applied and applied_to_status = true is truthful. It files from the status flips THIS transaction actually wrote
    -- (employees_status_audit: changed_at = v_flip_at, no actor, off an out-status onto on_duty / borrowed, for a guard of this
    -- chunk), not from _return_targets: a guard on two sheet rows can have a target whose flip the UPDATE never made, and a
    -- return filed with no flip would find no audit row and abort the whole chunk. A flip that did not happen files nothing;
    -- every flip that did is filed once (two cycles in one chunk = two audit rows = two returns). The extra NOT EXISTS keeps a
    -- second call in one transaction from filing a flip twice (the unique status_audit_id would raise); v_flip_at, a moment
    -- taken inside this call, already isolates the chunk from every other call and transaction.
    -- No same-day duplicate check ([C6]): a pending or cancelled assignment order, or an earlier cycle on the same date, must not
    -- stop a real flip from being filed. A rerun finds no flip, so it files nothing.
    -- detachment_id = the guard's CURRENT (post-apply) employees.detachment_id; NOT NULL on guard_movement_reports, so a guard
    -- left with no detachment is skipped and counted (statistics keep inferring that return). A borrowed return also names it
    -- as borrowed_to_detachment_id. prior_detachment_id = the pre-apply detachment (_return_targets, else the movement target
    -- of a guard the sheet also moves onto an out-status in this chunk; NULL when neither snapshot exists).
    -- The roster_import_movement_record trigger links each row to its audit row through eaglewatch.return_audit_id and RAISES
    -- if the row is not exactly this guard's flip, so the setting is set per row and cleared after the loop.
    v_ret_no_det := 0;
    FOR v_ret IN
      SELECT a.id AS audit_id, a.employee_id, a.old_status, a.new_status,
             COALESCE(rt.old_det, mt.old_det) AS prior_det,
             e.detachment_id AS cur_det
        FROM public.employees_status_audit a
        JOIN public.employees e ON e.id = a.employee_id
        LEFT JOIN _return_targets rt ON rt.employee_id = a.employee_id
        LEFT JOIN _movement_targets mt ON mt.employee_id = a.employee_id
       WHERE a.changed_at = v_flip_at
         AND a.changed_by IS NULL
         AND a.old_status = ANY(v_out_statuses)
         AND a.new_status IN ('on_duty', 'borrowed')
         AND a.employee_id IN (SELECT i.matched_employee_id FROM _roster_in i WHERE i.matched_employee_id IS NOT NULL)
         AND NOT EXISTS (SELECT 1 FROM public.roster_import_movements rim WHERE rim.status_audit_id = a.id)
       ORDER BY a.id
    LOOP
      IF v_ret.cur_det IS NULL THEN
        v_ret_no_det := v_ret_no_det + 1;
        CONTINUE;
      END IF;
      PERFORM set_config('eaglewatch.return_audit_id', v_ret.audit_id::text, true);
      INSERT INTO public.guard_movement_reports (
        guard_id, movement_type, detachment_id, borrowed_to_detachment_id, effective_date,
        submitted_by, review_status, reviewer_id, reviewed_at, applied_to_status,
        prior_status, prior_detachment_id, notes, created_at
      ) VALUES (
        v_ret.employee_id,
        CASE v_ret.new_status WHEN 'borrowed' THEN 'on_duty_borrowed' ELSE 'assignment_order' END,
        v_ret.cur_det,
        CASE v_ret.new_status WHEN 'borrowed' THEN v_ret.cur_det END,
        v_run_date,
        v_system_actor, 'acknowledged', v_system_actor, v_flip_at, true,
        v_ret.old_status, v_ret.prior_det,
        'Auto-filed by roster reseed — sheet moved status '
          || v_ret.old_status || ' → ' || v_ret.new_status
          || '; sheet carries no dates, effective date = reseed run date',
        v_flip_at
      );
      v_ret_filed := v_ret_filed + 1;
    END LOOP;
    PERFORM set_config('eaglewatch.return_audit_id', '', true);

    -- Same shape as the ~1,000 markers that already exist (spec §1.3): dateless,
    -- source 'legacy_array', exit_reason 'unknown_legacy'. The sync trigger fires
    -- on this INSERT and DERIVES the arrays — the markers are the fix, so the
    -- RPC's own array writes above are left exactly as they were.
    INSERT INTO public.employee_employment_episodes
      (employee_id, guard_code, start_date, end_date, exit_reason, source, notes)
    -- The NULL dates are cast explicitly: under SELECT DISTINCT an untyped NULL
    -- resolves to text before the INSERT can coerce it to date, and the
    -- statement fails. (20260728010600 got away with bare NULLs — no DISTINCT.)
    SELECT DISTINCT d.employee_id, d.code, NULL::date, NULL::date, 'unknown_legacy', 'legacy_array',
           'prior-code marker minted by _reseed_employees_run — the roster reseed '
           || 'put this code in employees.previous_guard_codes, which is DERIVED '
           || 'from episodes; with no marker the sync trigger recomputes it away'
      FROM _prior_code_desired d
     WHERE d.employee_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM public.employee_employment_episodes ep
          WHERE ep.employee_id = d.employee_id
            AND ep.guard_code = d.code
            AND ep.exit_reason IS NOT NULL)
    ON CONFLICT DO NOTHING;
    GET DIAGNOSTICS v_marker_ins = ROW_COUNT;

    -- ── prior-code markers: reverse-direction resync ────────────────────────
    -- The other way the two can disagree: episodes carry a code the stored array
    -- does not. Harmless-looking, but the code is invisible to guard-code search
    -- and to sheet/vendor matching (invariant #16) until something happens to
    -- touch that employee's episodes. Normally zero rows — the IS DISTINCT FROM
    -- makes this a no-op — it exists so a run never LEAVES a row it touched
    -- drifted in either direction. Recomputing strictly from episodes is safe
    -- because every desired code was just given a marker; the assert below
    -- aborts the chunk if that were ever untrue.
    UPDATE public.employees e
       SET previous_guard_codes = d.derived
      FROM (
        SELECT t.eid,
               COALESCE((
                 SELECT array_agg(DISTINCT ep.guard_code ORDER BY ep.guard_code DESC)
                 FROM public.employee_employment_episodes ep
                 WHERE ep.employee_id = t.eid
                   AND ep.guard_code IS NOT NULL
                   AND ep.exit_reason IS NOT NULL
                   AND ep.guard_code <> COALESCE(x.guard_code, '')
               ), '{}') AS derived
        FROM (
          SELECT DISTINCT COALESCE(i.matched_employee_id, i.inserted_employee_id) AS eid
          FROM _roster_in i
          WHERE COALESCE(i.matched_employee_id, i.inserted_employee_id) IS NOT NULL
        ) t
        JOIN public.employees x ON x.id = t.eid
      ) d
     WHERE e.id = d.eid
       AND COALESCE(e.previous_guard_codes, '{}') IS DISTINCT FROM d.derived;
    GET DIAGNOSTICS v_resyncs = ROW_COUNT;

    -- ── prior-code markers: DATA SAFETY assert ──────────────────────────────
    -- Every code this run meant to preserve must now be visible in the array.
    -- Self-relative — the desired set is built per-employee from that employee's
    -- own pre-run state — so pre-existing drift elsewhere cannot false-positive
    -- it. Raising aborts the whole chunk rather than letting codes disappear
    -- silently, which is exactly how this class hid for months.
    SELECT count(*) INTO v_lost
      FROM (SELECT DISTINCT employee_id, code FROM _prior_code_desired
             WHERE employee_id IS NOT NULL) d
      JOIN public.employees e ON e.id = d.employee_id
     WHERE d.code <> COALESCE(e.guard_code, '')
       AND NOT (d.code = ANY(COALESCE(e.previous_guard_codes, '{}')));
    IF v_lost <> 0 THEN
      RAISE EXCEPTION 'DATA SAFETY: % prior code(s) lost during reseed apply', v_lost;
    END IF;

    -- the old site's values this run read, one row per resolved employee (matched or inserted); a guard on several rows keeps, PER FIELD, the last row whose cell is
    -- readable (the highest row_id when none is) with its since, so the outcome never depends on how the rows were chunked; and
    -- a guard repeated across chunks of this run keeps the later chunk's (the chunks' row ids restart, the last upsert wins), EXCEPT per field: when the later
    -- chunk's cell is unreadable (blank, a no-value spelling, a civil status outside the parser's list) and the earlier chunk's was readable, the earlier cell and
    -- its since stay, so a repeat or blank row of the same sheet can never make a value the run wrote look like an older one (rule 2 reads this run's own rows).
    INSERT INTO public.old_site_guard_details
      (import_run_id, employee_id, contact_number, civil_status, street, city, contact_since, civil_status_since, export_day)
    SELECT p_import_run_id, x.emp,
           (array_agg(x.os_contact ORDER BY public._old_site_phone_readable(x.os_contact) DESC, x.row_id DESC))[1],
           (array_agg(x.os_civil   ORDER BY public._old_site_civil_readable(x.os_civil) DESC,   x.row_id DESC))[1],
           (array_agg(x.os_street ORDER BY x.row_id DESC))[1], (array_agg(x.os_city ORDER BY x.row_id DESC))[1],
           (array_agg(x.c_since ORDER BY public._old_site_phone_readable(x.os_contact) DESC, x.row_id DESC))[1],
           (array_agg(x.s_since ORDER BY public._old_site_civil_readable(x.os_civil) DESC,   x.row_id DESC))[1],
           p_export_day
      FROM (
        SELECT COALESCE(i.matched_employee_id, i.inserted_employee_id) AS emp, i.row_id,
               i.os_contact, i.os_civil, i.os_street, i.os_city,
               CASE WHEN i.matched_employee_id IS NULL THEN p_export_day ELSE i.contact_since END AS c_since,
               CASE WHEN i.matched_employee_id IS NULL THEN p_export_day ELSE i.civil_since END   AS s_since
          FROM _roster_in i
         -- (no placeholder can be resolved here: the name step skips them and a placeholder with a code is a real guard)
         WHERE COALESCE(i.matched_employee_id, i.inserted_employee_id) IS NOT NULL
      ) x
     GROUP BY x.emp
    ON CONFLICT (import_run_id, employee_id) DO UPDATE SET
      contact_number     = CASE WHEN public._old_site_phone_readable(EXCLUDED.contact_number) OR NOT public._old_site_phone_readable(old_site_guard_details.contact_number)
                                THEN EXCLUDED.contact_number ELSE old_site_guard_details.contact_number END,
      contact_since      = CASE WHEN public._old_site_phone_readable(EXCLUDED.contact_number) OR NOT public._old_site_phone_readable(old_site_guard_details.contact_number)
                                THEN EXCLUDED.contact_since ELSE old_site_guard_details.contact_since END,
      civil_status       = CASE WHEN public._old_site_civil_readable(EXCLUDED.civil_status) OR NOT public._old_site_civil_readable(old_site_guard_details.civil_status)
                                THEN EXCLUDED.civil_status ELSE old_site_guard_details.civil_status END,
      civil_status_since = CASE WHEN public._old_site_civil_readable(EXCLUDED.civil_status) OR NOT public._old_site_civil_readable(old_site_guard_details.civil_status)
                                THEN EXCLUDED.civil_status_since ELSE old_site_guard_details.civil_status_since END,
      street             = EXCLUDED.street,
      city               = EXCLUDED.city,
      export_day         = EXCLUDED.export_day,
      captured_at        = now();

    SELECT jsonb_build_object(
      'total_guards',    COUNT(*) FILTER (WHERE employee_type='guard'),
      'with_atm',        COUNT(*) FILTER (WHERE employee_type='guard' AND atm_number IS NOT NULL),
      'with_prev_codes', COUNT(*) FILTER (WHERE employee_type='guard' AND cardinality(previous_guard_codes) > 0),
      'with_sss',        COUNT(*) FILTER (WHERE employee_type='guard' AND sss_number IS NOT NULL),
      'with_gender',     COUNT(*) FILTER (WHERE employee_type='guard' AND gender IS NOT NULL),
      'with_detachment', COUNT(*) FILTER (WHERE employee_type='guard' AND detachment_id IS NOT NULL),
      'terminal_no_end_date', (
        SELECT COUNT(*) FROM public.employee_employment_episodes
        WHERE exit_reason IS NOT NULL AND end_date IS NULL
          AND source <> 'legacy_array'),
      -- Global drift, both directions. Both read 0 today; either going non-zero
      -- means a path is still writing the array without a marker (or writing the
      -- array behind the trigger's back). Same predicates as v_prior_code_orphans.
      'prior_code_orphans', (
        SELECT COUNT(*) FROM public.employees e2
        CROSS JOIN LATERAL unnest(COALESCE(e2.previous_guard_codes, '{}')) AS c(code)
        WHERE c.code IS NOT NULL AND c.code <> ''
          AND c.code <> COALESCE(e2.guard_code, '')
          AND NOT EXISTS (
            SELECT 1 FROM public.employee_employment_episodes ep
            WHERE ep.employee_id = e2.id AND ep.guard_code = c.code
              AND ep.exit_reason IS NOT NULL)),
      'prior_code_underived', (
        SELECT COUNT(*) FROM (
          SELECT DISTINCT ep.employee_id, ep.guard_code
          FROM public.employee_employment_episodes ep
          JOIN public.employees e3 ON e3.id = ep.employee_id
          WHERE ep.guard_code IS NOT NULL AND ep.exit_reason IS NOT NULL
            AND ep.guard_code <> COALESCE(e3.guard_code, '')
            AND NOT (ep.guard_code = ANY(COALESCE(e3.previous_guard_codes, '{}')))) z)
    )
    INTO v_post
    FROM public.employees;
  END IF;

  RETURN jsonb_build_object(
    'applied', p_apply,
    'licence_blocked_on_duty', v_lic_blocked,
    'licence_blocked_total', v_lic_total,
    'match', jsonb_build_object('direct', v_direct, 'prev_code', v_prev, 'name', v_name, 'inserted', v_inserted),
    'changes', v_changes,
    'exit_date_on_insert', v_exit_ins,
    'status_transitions', v_status_tr,
    'name_code_suppressed', v_code_supp,
    -- Prospective on dry-run, actual on apply. Additive keys — existing runner
    -- and report scripts read the result with .get() and are unaffected.
    'prior_code_markers', v_marker_ins,
    'prior_code_resyncs', v_resyncs,
    -- movements block: would_file is prospective (matched rows, computed pre-
    -- apply); filed is the actual apply-path row count (includes insert-branch
    -- guards). Additive keys — runners read with .get().
    'movements', jsonb_build_object(
      'would_file', v_mv_would,
      'filed', v_mv_filed,
      'would_awol_date', v_mv_awol_would,
      'awol_dated', v_mv_awol_dated,
      'skipped_no_detachment', v_mv_no_det,
      'skipped_duplicate', v_mv_dup,
      -- returns to duty (20261105120100): returns_would_file is prospective (matched rows, pre-apply, from _return_targets);
      -- returns_filed is the actual apply-path row count; returns_skipped_no_detachment is prospective on a dry run and the
      -- number of actual flips left unfiled for want of a detachment on apply.
      'returns_would_file', v_ret_would,
      'returns_filed', v_ret_filed,
      'returns_skipped_no_detachment', v_ret_no_det),
    -- confirmed-details protection: counts, guard codes and field names only
    'export_day', p_export_day::text,
    'export_day_missing', (p_export_day IS NULL),
    'protected_by_confirmation', v_prot,
    'old_site_conflicts', v_conf,
    'samples', jsonb_build_object('status', v_samp_stat, 'detachment', v_samp_det,
                                  'code_suppressed', v_samp_code, 'exit_date', v_samp_exit,
                                  'movements', v_samp_mv, 'returns', v_samp_ret,
                                  'protected', v_samp_prot, 'old_site_conflicts', v_samp_conf),
    'post', v_post
  );
END;
$function$;

REVOKE ALL ON FUNCTION public._reseed_employees_run(jsonb, boolean, date, bigint) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public._reseed_employees_run(jsonb, boolean, date, bigint) TO service_role;

-- ============================================================================================================
-- 5. the Accessibility submit RPC (20260427070000_self_service_rpcs_for_profile_and_accessibility.sql statement + hunks)
-- ============================================================================================================
CREATE OR REPLACE FUNCTION public.submit_accessibility_report(
  p_employee_id               uuid,
  p_contact_number            text,
  p_civil_status              text,
  p_address_line_1            text,
  p_address_line_2            text,
  p_city                      text,
  p_mode_of_transportation    text,
  p_travel_time_to_detachment text,
  p_travel_time_home          text,
  p_children_visit_frequency  text,
  p_spouse_visit_frequency    text,
  p_had_changes               boolean,
  p_changed_fields            text[]
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public SET lock_timeout = '5s' AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_emp record;
  v_id  uuid;
  v_cf  text[];
  v_had boolean;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  -- the ownership read IS the lock (FOR NO KEY UPDATE: the same lock the roster import takes, which does not queue the guard's other inserts): either this
  -- report or an import chunk that holds the row commits first and the other then reads the committed result
  SELECT id, user_id, linked_user_ids, contact_number, civil_status INTO v_emp
    FROM public.employees WHERE id = p_employee_id
     FOR NO KEY UPDATE;
  IF v_emp.id IS NULL THEN
    RAISE EXCEPTION 'Employee not found';
  END IF;
  IF v_emp.user_id IS DISTINCT FROM v_uid
     AND NOT (v_uid = ANY(COALESCE(v_emp.linked_user_ids, '{}'::uuid[]))) THEN
    RAISE EXCEPTION 'Not authorized for this employee';
  END IF;

  -- the roster import writes only contact_number and civil_status on an existing row, so only those can have changed under the guard's open form: for
  -- those two fields the LOCKED row decides whether the report lists them (differs from the submitted value: listed and written, so the guard's
  -- confirmation wins; equal: not listed, whatever the form computed). Other fields in the caller's list are untouched. NULL elements are dropped first (they would make
  -- the ANY tests below NULL and skip the recompute).
  v_cf := array_remove(COALESCE(p_changed_fields, ARRAY[]::text[]), NULL);
  IF btrim(COALESCE(v_emp.contact_number, '')) IS DISTINCT FROM btrim(COALESCE(p_contact_number, '')) THEN
    IF NOT 'contact_number' = ANY (v_cf) THEN v_cf := v_cf || 'contact_number'::text; END IF;
  ELSE v_cf := array_remove(v_cf, 'contact_number'); END IF;
  IF btrim(COALESCE(v_emp.civil_status, '')) IS DISTINCT FROM btrim(COALESCE(p_civil_status, '')) THEN
    IF NOT 'civil_status' = ANY (v_cf) THEN v_cf := v_cf || 'civil_status'::text; END IF;
  ELSE v_cf := array_remove(v_cf, 'civil_status'); END IF;
  v_had := cardinality(v_cf) > 0;

  IF v_had THEN
    -- only the fields the report lists are written (the caller's, plus the two the locked row disagreed on), each from its own form value: never the
    -- rest of the form over an edit that committed between the form's read and this lock
    UPDATE public.employees
       SET contact_number            = CASE WHEN 'contact_number' = ANY (v_cf) THEN NULLIF(TRIM(p_contact_number), '') ELSE contact_number END,
           civil_status              = CASE WHEN 'civil_status' = ANY (v_cf) THEN NULLIF(TRIM(p_civil_status), '') ELSE civil_status END,
           street                    = CASE WHEN 'address_line_1' = ANY (v_cf) THEN NULLIF(TRIM(p_address_line_1), '') ELSE street END,
           barangay                  = CASE WHEN 'address_line_2' = ANY (v_cf) THEN NULLIF(TRIM(p_address_line_2), '') ELSE barangay END,
           city                      = CASE WHEN 'city' = ANY (v_cf) THEN NULLIF(TRIM(p_city), '') ELSE city END,
           mode_of_transportation    = CASE WHEN 'mode_of_transportation' = ANY (v_cf) THEN NULLIF(TRIM(p_mode_of_transportation), '') ELSE mode_of_transportation END,
           travel_time_to_detachment = CASE WHEN 'travel_time_to_detachment' = ANY (v_cf) THEN NULLIF(TRIM(p_travel_time_to_detachment), '') ELSE travel_time_to_detachment END,
           travel_time_home          = CASE WHEN 'travel_time_home' = ANY (v_cf) THEN NULLIF(TRIM(p_travel_time_home), '') ELSE travel_time_home END,
           children_visit_frequency  = CASE WHEN 'children_visit_frequency' = ANY (v_cf) THEN NULLIF(TRIM(p_children_visit_frequency), '') ELSE children_visit_frequency END,
           spouse_visit_frequency    = CASE WHEN 'spouse_visit_frequency' = ANY (v_cf) THEN NULLIF(TRIM(p_spouse_visit_frequency), '') ELSE spouse_visit_frequency END
     WHERE id = p_employee_id;
  END IF;

  INSERT INTO public.accessibility_reports (
    employee_id, submitted_by,
    contact_number, civil_status,
    address_line_1, address_line_2, city,
    mode_of_transportation,
    travel_time_to_detachment, travel_time_home,
    children_visit_frequency, spouse_visit_frequency,
    had_changes, changed_fields
  ) VALUES (
    p_employee_id, v_uid,
    NULLIF(TRIM(p_contact_number), ''),
    NULLIF(TRIM(p_civil_status), ''),
    NULLIF(TRIM(p_address_line_1), ''),
    NULLIF(TRIM(p_address_line_2), ''),
    NULLIF(TRIM(p_city), ''),
    NULLIF(TRIM(p_mode_of_transportation), ''),
    NULLIF(TRIM(p_travel_time_to_detachment), ''),
    NULLIF(TRIM(p_travel_time_home), ''),
    NULLIF(TRIM(p_children_visit_frequency), ''),
    NULLIF(TRIM(p_spouse_visit_frequency), ''),
    v_had,
    v_cf
  ) RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.submit_accessibility_report(uuid, text, text, text, text, text, text, text, text, text, text, boolean, text[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.submit_accessibility_report(uuid, text, text, text, text, text, text, text, text, text, text, boolean, text[]) TO authenticated, service_role;

-- ============================================================================================================
-- 5b. begin_roster_import_run: opening a run waits for an apply in flight (20261105120000 body + the apply lock)
-- ============================================================================================================
-- An apply attributes its movements to the newest run covering their timestamp. A run opened after the apply's last newer-run check but before its movement stamps would take
-- those movements while the snapshot rows say the older run: opening a run now takes the same apply-wide advisory lock the import takes (held until the chunk commits).
CREATE OR REPLACE FUNCTION public.begin_roster_import_run()
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_started timestamptz := clock_timestamp();
  v_run_id  bigint;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('roster_import_apply'));
  -- A run the tooling never finished (crash, killed script) would otherwise stay open forever and swallow later
  -- movements into its window. Close any open run IDLE for 6 hours (no start, no touch_roster_import_run() newer than that)
  -- at the last evidence it was alive, AS FAILED (R2-F3): a run that was killed outright never reached
  -- finish_roster_import_run(run_id, false), and it never completed, so it must not become a window boundary. Like any failed run
  -- (R1-B1) its work is adopted by the next successful run. closed_stale marks the outcome as a GUESS that an explicit
  -- finish_roster_import_run() replaces (#1616). A run that is old but still touching is alive and is left open ([F3]).
  UPDATE public.roster_import_runs r
     SET finished_at = greatest(
           r.started_at,
           r.last_activity_at,
           coalesce((SELECT max(m.created_at) FROM public.roster_import_movements m WHERE m.run_id = r.run_id),
                    r.started_at)),
         ok = false,
         closed_stale = true
   WHERE r.finished_at IS NULL
     AND greatest(r.started_at, coalesce(r.last_activity_at, r.started_at)) < v_started - interval '6 hours';

  INSERT INTO public.roster_import_runs (run_day, started_at, source)
  VALUES ((v_started AT TIME ZONE 'Asia/Manila')::date, v_started, 'runner')
  RETURNING run_id INTO v_run_id;

  RETURN v_run_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.begin_roster_import_run() FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.begin_roster_import_run() TO service_role;

-- ============================================================================================================
-- 6. postcondition (catalog only; this migration's own objects)
-- ============================================================================================================
-- replay-ok: reads only catalog entries this migration just created or re-created; it names no production row and holds on a from-zero replay exactly as on production.
DO $post_old_site$
DECLARE
  v_bad text := '';
  r record;
BEGIN
  IF (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = '_reseed_employees_run') <> 1 THEN
    v_bad := v_bad || 'there is not exactly one _reseed_employees_run; ';
  END IF;
  FOR r IN SELECT p.oid::regprocedure AS sig, p.proname, p.prosecdef, p.proconfig, p.proacl FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace
              AND p.proname IN ('_reseed_employees_run', 'submit_accessibility_report', '_old_site_norm_phone', '_old_site_norm_civil') LOOP
    IF r.proacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(r.proacl) a WHERE a.grantee = 0 OR a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'anon')) THEN
      v_bad := v_bad || r.sig || ' is executable by PUBLIC or anon; ';
    END IF;
    IF r.proname = '_reseed_employees_run' AND (NOT r.prosecdef
       OR NOT (r.proconfig @> ARRAY['search_path=public', 'statement_timeout=600s'])
       OR EXISTS (SELECT 1 FROM aclexplode(r.proacl) a WHERE a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'authenticated'))) THEN
      v_bad := v_bad || r.sig || ' lost its SECURITY DEFINER / SET clauses or is executable by authenticated; ';
    END IF;
    IF r.proname = 'submit_accessibility_report' AND (NOT r.prosecdef OR NOT (r.proconfig @> ARRAY['search_path=public', 'lock_timeout=5s'])
       OR NOT EXISTS (SELECT 1 FROM aclexplode(r.proacl) a WHERE a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'authenticated'))) THEN
      v_bad := v_bad || r.sig || ' lost its SECURITY DEFINER / SET clauses or authenticated can no longer run it; ';
    END IF;
  END LOOP;
  FOR r IN SELECT c.oid, c.relname, c.relrowsecurity, c.relacl FROM pg_class c
            WHERE c.relnamespace = 'public'::regnamespace AND c.relname IN ('old_site_guard_details', 'old_site_diff_marks') LOOP
    IF NOT r.relrowsecurity THEN v_bad := v_bad || r.relname || ' has RLS off; '; END IF;
    IF r.relacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(r.relacl) a
                                    WHERE a.grantee = 0 OR a.grantee IN (SELECT oid FROM pg_roles WHERE rolname IN ('anon', 'authenticated'))) THEN
      v_bad := v_bad || r.relname || ' has a PUBLIC, anon or authenticated grant; ';
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.accessibility_reports'::regclass
                  AND t.tgname = 'trg_accessibility_reports_confirmation_guard' AND t.tgenabled = 'O') THEN
    v_bad := v_bad || 'the accessibility_reports guard trigger is missing or disabled; ';
  END IF;
  IF v_bad <> '' THEN RAISE EXCEPTION 'old-site protection postcondition failed: %', v_bad; END IF;
END
$post_old_site$;
