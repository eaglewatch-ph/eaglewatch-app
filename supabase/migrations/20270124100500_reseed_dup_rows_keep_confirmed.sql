-- 20270124100500_reseed_dup_rows_keep_confirmed.sql
--
-- The roster import no longer overwrites a guard-confirmed contact number / civil status every week when the old site exports two rows for one guard (#2587, #2523).
--
-- WHY. _reseed_employees_run keeps a phone / civil status the guard confirmed AFTER the day the old site's value was first seen ("since", rule 2 of 20261231300000). The old site
-- exports two rows for one guard (one matched by code, one by name) every week, and a guard whose readable cells DISAGREE inside the chunk got since = the export day for every such
-- row. A confirmation made between two exports therefore never qualified, and the import put the old site's value back over the guard's confirmed one EVERY week, although the old
-- site had not changed (civil status the same way).
--
-- WHAT CHANGES.
--   1. public.old_site_guard_details gets contact_seen jsonb and civil_seen jsonb (NOT NULL, default '{}'): the SET of readable old-site values the run saw for the guard, as an object
--      normalised value (_old_site_norm_phone / _old_site_norm_civil) -> the day it was first seen ('YYYY-MM-DD'). Existing rows are backfilled once from their own winner:
--      {norm(contact_number): contact_since} when the cell is readable, else {} (civil status the same). The winner columns (contact_number, contact_since, civil_status,
--      civil_status_since) are saved exactly as before.
--   2. public._reseed_employees_run is the 20270121150500 body byte for byte except the hunks below (a), (b), (c), (d).
--      (a) since, per guard and field. The guard's rows are UNCHANGED this run when every readable (normalised) value among this chunk's rows and the set the run's EARLIER chunks already
--          saved (an apply only: import_run_id = the run's) is present in the PREVIOUS run's set: the newest row of an EARLIER run (import_run_id < the run's, never the run's own chunk; a dry
--          run with no run id reads every run, as before) whose set for that field is not empty, WHATEVER ITS STATUS (a failed or open run counts like a finished one: the rule 2 of the
--          20261231300000 header and of the 20270121150500 body; owner 2026-11-23 "the sheet wins after a failed run" stays; the 2026-12-07 failed-run rule is not in this migration). UNCHANGED: each readable row is dated by ITS OWN value in that set (its saved since):
--          the #2587 / #2523 fix. CHANGED (any value the old site shows for the first time): every readable row of the guard is dated to the export day, so the sheet's winner is written unless
--          the guard's confirmation is newer than that export day (today's behaviour for a real change). The test reads the whole guard, never the one row, so one chunk and two chunks, and any
--          row order, end the same way, including a field that was blank before the run (d): [new C, old A] ends on A and [old A, new C] on C whether sent as one chunk or split. A row whose cell is unreadable keeps the old rule (the since of
--          the last readable winner, else the export day). The "readable cells disagree inside the chunk = export day" branch is gone.
--      (b) save: the INSERT also writes the run's set (every readable row's normalised value -> its since as computed above, so a CHANGED guard saves the export day for each of its values; rows
--          resolved to one employee merge; a guard the chunk inserts: the export day); ON CONFLICT (a later chunk of the same run) merges the two objects (old || new).
--      (c) after the save, a guard CHANGED this run (the test of (a), judged per field) has every value it holds in the run's set re-dated to the export day: a later chunk that finds a new
--          value re-dates the values an earlier chunk of the run saved with their old day (the merge in (b) only adds the chunk's own keys), so [old A, new C] saved over two chunks holds
--          the same set as in one chunk. Two new columns of the temp table _roster_in (contact_changed, civil_changed) carry the test's result from (a) to this step.
--      (d) a field the run itself filled. The rule, per guard and field (phone, civil status): within one run, a value the run itself put into an empty field counts as empty for the run's
--          later chunks, unless the guard filed a qualifying report after that value became visible. Without it a split run would end on another value than one chunk (the earlier chunk's value
--          would look guard-confirmed and protect itself against the later rows). "The run itself put": the field's current text is EXACTLY the text a chunk of this run wrote while the field
--          counted as empty (really empty, or the run's own value); any outside edit that changes the text ends it (HR's edits are trusted, as in the core: ewiapp's CURRENT value stays).
--          "Became visible": the save time of the chunk that last changed the field's VALUE to it; a later chunk that writes the same value again (the same number in any format) keeps the
--          earlier time, so a confirmation filed in between still counts. Everything else is the core rule: a field that was not empty when the run reached it has one since per saved set,
--          so every chunk decides the same way.
--          Mechanism: two new nullable text columns of old_site_guard_details, contact_written and civil_written, hold the exact text this run wrote into the field while it counted as empty
--          (NULL = the run does not own the field), and contact_written_at / civil_written_at (two new nullable timestamptz columns) the save time of the chunk that last changed the field's
--          value to it (clock_timestamp() taken by the save itself, after every employee write of the chunk). The protection step reads them per field: owned = written is set AND the
--          employee's field is exactly that text AND the guard's latest qualifying report is not newer than written_at; blank = the field is empty OR owned (the protection tests keep reading
--          blank; "empty" here, in every emptiness test of this hunk, = NULL or only the characters Python's str.strip() removes, the same class _old_site_norm_civil trims with (inline regex x IS NULL OR x ~ '^[...]*$'; never btrim, whose default strips spaces only).
--          Before any employee write the chunk then sets, per guard (all its rows agree), the text it WRITES: nothing when the field is not blank; the winner when that is non-blank after
--          trimming (the text the employee update writes, never the raw old-site cell: the RPC takes the parsed and the raw fields independently); the old text when the winner is NULL and the run
--          owns the field (the chunk writes nothing and the field still holds the run's text); else nothing (a whitespace-only winner is no write). It keeps the earlier time only when the run owned the
--          field and the new text is the same value as the old one (phone: the same normalised number and no second number in either; civil status: the same normalised status). The save
--          writes contact_written / civil_written (a guard the chunk inserts: the inserted text when non-blank, stamped with the save) and the ON CONFLICT takes the later chunk's text and time.
--          Four columns of the temp table _roster_in per field (contact_owned / civil_owned, contact_blank / civil_blank, contact_written_old / civil_written_old, contact_written_new / civil_written_new)
--          and one flag (contact_keep_at / civil_keep_at) carry the result to the save. No backfill (only the run's own rows are read).
--          Known limits (no code): (L1) an outside edit that types exactly the run's text between two chunks reads as the run's own write; (L2) a report filed between a chunk's save and its commit
--          confirms the write the guard has not seen yet (the guard still sees the old field, which no timestamp taken inside the transaction can close; the report RPC waits on the import's lock).
--      Winner selection, the protection test, os_conflict reporting, both SET clauses, the signature, SECURITY DEFINER and the service-role-only ACL are unchanged.
--
-- Walk-through (pgTAP, supabase/tests/reseed_protect_confirmed_details.test.sql): week 1 rows A + B -> set {A: d1, B: d1}; the guard confirms C after d1; week 2 the same two rows (either
-- order, one chunk or two) -> unchanged, both dated d1 -> protected, the guard keeps C; week 3 shows a NEW value D in place of B -> changed, every row dated d3, and when the winner is D (or A) and
-- the confirmation is older than d3 the winner is written. Pair [new C, old A] over one chunk or two: A written both ways; [old A, new C]: C written both ways.
--
-- Known limit (no code for it): an outside edit between two chunks of a run that types the SAME number (civil status) the earlier chunk wrote is read as the run's own write.
--
-- Known transition (no code for it): rows saved before this migration hold only their winner (the 20270121150500 body saved the winner of a pair, never the loser), so the backfill gives a guard
-- whose two rows disagreed the set {winner: its day}. The FIRST import after the deploy therefore finds the loser of EVERY such pair new: the guard is CHANGED, every row is dated to that
-- export day, and the sheet's winner can still be written over a number / civil status the guard confirmed between the two exports, in one chunk as well as split over two. That run
-- saves the full set, so from the SECOND import after the deploy on the fix holds. Check #2587 / #2523 on the second import, not the first.
--
-- PRE-CHECK on production before applying (the DO blocks below refuse a mismatch): the live body must be the 20270121150500 one (md5 of the text between the dollar-quote tags, leading
-- and trailing newline included):
--   select md5(prosrc) from pg_proc where oid = 'public._reseed_employees_run(jsonb, boolean, date, bigint)'::regprocedure;   -- must equal ee545562a0c9fea4b1fbe56a2c925f09. A mismatch = STOP.
-- The migration also refuses while a roster import run is open and alive (started or touched in the last 6 hours) and closes stale ones under the apply lock, as 20270117110500 does (an
-- import chunk already running the old body would otherwise save rows with an empty set after the backfill); re-apply once the run is finished.
-- Verify the effect afterwards: old_site_guard_details has contact_seen and civil_seen (jsonb, NOT NULL) and contact_written and civil_written (text, nullable) and contact_written_at and civil_written_at (timestamptz, nullable); exactly one _reseed_employees_run, the (jsonb, boolean, date, bigint) one, prosecdef true,
-- proconfig {search_path=public, statement_timeout=600s}, proacl exactly postgres + service_role, md5(prosrc) = 60f6f7adf147f17e80d2d84478ad70c0; no row with a readable contact_number and an empty contact_seen.
--
-- ROLLBACK (owner's go only; the columns may stay, nothing else reads them): re-create the 20270121150500 statement and its ACL:
-- sed -n '112,1474p' supabase/migrations/20270121150500_store_merge_not_app_transfer.sql

-- replay-ok: refuses only when the live function is not the 20270121150500 body; a from-zero replay reaches this file with exactly that body.
DO $pre$
BEGIN
  IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid = 'public._reseed_employees_run(jsonb, boolean, date, bigint)'::regprocedure) IS DISTINCT FROM 'ee545562a0c9fea4b1fbe56a2c925f09' THEN
    RAISE EXCEPTION '20270124100500: _reseed_employees_run is not the 20270121150500 body; restate from the current definition';
  END IF;
END
$pre$;

-- replay-ok: the only raise is for a roster_import_runs row still open and alive (started or touched in the last 6 hours); a from-zero replay has no run rows at all, so it never raises (and closes nothing).
DO $guard$
DECLARE
  v_started timestamptz := clock_timestamp();
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('roster_import_apply'));
  -- Close every run idle for more than 6 hours exactly as begin_roster_import_run does (20261231300000), under the same lock: the old body accepts any unfinished
  -- newest run with no idle cutoff, so a chunk of such a run that waits on this lock must find the run FINISHED when it gets it (its statement reads the run row
  -- with a fresh snapshot and raises 'already finished') instead of saving rows with an empty set after the backfill.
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
  IF EXISTS (SELECT 1 FROM public.roster_import_runs r WHERE r.finished_at IS NULL AND greatest(r.started_at, coalesce(r.last_activity_at, r.started_at)) >= v_started - interval '6 hours') THEN
    RAISE EXCEPTION '20270124100500: a roster import run is still open (started or touched in the last 6 hours); finish it, then apply this migration again' USING ERRCODE = '55006';
  END IF;
END
$guard$;

-- table-grant-ok: no new table; the two columns inherit old_site_guard_details' grants (RLS on, no policy, service_role SELECT only; written by the SECURITY DEFINER import function).
ALTER TABLE public.old_site_guard_details ADD COLUMN IF NOT EXISTS contact_seen jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE public.old_site_guard_details ADD COLUMN IF NOT EXISTS civil_seen jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE public.old_site_guard_details ADD COLUMN IF NOT EXISTS contact_written text;
ALTER TABLE public.old_site_guard_details ADD COLUMN IF NOT EXISTS civil_written text;
ALTER TABLE public.old_site_guard_details ADD COLUMN IF NOT EXISTS contact_written_at timestamptz;
ALTER TABLE public.old_site_guard_details ADD COLUMN IF NOT EXISTS civil_written_at timestamptz;
COMMENT ON COLUMN public.old_site_guard_details.contact_seen IS
  'The set of readable old-site phone values the run saw for the guard: normalised value (_old_site_norm_phone) -> the export day it was first seen (YYYY-MM-DD). The next run dates each row by its own value in the previous run''s set (20270124100500, #2587).';
COMMENT ON COLUMN public.old_site_guard_details.civil_seen IS
  'The set of readable old-site civil statuses the run saw for the guard: normalised value (_old_site_norm_civil) -> the export day it was first seen (YYYY-MM-DD) (20270124100500, #2523).';
COMMENT ON COLUMN public.old_site_guard_details.contact_written IS
  'The exact text this import run wrote into the employee''s contact number while the field counted as empty; NULL = the run does not own the field. Read only by later chunks of the SAME run (20270124100500, hunk d).';
COMMENT ON COLUMN public.old_site_guard_details.civil_written IS
  'The exact text this import run wrote into the employee''s civil status while the field counted as empty; NULL = the run does not own the field. Read only by later chunks of the SAME run (20270124100500, hunk d).';
COMMENT ON COLUMN public.old_site_guard_details.contact_written_at IS
  'The save time (clock_timestamp()) of the chunk that last changed the field''s value to contact_written; a later chunk that writes the same value keeps it; NULL when contact_written is NULL. Read only by later chunks of the SAME run (20270124100500, hunk d).';
COMMENT ON COLUMN public.old_site_guard_details.civil_written_at IS
  'The save time (clock_timestamp()) of the chunk that last changed the field''s value to civil_written; a later chunk that writes the same value keeps it; NULL when civil_written is NULL. Read only by later chunks of the SAME run (20270124100500, hunk d).';

-- one-time backfill: a row saved before this migration knows only its winner
UPDATE public.old_site_guard_details SET
  contact_seen = CASE WHEN public._old_site_phone_readable(contact_number)
                      THEN jsonb_build_object(public._old_site_norm_phone(contact_number), to_char(COALESCE(contact_since, export_day), 'YYYY-MM-DD')) ELSE '{}'::jsonb END,
  civil_seen   = CASE WHEN public._old_site_civil_readable(civil_status)
                      THEN jsonb_build_object(public._old_site_norm_civil(civil_status), to_char(COALESCE(civil_status_since, export_day), 'YYYY-MM-DD')) ELSE '{}'::jsonb END
 WHERE contact_seen = '{}'::jsonb AND civil_seen = '{}'::jsonb;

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
  -- app-status protection (20270117110500): guards kept as the app has them, and up to 12 of them for the report
  v_app_kept   int := 0;
  v_samp_app   jsonb := '[]'::jsonb;
  -- 20270120100500 (#2945): the highest employees_detachment_audit id before this chunk's writes, the terminal guards its clear emptied, and the ids its INSERT created
  v_det_floor    bigint := 0;
  v_det_cleared  uuid[] := '{}';
  v_det_inserted uuid[] := '{}';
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
    -- 20270124100500: this guard's values are CHANGED this run (see the since step): the save re-dates the run's earlier-saved values to the export day
    contact_changed      boolean NOT NULL DEFAULT false,
    civil_changed        boolean NOT NULL DEFAULT false,
    -- 20270124100500 (hunk d), per field: owned = the field holds exactly the text an earlier chunk of THIS run wrote and no qualifying report is newer; blank = the field is empty or owned (what the
    -- protection tests read); written_old = the run's saved text; written_new = the text this chunk writes while blank (NULL = the run does not own the field after this chunk); keep_at = the save keeps the earlier time
    contact_owned        boolean NOT NULL DEFAULT false,
    civil_owned          boolean NOT NULL DEFAULT false,
    contact_blank        boolean NOT NULL DEFAULT false,
    civil_blank          boolean NOT NULL DEFAULT false,
    contact_written_old  text,
    civil_written_old    text,
    contact_written_new  text,
    civil_written_new    text,
    contact_keep_at      boolean NOT NULL DEFAULT false,
    civil_keep_at        boolean NOT NULL DEFAULT false,
    contact_protected    boolean NOT NULL DEFAULT false,
    civil_protected      boolean NOT NULL DEFAULT false,
    os_conflict          boolean NOT NULL DEFAULT false,
    -- the app changed this guard's status after the export day (not written by the import): the app's status, end date and detachment stay
    app_wins             boolean NOT NULL DEFAULT false,
    app_changed_on       date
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

  -- ── stores the sheet names (20270121150500, R2-B2 / R3-B1) ───────────────────────────────────────────────────────────
  -- a store merge deletes its source store: a chunk that names one now must not fail on the employees foreign key after earlier chunks committed. On apply the named stores are
  -- share-locked (FOR KEY SHARE, id order; a merge's delete of one waits for this chunk) AFTER the matched employee rows are locked above, the order merge_detachment uses (it locks
  -- the source employees, then the site row): the other order could deadlock a chunk with a merge. Then a store that no longer exists is read as no store, as the runner's
  -- per-chunk re-read does: an existing guard keeps the app's store (COALESCE below), a new one is inserted with none. This runs before anything reads or writes a store.
  -- A dry run takes no lock but reads the same.
  IF p_apply THEN
    PERFORM 1 FROM public.detachments d
     WHERE d.id IN (SELECT i.detachment_id FROM _roster_in i WHERE i.detachment_id IS NOT NULL)
     ORDER BY d.id FOR KEY SHARE;
  END IF;
  UPDATE _roster_in i SET detachment_id = NULL
   WHERE i.detachment_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.detachments d WHERE d.id = i.detachment_id);

  -- ── the app wins over an older sheet (20270117110500, #2588 / #1710) ──────────────────────────────────────────────────
  -- Read AFTER the row locks above (an apply), so a filing that committed first is seen and a later one waits for this chunk. A guard whose status was
  -- changed in the app on a Manila day AFTER the export day keeps the app's status, end date and detachment (the UPDATEs below), and gets no movement or
  -- return target. The same day is not after. An audit row the import wrote itself does not count: one recorded in roster_import_status_audit (the chunk
  -- inserts it in the same transaction as the flip stamp; older rows with direct evidence were backfilled once), or linked from roster_import_movements.
  IF p_export_day IS NOT NULL THEN
    UPDATE _roster_in i SET app_wins = true, app_changed_on = x.d
      FROM (SELECT u.employee_id, max(u.d) AS d
              FROM (SELECT a.employee_id, (a.changed_at AT TIME ZONE 'Asia/Manila')::date AS d
              FROM public.employees_status_audit a
             WHERE a.employee_id IN (SELECT j.matched_employee_id FROM _roster_in j WHERE j.matched_employee_id IS NOT NULL)
               AND (a.changed_at AT TIME ZONE 'Asia/Manila')::date > p_export_day
               AND NOT EXISTS (SELECT 1 FROM public.roster_import_status_audit w WHERE w.audit_id = a.id)
               AND NOT EXISTS (SELECT 1 FROM public.roster_import_movements m WHERE m.status_audit_id = a.id)
            -- 20270120100500 (#2945): a TRANSFER the app made after the export day counts the same: employees_detachment_audit (trigger on employees.detachment_id) rows the
            -- import did not stamp itself (import_run_id IS NULL); the later of the two Manila dates is the change date
            UNION ALL
            SELECT t.employee_id, (t.changed_at AT TIME ZONE 'Asia/Manila')::date
              FROM public.employees_detachment_audit t
             WHERE t.employee_id IN (SELECT j.matched_employee_id FROM _roster_in j WHERE j.matched_employee_id IS NOT NULL)
               AND (t.changed_at AT TIME ZONE 'Asia/Manila')::date > p_export_day
               AND t.import_run_id IS NULL
            -- 20270121150500 (#3078): ... and the repoint a store merge made is not a person's transfer (the audit row carries the merge's id, see log_employee_detachment_change)
               AND t.merge_id IS NULL) u
             GROUP BY u.employee_id) x
     WHERE i.matched_employee_id = x.employee_id;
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
    -- since = the day the old site's value last CHANGED, as far as the saved rows show (rule 2 of the header). Per guard and field the rows are UNCHANGED this run when every
    -- readable value among this chunk's rows AND the set this run's EARLIER chunks already saved (an apply only; a dry run has no own-run rows) is in the PREVIOUS run's saved set
    -- (value normalised -> the day it was first seen): the newest row of an earlier run (`<`, never the run's own chunk) whose set is not empty; a dry run has no run id and reads
    -- every run, the same previous state its apply sees. UNCHANGED: each readable row's since is the day its own value was first seen, so the two rows the old site exports for one
    -- guard every week keep their old day and a confirmation made between two exports still qualifies. CHANGED (a value the old site shows for the first time, in this chunk or an
    -- earlier chunk of the run): every readable row of the guard is dated to the export day. The test reads the whole guard, never the one row, so one chunk and two chunks, and any
    -- row order, end the same way. A row whose own cell is unreadable keeps the since of the last readable row (the newest row of ANY run up to this one whose winner cell is
    -- readable; none: its own day): A -> 'N/A' -> A does not reset it.
    UPDATE _roster_in i SET
      contact_since = CASE WHEN public._old_site_phone_readable(i.os_contact)
                           THEN CASE WHEN pcc.changed THEN p_export_day
                                     ELSE COALESCE((pcs.contact_seen ->> public._old_site_norm_phone(i.os_contact))::date, p_export_day) END
                           ELSE COALESCE(pc.contact_since, p_export_day) END,
      civil_since   = CASE WHEN public._old_site_civil_readable(i.os_civil)
                           THEN CASE WHEN pvc.changed THEN p_export_day
                                     ELSE COALESCE((pvs.civil_seen ->> public._old_site_norm_civil(i.os_civil))::date, p_export_day) END
                           ELSE COALESCE(pv.civil_status_since, p_export_day) END,
      contact_changed = pcc.changed,
      civil_changed   = pvc.changed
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
    LEFT JOIN LATERAL (
      SELECT s.contact_seen
        FROM public.old_site_guard_details s
       WHERE s.employee_id = e.id
         AND (p_import_run_id IS NULL OR s.import_run_id < p_import_run_id)
         AND s.contact_seen <> '{}'::jsonb
       ORDER BY s.import_run_id DESC
       LIMIT 1
    ) pcs ON true
    LEFT JOIN LATERAL (
      SELECT s.civil_seen
        FROM public.old_site_guard_details s
       WHERE s.employee_id = e.id
         AND (p_import_run_id IS NULL OR s.import_run_id < p_import_run_id)
         AND s.civil_seen <> '{}'::jsonb
       ORDER BY s.import_run_id DESC
       LIMIT 1
    ) pvs ON true
    LEFT JOIN LATERAL (
      SELECT EXISTS (
        SELECT 1
          FROM (SELECT public._old_site_norm_phone(j.os_contact) AS v
                  FROM _roster_in j
                 WHERE j.matched_employee_id = e.id AND public._old_site_phone_readable(j.os_contact)
                UNION ALL
                SELECT k.v
                  FROM public.old_site_guard_details s, jsonb_object_keys(s.contact_seen) AS k(v)
                 WHERE p_apply AND s.import_run_id = p_import_run_id AND s.employee_id = e.id) u
         WHERE (pcs.contact_seen ->> u.v) IS NULL) AS changed
    ) pcc ON true
    LEFT JOIN LATERAL (
      SELECT EXISTS (
        SELECT 1
          FROM (SELECT public._old_site_norm_civil(j.os_civil) AS v
                  FROM _roster_in j
                 WHERE j.matched_employee_id = e.id AND public._old_site_civil_readable(j.os_civil)
                UNION ALL
                SELECT k.v
                  FROM public.old_site_guard_details s, jsonb_object_keys(s.civil_seen) AS k(v)
                 WHERE p_apply AND s.import_run_id = p_import_run_id AND s.employee_id = e.id) u
         WHERE (pvs.civil_seen ->> u.v) IS NULL) AS changed
    ) pvc ON true
    WHERE e.id = i.matched_employee_id;

    -- protected = a value ewiapp holds that the sheet would replace with a DIFFERENT one, confirmed by the guard's own account(s) at or after the
    -- Manila midnight that ends the day the old site's value was first seen. The report's own words do not matter, a "no changes" report counts, and
    -- nothing is written back from a report: ewiapp's CURRENT value stays (a later HR edit therefore stays too).
    -- The guard's latest qualifying report: own account, dated now or earlier, not repaired by the pull-back above; the order is total (time, then id).
    -- The future test uses clock_timestamp(), never now(), so a report that committed while this chunk waited for the row lock still counts.
    -- Same first number, but ewiapp holds more (a second number the guard typed) and the guard's confirmation qualifies: the sheet's single number would
    -- delete it, so the incoming value is blanked (ewiapp's text stays) without counting as protected.
    -- 20270124100500 (hunk d): a field the run itself filled (its text is exactly what an earlier chunk of this run wrote into it, and no qualifying report is newer than that write) counts as blank
    -- here, so a later chunk decides as one chunk would; b.* is that test, evaluated before this chunk writes.
    UPDATE _roster_in i SET
      contact_owned       = b.contact_owned,
      civil_owned         = b.civil_owned,
      contact_blank       = b.contact_blank,
      civil_blank         = b.civil_blank,
      contact_written_old = r.contact_written,
      civil_written_old   = r.civil_written,
      contact_protected = (i.contact_number IS NOT NULL
                           AND NOT b.contact_blank
                           AND public._old_site_norm_phone(i.contact_number) IS DISTINCT FROM public._old_site_norm_phone(e.contact_number)
                           AND c.last_at IS NOT NULL
                           AND c.last_at >= (i.contact_since + 1)::timestamp AT TIME ZONE 'Asia/Manila'),
      civil_protected   = (i.civil_status IS NOT NULL
                           AND NOT b.civil_blank
                           AND public._old_site_norm_civil(i.civil_status) IS DISTINCT FROM public._old_site_norm_civil(e.civil_status)
                           AND c.last_at IS NOT NULL
                           AND c.last_at >= (i.civil_since + 1)::timestamp AT TIME ZONE 'Asia/Manila'),
      contact_number    = CASE WHEN i.contact_number IS NOT NULL
                                AND NOT b.contact_blank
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
    LEFT JOIN LATERAL (
      SELECT s.contact_written, s.civil_written, s.contact_written_at, s.civil_written_at
        FROM public.old_site_guard_details s
       WHERE p_apply AND s.import_run_id = p_import_run_id AND s.employee_id = e.id
    ) r ON true
    LEFT JOIN LATERAL (
      SELECT o.contact_owned, o.civil_owned,
             ((e.contact_number IS NULL OR e.contact_number ~ '^[ \t\n\r\f\v\u001c-\u001f\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]*$') OR o.contact_owned) AS contact_blank,
             ((e.civil_status IS NULL OR e.civil_status ~ '^[ \t\n\r\f\v\u001c-\u001f\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]*$') OR o.civil_owned) AS civil_blank
        FROM (SELECT COALESCE(r.contact_written IS NOT NULL AND e.contact_number = r.contact_written
                              AND (c.last_at IS NULL OR c.last_at < r.contact_written_at), false) AS contact_owned,
                     COALESCE(r.civil_written IS NOT NULL AND e.civil_status = r.civil_written
                              AND (c.last_at IS NULL OR c.last_at < r.civil_written_at), false) AS civil_owned) o
    ) b ON true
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

    -- what this chunk writes into a field the run owns or that is empty (after the protection and the one-value step above: i.contact_number / i.civil_status are exactly what the employee updates
    -- write, never the raw old-site cell): the winner when it is non-blank after trimming; the run's old text when the winner is NULL and the run owns the field (nothing is written, the field still
    -- holds it); nothing otherwise (not blank = the field is the app's; a whitespace-only winner is no write). The earlier save time stays only for an owned field whose text changes to the same value.
    UPDATE _roster_in i SET
      contact_written_new = n.cw,
      civil_written_new   = n.vw,
      contact_keep_at     = (i.contact_owned AND n.cw IS NOT NULL
                             AND (n.cw = i.contact_written_old
                                  OR (public._old_site_norm_phone(n.cw) IS NOT DISTINCT FROM public._old_site_norm_phone(i.contact_written_old)
                                      AND n.cw !~ ',[^0-9]*[0-9]' AND i.contact_written_old !~ ',[^0-9]*[0-9]'))),
      civil_keep_at       = (i.civil_owned AND n.vw IS NOT NULL
                             AND public._old_site_norm_civil(n.vw) IS NOT DISTINCT FROM public._old_site_norm_civil(i.civil_written_old))
    FROM (SELECT j.row_id,
                 CASE WHEN NOT j.contact_blank THEN NULL
                      WHEN (j.contact_number IS NOT NULL AND j.contact_number !~ '^[ \t\n\r\f\v\u001c-\u001f\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]*$') THEN j.contact_number
                      WHEN j.contact_number IS NULL AND j.contact_owned THEN j.contact_written_old END AS cw,
                 CASE WHEN NOT j.civil_blank THEN NULL
                      WHEN (j.civil_status IS NOT NULL AND j.civil_status !~ '^[ \t\n\r\f\v\u001c-\u001f\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]*$') THEN j.civil_status
                      WHEN j.civil_status IS NULL AND j.civil_owned THEN j.civil_written_old END AS vw
            FROM _roster_in j WHERE j.matched_employee_id IS NOT NULL) n
    WHERE n.row_id = i.row_id;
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

  -- the guards kept as the app has them whose sheet row would have changed the status, the end date or the detachment, each as the UPDATEs below would otherwise
  -- have written it (one entry per guard; the last sheet row's status; every guard, uncapped like the licence list)
  WITH k AS (
    SELECT e.id AS employee_id, e.guard_code, e.full_name, e.status AS app_status,
           (array_agg(i.status ORDER BY i.row_id DESC) FILTER (WHERE i.status IS NOT NULL))[1] AS sheet_status,
           max(i.app_changed_on) AS changed_on,
           e.detachment_id AS app_det_id,
           (array_agg(i.detachment_id ORDER BY i.row_id DESC) FILTER (WHERE i.detachment_id IS NOT NULL))[1] AS sheet_det_id
      FROM _roster_in i
      JOIN public.employees e ON e.id = i.matched_employee_id
     WHERE i.app_wins
     GROUP BY e.id, e.guard_code, e.full_name, e.status, e.detachment_id
    HAVING bool_or((i.status IS NOT NULL AND i.status IS DISTINCT FROM e.status)
                   OR (CASE WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                            THEN COALESCE(public._reseed_exit_date(
                                   COALESCE(i.status, e.status),
                                   COALESCE(i.date_hired, e.start_date),
                                   i.date_resigned, i.date_dismissed,
                                   i.date_backed_out, i.awol_date), e.end_date)
                            ELSE NULL END) IS DISTINCT FROM e.end_date
                   OR (NOT (COALESCE(i.status, e.status) = ANY(v_terminal))
                       AND i.detachment_id IS NOT NULL AND i.detachment_id IS DISTINCT FROM e.detachment_id))
  )
  SELECT (SELECT count(*)::int FROM k),
         COALESCE((SELECT jsonb_agg(jsonb_build_object('employee_id', s.employee_id, 'guard_code', s.guard_code, 'name', s.full_name, 'sheet_status', s.sheet_status,
                                                       'app_status', s.app_status, 'changed_on', s.changed_on,
                                                       'sheet_detachment', (SELECT d.name FROM public.detachments d WHERE d.id = s.sheet_det_id),
                                                       'app_detachment', (SELECT d.name FROM public.detachments d WHERE d.id = s.app_det_id)) ORDER BY s.guard_code)
                     FROM (SELECT * FROM k ORDER BY guard_code) s), '[]'::jsonb)
    INTO v_app_kept, v_samp_app;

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
    'status',           count(*) FILTER (WHERE NOT i.app_wins AND i.status IS NOT NULL AND i.status IS DISTINCT FROM e.status),
    'detachment',       count(*) FILTER (WHERE NOT i.app_wins AND i.detachment_id IS NOT NULL AND i.detachment_id IS DISTINCT FROM e.detachment_id
                                             AND COALESCE(i.status, e.status) <> ALL (v_terminal)),
    'detach_newly_set', count(*) FILTER (WHERE NOT i.app_wins AND i.detachment_id IS NOT NULL AND e.detachment_id IS NULL
                                             AND COALESCE(i.status, e.status) <> ALL (v_terminal)),
    'detach_moved',     count(*) FILTER (WHERE NOT i.app_wins AND i.detachment_id IS NOT NULL AND e.detachment_id IS NOT NULL AND i.detachment_id <> e.detachment_id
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
    'end_date',         count(*) FILTER (WHERE NOT i.app_wins AND (CASE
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
    WHERE NOT i.app_wins AND i.status IS NOT NULL AND i.status IS DISTINCT FROM e.status
    GROUP BY e.status, i.status
    ORDER BY count(*) DESC
  ) s;

  SELECT COALESCE(jsonb_agg(t), '[]'::jsonb) INTO v_samp_stat
  FROM (
    SELECT jsonb_build_object('guard_code', e.guard_code, 'name', e.full_name,
                              'old', e.status, 'new', i.status) AS t
    FROM _roster_in i
    JOIN public.employees e ON e.id = i.matched_employee_id
    WHERE NOT i.app_wins AND i.status IS NOT NULL AND i.status IS DISTINCT FROM e.status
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
    WHERE NOT i.app_wins
      AND i.detachment_id IS NOT NULL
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
    WHERE NOT i.app_wins AND x.d IS NOT NULL AND x.d IS DISTINCT FROM e.end_date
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
  WHERE NOT i.app_wins
    AND i.status IS NOT NULL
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
      AND r.review_status NOT IN ('cancelled', 'withdrawn')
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
  WHERE NOT i.app_wins
    AND i.status IN ('on_duty', 'borrowed')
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
  -- one entry per PERSON: two sheet rows that resolve to the same employee list (and count) them once (#2533); a row with no match stays one entry per sheet row
  SELECT COALESCE(jsonb_agg(jsonb_build_object('employee_id', x.eid, '_rid', x.rid, 'guard_code', x.code, 'name', x.nm, 'employee_type', x.typ, 'state', x.v, 'licence_expiry_date', x.exp)
                            ORDER BY x.code NULLS LAST, x.nm, x.rid), '[]'::jsonb), count(*)::int
    INTO v_lic_blocked, v_lic_total
    FROM (
      SELECT DISTINCT ON (e.id, CASE WHEN e.id IS NULL THEN i.row_id END)
             i.row_id AS rid,
             COALESCE(e.guard_code, i.guard_code) AS code, COALESCE(e.full_name, i.name) AS nm, COALESCE(e.employee_type, 'guard') AS typ,
             e.license_expiry_date AS exp, e.id AS eid,
             public.licence_posting_verdict(e.id, COALESCE(e.employee_type, 'guard'), COALESCE(e.is_placeholder, false), e.license_expiry_date, v_run_date) AS v
        FROM _roster_in i
        LEFT JOIN public.employees e ON e.id = i.matched_employee_id
       WHERE COALESCE(CASE WHEN i.app_wins THEN NULL ELSE i.status END, CASE WHEN e.id IS NULL THEN 'for_interview' ELSE e.status END) IN ('on_duty', 'borrowed', 'issued_assignment_order')
         AND public.licence_is_posting(e.status, e.detachment_id, COALESCE(CASE WHEN i.app_wins THEN NULL ELSE i.status END, e.status, 'for_interview'),
                                       CASE WHEN e.id IS NULL THEN i.detachment_id ELSE COALESCE(CASE WHEN i.app_wins THEN NULL ELSE i.detachment_id END, e.detachment_id) END, e.id IS NULL)
       ORDER BY e.id, CASE WHEN e.id IS NULL THEN i.row_id END, i.row_id
    ) x
   WHERE x.v IN ('expired', 'missing');

  IF p_apply THEN
    -- 20270120100500 (#2945): every guard of the chunk is row-locked since the locks above, so an employees_detachment_audit row of one of them with an id above this one
    -- is written by this transaction's own statements below, never by the app (stamped as the import's at the end of the apply block)
    SELECT COALESCE(max(t.id), 0) INTO v_det_floor FROM public.employees_detachment_audit t;
    -- a bulk grant lets every row of THIS transaction through the employees trigger; deleted right after the terminal clear below (a failed run rolls it back)
    PERFORM public.licence_grant_internal('bulk', NULL, NULL, NULL, '_reseed_employees_run');
    UPDATE public.employees e SET
      status                  = CASE WHEN i.app_wins THEN e.status ELSE COALESCE(i.status, e.status) END,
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
                                  WHEN i.app_wins THEN e.end_date
                                  WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                  THEN COALESCE(
                                         public._reseed_exit_date(
                                           COALESCE(i.status, e.status),
                                           COALESCE(i.date_hired, e.start_date),
                                           i.date_resigned, i.date_dismissed,
                                           i.date_backed_out, i.awol_date),
                                         e.end_date)
                                  ELSE NULL END,
      detachment_id           = CASE WHEN i.app_wins OR COALESCE(i.status, e.status) = ANY(v_terminal)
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
      status                  = CASE WHEN i.app_wins THEN e.status ELSE COALESCE(i.status, e.status) END,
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
                                  WHEN i.app_wins THEN e.end_date
                                  WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                  THEN COALESCE(
                                         public._reseed_exit_date(
                                           COALESCE(i.status, e.status),
                                           COALESCE(i.date_hired, e.start_date),
                                           i.date_resigned, i.date_dismissed,
                                           i.date_backed_out, i.awol_date),
                                         e.end_date)
                                  ELSE NULL END,
      detachment_id           = CASE WHEN i.app_wins OR COALESCE(i.status, e.status) = ANY(v_terminal)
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
      status                  = CASE WHEN i.app_wins THEN e.status ELSE COALESCE(i.status, e.status) END,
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
                                  WHEN i.app_wins THEN e.end_date
                                  WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                  THEN COALESCE(
                                         public._reseed_exit_date(
                                           COALESCE(i.status, e.status),
                                           COALESCE(i.date_hired, e.start_date),
                                           i.date_resigned, i.date_dismissed,
                                           i.date_backed_out, i.awol_date),
                                         e.end_date)
                                  ELSE NULL END,
      detachment_id           = CASE WHEN i.app_wins OR COALESCE(i.status, e.status) = ANY(v_terminal)
                                     THEN e.detachment_id
                                     ELSE COALESCE(i.detachment_id, e.detachment_id) END,
      previous_guard_codes    = (
        SELECT COALESCE(array_agg(DISTINCT c ORDER BY c DESC), '{}')
        FROM unnest(COALESCE(e.previous_guard_codes, '{}'::text[]) || COALESCE(i.prev_codes, '{}'::text[])) c
        WHERE c IS NOT NULL AND c <> '' AND c <> COALESCE(e.guard_code, '')
      )
    FROM _roster_in i
    WHERE i.matched_employee_id = e.id AND i.match_via = 'name';

    -- R3-B3: every row this INSERT creates gets its employee id here, before the INSERT, and the INSERT uses it: the input row and the new guard are tied one to one, so two
    -- new guards with the same name are never taken for each other by the prior-code markers, the movement filing or the licence list
    UPDATE _roster_in i SET inserted_employee_id = gen_random_uuid()
    WHERE i.matched_employee_id IS NULL
      AND (i.guard_code IS NOT NULL OR i.name IS NOT NULL);

    -- 20270120100500 (#2945, R1-B2): the ids this INSERT created are kept, so the terminal clear, the prior-code lookup and the audit stamp below act on exactly these
    -- guards; a same-name guard hired in the app while this chunk ran (committed after the name match) is never taken for one of them
    WITH ins AS (
    INSERT INTO public.employees (
      id, employee_type, guard_code, full_name, status,
      birth_date, height_feet, height_inches, gender, civil_status, religion,
      educational_attainment, contact_number, email,
      street, city, detachment_id,
      sss_number, bir_tin, philhealth_prn, atm_number, with_atm, net_worth,
      start_date, end_date, previous_guard_codes
    )
    SELECT
      i.inserted_employee_id, 'guard', i.guard_code, i.name, COALESCE(i.status, 'for_interview'),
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
      AND (i.guard_code IS NOT NULL OR i.name IS NOT NULL)
    RETURNING id)
    SELECT COALESCE(array_agg(ins.id), '{}') INTO v_det_inserted FROM ins;

    WITH cleared AS (
    UPDATE public.employees e
    SET detachment_id = NULL
    FROM _roster_in i
    WHERE i.matched_employee_id IS NULL
      AND e.id = i.inserted_employee_id
      AND e.id = ANY(v_det_inserted)
      AND e.status = ANY(v_terminal)
      AND e.detachment_id IS NOT NULL
    RETURNING e.id)
    SELECT COALESCE(array_agg(c.id), '{}') INTO v_det_cleared FROM cleared c;

    -- the last statement that writes status / store: the bulk grant ends here
    DELETE FROM public.licence_posting_grants WHERE txid = txid_current() AND kind = 'bulk';

    -- ── prior-code markers: mint ────────────────────────────────────────────
    -- Deliberately AFTER the terminal-detachment clear above, and writing to a
    -- SEPARATE column: that statement (and the INSERT before it) select rows by
    -- `matched_employee_id IS NULL`, so reusing matched_employee_id to hold the
    -- new ids would silently turn both into no-ops on a future edit.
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
    -- The re-stamped rows are recorded as the import's own, in this same transaction (20270117110500): the app-wins read above tells them from a service-role
    -- change by something else by this record, never by a time window. v_flip_at is a moment taken inside this call, so it isolates exactly these rows.
    INSERT INTO public.roster_import_status_audit (audit_id, run_id)
    SELECT a.id, p_import_run_id
      FROM public.employees_status_audit a
     WHERE a.changed_at = v_flip_at
       AND a.changed_by IS NULL
       AND a.employee_id IN (SELECT i.matched_employee_id FROM _roster_in i WHERE i.matched_employee_id IS NOT NULL)
    ON CONFLICT (audit_id) DO NOTHING;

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
            AND r.review_status NOT IN ('cancelled', 'withdrawn')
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
    -- 20270124100500 (#2587, #2523): contact_seen / civil_seen = the guard's SET of readable values this run saw, each with its since (rows resolved to one employee merge; the
    -- same value twice has one since); a later chunk of the run adds its values (old || new). Rule 2 reads the previous run's set; a later chunk of the same run reads this run's set
    -- only to tell whether a value is new (the CHANGED test above).
    INSERT INTO public.old_site_guard_details
      (import_run_id, employee_id, contact_number, civil_status, street, city, contact_since, civil_status_since, export_day, contact_seen, civil_seen, contact_written, civil_written, captured_at, contact_written_at, civil_written_at)
    SELECT p_import_run_id, x.emp,
           (array_agg(x.os_contact ORDER BY public._old_site_phone_readable(x.os_contact) DESC, x.row_id DESC))[1],
           (array_agg(x.os_civil   ORDER BY public._old_site_civil_readable(x.os_civil) DESC,   x.row_id DESC))[1],
           (array_agg(x.os_street ORDER BY x.row_id DESC))[1], (array_agg(x.os_city ORDER BY x.row_id DESC))[1],
           (array_agg(x.c_since ORDER BY public._old_site_phone_readable(x.os_contact) DESC, x.row_id DESC))[1],
           (array_agg(x.s_since ORDER BY public._old_site_civil_readable(x.os_civil) DESC,   x.row_id DESC))[1],
           p_export_day,
           COALESCE(jsonb_object_agg(public._old_site_norm_phone(x.os_contact), to_char(x.c_since, 'YYYY-MM-DD')) FILTER (WHERE public._old_site_phone_readable(x.os_contact)), '{}'::jsonb),
           COALESCE(jsonb_object_agg(public._old_site_norm_civil(x.os_civil), to_char(x.s_since, 'YYYY-MM-DD')) FILTER (WHERE public._old_site_civil_readable(x.os_civil)), '{}'::jsonb),
           (array_agg(x.c_written ORDER BY x.row_id DESC))[1], (array_agg(x.s_written ORDER BY x.row_id DESC))[1],
           -- the time of this save, after every employee write of the chunk (not now(), the chunk's start): a guard report filed while the chunk was still running does not confirm its write
           clock_timestamp(),
           CASE WHEN (array_agg(x.c_written ORDER BY x.row_id DESC))[1] IS NULL THEN NULL ELSE clock_timestamp() END,
           CASE WHEN (array_agg(x.s_written ORDER BY x.row_id DESC))[1] IS NULL THEN NULL ELSE clock_timestamp() END
      FROM (
        SELECT COALESCE(i.matched_employee_id, i.inserted_employee_id) AS emp, i.row_id,
               i.os_contact, i.os_civil, i.os_street, i.os_city,
               CASE WHEN i.matched_employee_id IS NULL THEN p_export_day ELSE i.contact_since END AS c_since,
               CASE WHEN i.matched_employee_id IS NULL THEN p_export_day ELSE i.civil_since END   AS s_since,
               -- the text the run wrote: a matched guard's was decided above; a guard the chunk inserts is written exactly i.contact_number / i.civil_status (nothing when blank after trimming)
               CASE WHEN i.matched_employee_id IS NULL THEN (CASE WHEN (i.contact_number IS NOT NULL AND i.contact_number !~ '^[ \t\n\r\f\v\u001c-\u001f\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]*$') THEN i.contact_number END) ELSE i.contact_written_new END AS c_written,
               CASE WHEN i.matched_employee_id IS NULL THEN (CASE WHEN (i.civil_status IS NOT NULL AND i.civil_status !~ '^[ \t\n\r\f\v\u001c-\u001f\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]*$') THEN i.civil_status END) ELSE i.civil_written_new END AS s_written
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
      contact_seen       = old_site_guard_details.contact_seen || EXCLUDED.contact_seen,
      civil_seen         = old_site_guard_details.civil_seen || EXCLUDED.civil_seen,
      contact_written    = EXCLUDED.contact_written,
      civil_written      = EXCLUDED.civil_written,
      captured_at        = clock_timestamp(),
      -- hunk d: the save time of the chunk that last changed the field's value to the run's text; a later chunk that writes the same value keeps it (decided above per row: keep_at), so a guard's
      -- confirmation of the visible value never looks older than a save that only repeated it; NULL when the run does not own the field
      contact_written_at = CASE WHEN EXCLUDED.contact_written IS NULL THEN NULL
                                WHEN EXISTS (SELECT 1 FROM _roster_in j WHERE j.matched_employee_id = EXCLUDED.employee_id AND j.contact_keep_at)
                                THEN old_site_guard_details.contact_written_at ELSE clock_timestamp() END,
      civil_written_at   = CASE WHEN EXCLUDED.civil_written IS NULL THEN NULL
                                WHEN EXISTS (SELECT 1 FROM _roster_in j WHERE j.matched_employee_id = EXCLUDED.employee_id AND j.civil_keep_at)
                                THEN old_site_guard_details.civil_written_at ELSE clock_timestamp() END;

    -- 20270124100500 (R1-B2): a guard CHANGED this run has EVERY value it holds dated to the export day, whichever chunk saved it first: a later chunk that finds a new value re-dates
    -- the values an earlier chunk of the run saved with their old day (the ON CONFLICT merge above only adds this chunk's keys), so one chunk and two chunks save the same set.
    UPDATE public.old_site_guard_details g SET
      contact_seen = CASE WHEN f.contact_changed
                          THEN (SELECT COALESCE(jsonb_object_agg(k.v, to_char(p_export_day, 'YYYY-MM-DD')), '{}'::jsonb) FROM jsonb_object_keys(g.contact_seen) AS k(v))
                          ELSE g.contact_seen END,
      civil_seen   = CASE WHEN f.civil_changed
                          THEN (SELECT COALESCE(jsonb_object_agg(k.v, to_char(p_export_day, 'YYYY-MM-DD')), '{}'::jsonb) FROM jsonb_object_keys(g.civil_seen) AS k(v))
                          ELSE g.civil_seen END
      FROM (SELECT i.matched_employee_id AS emp, bool_or(i.contact_changed) AS contact_changed, bool_or(i.civil_changed) AS civil_changed
              FROM _roster_in i
             WHERE i.matched_employee_id IS NOT NULL
             GROUP BY i.matched_employee_id) f
     WHERE g.import_run_id = p_import_run_id AND g.employee_id = f.emp AND (f.contact_changed OR f.civil_changed);

    -- 20270120100500 (#2945): the detachment moves this chunk made are the import's, not the app's: stamped with the run id in the same transaction, after every write that can
    -- move a guard (the three UPDATE branches, the terminal clear, the movement filings and their triggers), so a later chunk or run never reads them as an app transfer.
    UPDATE public.employees_detachment_audit t
       SET import_run_id = p_import_run_id
     WHERE t.id > v_det_floor
       AND t.import_run_id IS NULL
       AND (t.employee_id IN (SELECT COALESCE(i.matched_employee_id, i.inserted_employee_id) FROM _roster_in i
                               WHERE COALESCE(i.matched_employee_id, i.inserted_employee_id) IS NOT NULL)
            OR (t.employee_id = ANY(v_det_cleared) AND t.new_detachment_id IS NULL));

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

  -- 20270121150500 (R2-B3): a guard THIS chunk inserted is listed with no employee id (the list is read before the insert); its id is known now, so put it in and the runner
  -- tells it apart from whoever holds its code in a later chunk. _rid (the sheet row) is dropped on every path; a dry run, or a sheet row that created no guard, keeps null.
  SELECT COALESCE(jsonb_agg(CASE WHEN l.value->>'employee_id' IS NULL
                                 THEN (l.value - '_rid') || jsonb_build_object('employee_id', (SELECT i.inserted_employee_id FROM _roster_in i WHERE i.row_id = (l.value->>'_rid')::int))
                                 ELSE l.value - '_rid' END ORDER BY l.ord), '[]'::jsonb)
    INTO v_lic_blocked
    FROM jsonb_array_elements(v_lic_blocked) WITH ORDINALITY AS l(value, ord);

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
    -- guards kept as the app has them: the app changed their status after the export day (20270117110500)
    'app_status_kept', jsonb_build_object('guards', v_app_kept),
    'old_site_conflicts', v_conf,
    'samples', jsonb_build_object('status', v_samp_stat, 'detachment', v_samp_det,
                                  'code_suppressed', v_samp_code, 'exit_date', v_samp_exit,
                                  'movements', v_samp_mv, 'returns', v_samp_ret,
                                  'protected', v_samp_prot, 'old_site_conflicts', v_samp_conf,
                                  'app_status_kept', v_samp_app),
    'post', v_post
  );
END;
$function$;

REVOKE ALL ON FUNCTION public._reseed_employees_run(jsonb, boolean, date, bigint) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public._reseed_employees_run(jsonb, boolean, date, bigint) TO service_role;
