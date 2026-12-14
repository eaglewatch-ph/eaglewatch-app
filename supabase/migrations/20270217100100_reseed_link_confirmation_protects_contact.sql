-- 20270217100100_reseed_link_confirmation_protects_contact.sql
--
-- The roster import keeps a contact number an admin replaced while linking a sign-up, exactly like one the guard confirmed on the Accessibility form.
--
-- WHY. See 20270217100000_link_replace_records_contact_confirmation.sql: the link now writes a row to employee_contact_confirmations; the import has to read it.
--
-- WHAT CHANGES. public._reseed_employees_run is edited IN PLACE on the live body (hot-function shape: read prosrc, bail when the edit is present, RAISE when an anchor is gone, assert the
-- byte delta, restate every SET and the signature defaults). Four hunks, all about the CONTACT number:
--   (a) a second lateral join `k` next to the accessibility lateral `c`: the employee's newest employee_contact_confirmations.confirmed_at that is not in the future (<= clock_timestamp(),
--       as `c` does for reports).
--   (b) contact_protected tests GREATEST(c.last_at, k.confirmed_at) instead of c.last_at: the same sticky rule as before (owner 2026-11-23): the confirmation must come AFTER the export day
--       the old site's value was first seen (>= the Manila midnight that ends contact_since), and the import's value must differ from the app's. A confirmation on or before that day, or none, protects nothing.
--   (c) the comma-value branch (`contact_number = CASE ... THEN NULL`, the app holds "0917.., 0918.." and the old site's first number equals it) reads the same GREATEST.
--   (d) contact_owned (a number this run itself filled, still the run's text) is released by GREATEST(c.last_at, k.confirmed_at) < contact_written_at, not by c.last_at alone: a link that
--       stored a number after the run's write releases the run's ownership just as a newer guard report does, so a later chunk of the same run does not treat a confirmed number as blank.
-- Civil status is NOT touched: civil_protected, civil_owned and the `c` lateral stay accessibility-only.
-- Everything else (winner selection, since, the snapshot, counters and their output keys, both SET clauses, the signature, SECURITY DEFINER and the service-role-only ACL) is unchanged.
--
-- ROLLBACK. Re-apply the body of 20270124100500_reseed_dup_rows_keep_confirmed.sql (CREATE OR REPLACE, same signature, same REVOKE / GRANT below). No data to undo.

DO $rebuild$
DECLARE
  v_src text;
  v_out text;
BEGIN
  SELECT p.prosrc INTO v_src FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = '_reseed_employees_run' AND p.pronargs = 4;
  IF v_src IS NULL THEN
    RAISE EXCEPTION '_reseed_employees_run does not exist: this migration edits it, it does not create it';
  END IF;

  IF position($probe$public.employee_contact_confirmations cc$probe$ IN v_src) > 0 THEN
    RAISE NOTICE '_reseed_employees_run already reads employee_contact_confirmations: skipping';
    RETURN;
  END IF;

  IF position($anchor$                           AND public._old_site_norm_phone(i.contact_number) IS DISTINCT FROM public._old_site_norm_phone(e.contact_number)
                           AND c.last_at IS NOT NULL
                           AND c.last_at >= (i.contact_since + 1)::timestamp AT TIME ZONE 'Asia/Manila'),
$anchor$ IN v_src) = 0
     OR position($anchor$                                AND public._old_site_norm_phone(i.contact_number) IS NOT DISTINCT FROM public._old_site_norm_phone(e.contact_number)
                                AND c.last_at IS NOT NULL
                                AND c.last_at >= (i.contact_since + 1)::timestamp AT TIME ZONE 'Asia/Manila'
$anchor$ IN v_src) = 0
     OR position($anchor$                              AND (c.last_at IS NULL OR c.last_at < r.contact_written_at), false) AS contact_owned,
$anchor$ IN v_src) = 0
     OR position($anchor$       ORDER BY ar.submitted_at DESC, ar.id DESC
       LIMIT 1
    ) c ON true
$anchor$ IN v_src) = 0 THEN
    RAISE EXCEPTION '_reseed_employees_run: a contact-protection anchor is not in the live body: it has been edited since this migration was written; regenerate the edit rather than forcing it';
  END IF;

  v_out := replace(v_src,
    $anchor$                           AND public._old_site_norm_phone(i.contact_number) IS DISTINCT FROM public._old_site_norm_phone(e.contact_number)
                           AND c.last_at IS NOT NULL
                           AND c.last_at >= (i.contact_since + 1)::timestamp AT TIME ZONE 'Asia/Manila'),
$anchor$,
    $edit$                           AND public._old_site_norm_phone(i.contact_number) IS DISTINCT FROM public._old_site_norm_phone(e.contact_number)
                           AND GREATEST(c.last_at, k.confirmed_at) IS NOT NULL
                           AND GREATEST(c.last_at, k.confirmed_at) >= (i.contact_since + 1)::timestamp AT TIME ZONE 'Asia/Manila'),
