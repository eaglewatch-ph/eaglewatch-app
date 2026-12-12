-- 201: hand renewals in the Renewed lists (a computed field) and a safe type change in the Edit dialog (a marker guard).
--
-- WHY. Two follow-ups to #1639 / #1611 (owner decisions 2026-11-04, plan docs/superpowers/plans/2026-11-04-doc201-renewed-lists-edit-type.md):
--   (a) A hand edit that renews an EXPIRED document counts as a renewal (20261104153000). The three Renewed readers (the Expiring
--       Files overview list, its CSV export and the supervisor portal's Newly Renewed tab) still filtered kind = 'renewed'. The rule
--       compares two columns with a timezone-derived day, which a PostgREST filter cannot express, and a JS post-filter would break
--       the list's exact count and page boundaries.
--   (c) HR may change a document's TYPE in the Edit dialog. A renewal submission is keyed by (employee, type) and the record
--       carries pending_renewal_id; moving that record to another type would leave a foreign marker on it.
--
-- THE CHANGE.
--   1. public.doc201_is_renewal(e public.employee_document_events) RETURNS boolean, a PostgREST COMPUTED FIELD: the readers add
--      .eq('doc201_is_renewal', true) next to .in('kind', ['renewed', 'manual_edit']). True for kind = 'renewed', or a hand renewal
--      (kind = 'manual_edit' AND old_expiry < D AND new_expiry >= D, D = the edit's Manila calendar day; the same predicate text as
--      the hand-renewal arm of 20261104153000, pinned by lib/doc201/__tests__/renewal-field-body-parity.test.ts). NULL old (Added)
--      or NULL new (Cleared) fail the comparisons, so delete + re-add and a type change (the writer emits (old, NULL) + (NULL, new))
--      are never renewals. COALESCE(..., false): a NULL comparison must read false, never NULL, so the filter has no third state.
--      * LANGUAGE sql, SECURITY INVOKER (default), reads only its argument, no table access. NOT STRICT (a NULL row is not a case).
--      * STABLE, not IMMUTABLE: AT TIME ZONE depends on the tz database.
--      * SET search_path = pg_catalog, public (repo function lint). A SET clause stops the planner inlining the body into the
--        query, which is knowingly given up: the (kind, created_at) index narrows the scan first (~3k rows), then the function
--        runs once per row.
--      * Born-closed: REVOKE ALL FROM PUBLIC, anon; GRANT EXECUTE TO authenticated, service_role. The events table is already
--        readable by authenticated (employee_document_events_read USING (true)); this adds no access.
--   2. CREATE OR REPLACE public.doc201_manual_record_write(jsonb) (20261103120000) with EXACTLY two body changes (pinned by
--      lib/doc201/__tests__/renewal-field-body-parity.test.ts); every attribute, the comment and the grants are carried:
--      (i)  the UPDATE's WHERE gains AND (r.document_type_id = <new type> OR r.pending_renewal_id IS NULL): a type change of a
--           record that holds a pending renewal marker misses the compare-and-swap (returns {"row": null}, writes nothing); the
--           app re-reads once and shows "awaiting review". A same-type edit is unaffected.
--      (ii) SET gains guard_last_nudged_at = CASE WHEN <old type> IS DISTINCT FROM <new type> THEN NULL ELSE <old value> END: a
--           different document restarts the 14-day guard-nudge cooldown (the CASE reads the pre-update row).
--      The other direction of the race (a renewal submission stamping the marker while a type change commits) is closed in the
--      app: stampPendingMarker filters its UPDATE by id + employee + type. Both orderings are proved by
--      scripts/sql-arms/20261104180000-type-change-marker-race.mjs; both serialize on the record's row lock (READ COMMITTED
--      re-evaluates the WHERE after the wait).
--
-- RELEASE: owner's explicit go needed before this reaches prod. Dry run in begin/rollback, apply via apply_migration (never db
-- push), then verify the EFFECT: md5(prosrc) of both functions (the writer's must equal this file's text), proconfig, prosecdef,
-- provolatile, proacl (doc201_is_renewal: authenticated + service_role; writer: service_role only), and
-- `select e.doc201_is_renewal from public.employee_document_events e limit 1`. Apply BEFORE the code merges: the new readers
-- filter on the computed field and fail without it. The writer replacement is backward compatible with the old app.
-- BACKOUT: the app reverts to .eq('kind', 'renewed'); the computed field is additive and may stay (or DROP FUNCTION
-- public.doc201_is_renewal(public.employee_document_events) once no deployed code uses it). The guard is reverted by re-running
-- the doc201_manual_record_write body of 20261103120000 (with its comment and grants).

-- ---------------------------------------------------------------------------
-- (1) computed field: is this history event a renewal?
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doc201_is_renewal(e public.employee_document_events)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT COALESCE(e.kind = 'renewed' OR (e.kind = 'manual_edit'
                 AND e.old_expiry < (e.created_at AT TIME ZONE 'Asia/Manila')::date
                 AND e.new_expiry >= (e.created_at AT TIME ZONE 'Asia/Manila')::date), false)