$edit$);
  v_out := replace(v_out,
    $anchor$                                AND public._old_site_norm_phone(i.contact_number) IS NOT DISTINCT FROM public._old_site_norm_phone(e.contact_number)
                                AND c.last_at IS NOT NULL
                                AND c.last_at >= (i.contact_since + 1)::timestamp AT TIME ZONE 'Asia/Manila'
$anchor$,
    $edit$                                AND public._old_site_norm_phone(i.contact_number) IS NOT DISTINCT FROM public._old_site_norm_phone(e.contact_number)
                                AND GREATEST(c.last_at, k.confirmed_at) IS NOT NULL
                                AND GREATEST(c.last_at, k.confirmed_at) >= (i.contact_since + 1)::timestamp AT TIME ZONE 'Asia/Manila'
$edit$);
  v_out := replace(v_out,
    $anchor$                              AND (c.last_at IS NULL OR c.last_at < r.contact_written_at), false) AS contact_owned,
$anchor$,
    $edit$                              AND (GREATEST(c.last_at, k.confirmed_at) IS NULL OR GREATEST(c.last_at, k.confirmed_at) < r.contact_written_at), false) AS contact_owned,
$edit$);
  v_out := replace(v_out,
    $anchor$       ORDER BY ar.submitted_at DESC, ar.id DESC
       LIMIT 1
    ) c ON true
$anchor$,
    $edit$       ORDER BY ar.submitted_at DESC, ar.id DESC
       LIMIT 1
    ) c ON true
    -- 20270217100100: an admin's link-time number counts as a contact confirmation too (contact number only; civil status reads `c` alone)
    LEFT JOIN LATERAL (
      SELECT cc.confirmed_at
        FROM public.employee_contact_confirmations cc
       WHERE cc.employee_id = e.id
         AND cc.confirmed_at <= clock_timestamp()
       ORDER BY cc.confirmed_at DESC, cc.id DESC
       LIMIT 1
    ) k ON true
$edit$);

  IF v_out = v_src THEN
    RAISE EXCEPTION '_reseed_employees_run: the replacements were a no-op';
  END IF;
  IF length(v_out) - length(v_src) <> 568 THEN
    RAISE EXCEPTION '_reseed_employees_run: the edit changed % bytes, expected 568', length(v_out) - length(v_src);
  END IF;

  -- CREATE OR REPLACE ... SET replaces the whole proconfig, and the argument defaults must be restated: every SET and default of the live function is carried.
  EXECUTE $head$CREATE OR REPLACE FUNCTION public._reseed_employees_run(payload jsonb, p_apply boolean DEFAULT false, p_export_day date DEFAULT NULL, p_import_run_id bigint DEFAULT NULL)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
 SET statement_timeout TO '600s'$head$ || ' AS ' || quote_literal(v_out);
END
$rebuild$;

REVOKE ALL ON FUNCTION public._reseed_employees_run(jsonb, boolean, date, bigint) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public._reseed_employees_run(jsonb, boolean, date, bigint) TO service_role;

-- Postconditions (shape only, accumulated into one report).
-- replay-ok: shape assertions over the function this file wrote, no target rows
DO $verify$
DECLARE
  problems text[] := '{}';
  v_src    text;
  v_cfg    text[];
  v_def    boolean;
BEGIN
  SELECT p.prosrc, p.proconfig, p.prosecdef INTO v_src, v_cfg, v_def FROM pg_proc p
   WHERE p.oid = 'public._reseed_employees_run(jsonb, boolean, date, bigint)'::regprocedure;
  IF position('FROM public.employee_contact_confirmations cc' IN v_src) = 0 THEN
    problems := problems || format('_reseed_employees_run does not read employee_contact_confirmations');
  END IF;
  IF (length(v_src) - length(replace(v_src, 'GREATEST(c.last_at, k.confirmed_at) >= (i.contact_since + 1)', ''))) / length('GREATEST(c.last_at, k.confirmed_at) >= (i.contact_since + 1)') <> 2 THEN
    problems := problems || format('the contact protection (two places) does not read the confirmation time');
  END IF;
  IF position('GREATEST(c.last_at, k.confirmed_at) < r.contact_written_at' IN v_src) = 0 THEN
    problems := problems || format('contact_owned does not read the confirmation time');
  END IF;
  IF position('c.last_at >= (i.civil_since + 1)::timestamp AT TIME ZONE ''Asia/Manila''' IN v_src) = 0 THEN
    problems := problems || format('the civil-status protection no longer reads the accessibility time alone');
  END IF;
  IF v_cfg IS DISTINCT FROM ARRAY['search_path=public', 'statement_timeout=600s']::text[] THEN
    problems := problems || format('_reseed_employees_run proconfig is %s, expected search_path=public and statement_timeout=600s', v_cfg);
  END IF;
  IF NOT COALESCE(v_def, false) THEN
    problems := problems || format('_reseed_employees_run is not SECURITY DEFINER');
  END IF;
  IF NOT has_function_privilege('service_role', 'public._reseed_employees_run(jsonb, boolean, date, bigint)', 'EXECUTE') THEN
    problems := problems || format('service_role lost EXECUTE on _reseed_employees_run');
  END IF;
  IF has_function_privilege('anon', 'public._reseed_employees_run(jsonb, boolean, date, bigint)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public._reseed_employees_run(jsonb, boolean, date, bigint)', 'EXECUTE') THEN
    problems := problems || format('anon or authenticated can EXECUTE _reseed_employees_run');
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION E'20270217100100 postcondition: % problem(s) found:\n  - %', array_length(problems, 1), array_to_string(problems, E'\n  - ');
  END IF;
END
$verify$;