$$;

COMMENT ON FUNCTION public.doc201_is_renewal(public.employee_document_events) IS
  'PostgREST computed field on employee_document_events: true for a renewed event or a hand renewal (manual_edit that moves an '
  'expired document''s expiry to the future, by the edit''s Manila day; same rule as 20261104153000). Use as .eq(''doc201_is_renewal'', '
  'true) together with .in(''kind'', [''renewed'', ''manual_edit'']). Added / Cleared / type-change events are never renewals.';

REVOKE ALL ON FUNCTION public.doc201_is_renewal(public.employee_document_events) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_is_renewal(public.employee_document_events) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- (2) hand-edit writer: type-change marker guard + nudge reset
-- ---------------------------------------------------------------------------
-- BEGIN doc201-type-change-guard
CREATE OR REPLACE FUNCTION public.doc201_manual_record_write(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '10s'
SET statement_timeout = '30s'
AS $$
DECLARE
  v_op      text   := p->>'op';
  v_ids     uuid[] := COALESCE(ARRAY(SELECT jsonb_array_elements_text(p->'doc201_type_ids'))::uuid[], '{}'::uuid[]);
  v_row     jsonb  := COALESCE(p->'row', '{}'::jsonb);
  v_prev    jsonb  := COALESCE(p->'prev', '{}'::jsonb);
  v_has_file boolean := COALESCE(p->'row', '{}'::jsonb) ? 'file_path';
  v_has_b   boolean := false;
  v_b_emp   uuid;
  v_b_typ   uuid;
  v_b_exp   date;
  v_has_a   boolean := false;
  v_a_id    uuid;
  v_a_emp   uuid;
  v_a_typ   uuid;
  v_a_exp   date;
  v_a_upd   timestamptz;
  v_a_file  text;
  v_plan    jsonb  := '[]'::jsonb;
  v_ev      jsonb;
  v_stamp   timestamptz;
  v_events  int    := 0;
BEGIN
  IF v_op IS NULL OR v_op NOT IN ('insert', 'update', 'delete') THEN
    RAISE EXCEPTION 'doc201_manual_record_write: invalid op' USING ERRCODE = '22023';
  END IF;

  -- 1. The mutation. RETURNING ... INTO, its own statement; the event stamps are read afterwards (see ORDERING).
  IF v_op = 'insert' THEN
    INSERT INTO public.employee_document_records
      (employee_id, document_type_id, document_number, issue_date, expiry_date, remarks,
       file_path, file_name, file_size, mime_type, created_by, updated_by, updated_at)
    VALUES
      ((p->>'employee_id')::uuid,
       (v_row->>'document_type_id')::uuid,
       v_row->>'document_number',
       (v_row->>'issue_date')::date,
       (v_row->>'expiry_date')::date,
       v_row->>'remarks',
       CASE WHEN v_has_file THEN v_row->>'file_path' END,
       CASE WHEN v_has_file THEN v_row->>'file_name' END,
       CASE WHEN v_has_file THEN (v_row->>'file_size')::int END,
       CASE WHEN v_has_file THEN v_row->>'mime_type' END,
       (v_row->>'created_by')::uuid,
       (v_row->>'updated_by')::uuid,
       now())
    RETURNING id, employee_id, document_type_id, expiry_date, updated_at
      INTO v_a_id, v_a_emp, v_a_typ, v_a_exp, v_a_upd;
    v_has_a := FOUND;

  ELSIF v_op = 'update' THEN
    v_b_emp := (v_prev->>'employee_id')::uuid;
    v_b_typ := (v_prev->>'document_type_id')::uuid;
    v_b_exp := (v_prev->>'expiry_date')::date;
    UPDATE public.employee_document_records r
       SET document_type_id    = (v_row->>'document_type_id')::uuid,
           document_number     = v_row->>'document_number',
           issue_date          = (v_row->>'issue_date')::date,
           expiry_date         = (v_row->>'expiry_date')::date,
           remarks             = v_row->>'remarks',
           file_path           = CASE WHEN v_has_file THEN v_row->>'file_path' ELSE r.file_path END,
           file_name           = CASE WHEN v_has_file THEN v_row->>'file_name' ELSE r.file_name END,
           file_size           = CASE WHEN v_has_file THEN (v_row->>'file_size')::int ELSE r.file_size END,
           mime_type           = CASE WHEN v_has_file THEN v_row->>'mime_type' ELSE r.mime_type END,
           reminded_thresholds = CASE WHEN COALESCE((p->>'reset_reminders')::boolean, false)
                                      THEN '{}'::int[] ELSE r.reminded_thresholds END,
           guard_last_nudged_at = CASE WHEN r.document_type_id IS DISTINCT FROM (v_row->>'document_type_id')::uuid
                                       THEN NULL ELSE r.guard_last_nudged_at END,
           updated_by          = (v_row->>'updated_by')::uuid,
           updated_at          = now()
     WHERE r.id = (p->>'id')::uuid
       AND r.employee_id = v_b_emp
       AND r.document_type_id = v_b_typ
       AND r.expiry_date IS NOT DISTINCT FROM v_b_exp
       AND (r.document_type_id = (v_row->>'document_type_id')::uuid OR r.pending_renewal_id IS NULL)
    RETURNING r.id, r.employee_id, r.document_type_id, r.expiry_date, r.updated_at
      INTO v_a_id, v_a_emp, v_a_typ, v_a_exp, v_a_upd;
    v_has_a := FOUND;
    v_has_b := v_has_a;

  ELSE
    DELETE FROM public.employee_document_records r
     WHERE r.id = (p->>'id')::uuid
    RETURNING r.id, r.employee_id, r.document_type_id, r.expiry_date, r.updated_at, r.file_path
      INTO v_a_id, v_b_emp, v_b_typ, v_b_exp, v_a_upd, v_a_file;
    v_has_b := FOUND;
  END IF;

  IF NOT v_has_a AND NOT v_has_b THEN
    RETURN jsonb_build_object('row', NULL, 'events', 0);
  END IF;

  -- 2. Which events that transition earns (mirror of planManualEditEvents). before = prev (update) / deleted row
  --    (delete) / none (insert); after = the updated or inserted row / none (delete).
  IF v_has_a AND v_has_b AND v_b_emp = v_a_emp AND v_b_typ = v_a_typ THEN
    IF v_a_typ = ANY (v_ids) AND v_b_exp IS DISTINCT FROM v_a_exp THEN
      v_plan := v_plan || jsonb_build_array(jsonb_build_object(
        'emp', v_a_emp, 'typ', v_a_typ, 'old', v_b_exp, 'new', v_a_exp));
    END IF;
  ELSE
    IF v_has_b AND v_b_exp IS NOT NULL AND v_b_typ = ANY (v_ids) THEN
      v_plan := v_plan || jsonb_build_array(jsonb_build_object(
        'emp', v_b_emp, 'typ', v_b_typ, 'old', v_b_exp, 'new', NULL));
    END IF;
    IF v_has_a AND v_a_exp IS NOT NULL AND v_a_typ = ANY (v_ids) THEN
      v_plan := v_plan || jsonb_build_array(jsonb_build_object(
        'emp', v_a_emp, 'typ', v_a_typ, 'old', NULL, 'new', v_a_exp));
    END IF;
  END IF;

  -- 3. Write them, before-side first. Each stamp is read in its own statement, after the mutation above.
  FOR v_ev IN
    SELECT t.e FROM jsonb_array_elements(v_plan) WITH ORDINALITY AS t(e, n) ORDER BY t.n
  LOOP
    SELECT greatest(clock_timestamp(), max(x.created_at) + interval '1 microsecond')
      INTO v_stamp
      FROM public.employee_document_events x
     WHERE x.employee_id = (v_ev->>'emp')::uuid
       AND x.document_type_id = (v_ev->>'typ')::uuid;

    INSERT INTO public.employee_document_events
      (batch_id, submission_id, employee_id, document_type_id, kind, old_expiry, new_expiry, created_at)
    VALUES
      (NULL, NULL, (v_ev->>'emp')::uuid, (v_ev->>'typ')::uuid, 'manual_edit',
       (v_ev->>'old')::date, (v_ev->>'new')::date, v_stamp);
    v_events := v_events + 1;
  END LOOP;

  IF v_op = 'delete' THEN
    RETURN jsonb_build_object(
      'row', jsonb_build_object('id', v_a_id, 'employee_id', v_b_emp, 'document_type_id', v_b_typ,
                                'expiry_date', v_b_exp, 'updated_at', v_a_upd, 'file_path', v_a_file),
      'events', v_events);
  END IF;
  RETURN jsonb_build_object(
    'row', jsonb_build_object('id', v_a_id, 'employee_id', v_a_emp, 'document_type_id', v_a_typ,
                              'expiry_date', v_a_exp, 'updated_at', v_a_upd),
    'events', v_events);
END;
$$;

COMMENT ON FUNCTION public.doc201_manual_record_write(jsonb) IS
  'Hand edit of one employee_document_records row (insert / update / delete) and its manual_edit history event(s) in ONE '
  'transaction (see 20261103120000). Event stamps are a per-employee+type high-water read AFTER the mutation, so history '
  'order follows the database''s serialization of the edits. p = {op, doc201_type_ids[], employee_id, id, prev{employee_id, '
  'document_type_id, expiry_date}, row{allowlisted columns}, reset_reminders}. An update is compare-and-swap on prev and '
  'returns {"row": null} when it no longer matches. A failed event insert fails the call (never swallowed). Returns '
  '{row, events}. Marker guard (20261104180000): an update that CHANGES the document type also misses (row null, nothing '
  'written) while the record holds a pending_renewal_id, so a renewal submission is never left on a record of another type; a '
  'same-type edit is unaffected. A type change also clears guard_last_nudged_at (a different document restarts the nudge '
  'cooldown). Service role only; authorization stays in the app.';

REVOKE ALL ON FUNCTION public.doc201_manual_record_write(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_manual_record_write(jsonb) TO service_role;
-- END doc201-type-change-guard
