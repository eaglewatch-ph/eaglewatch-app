-- Auto-close PR 2b, T5 (B1): "Close this store automatically when this line ends?" on a temporary IDOF line, with SERVER-SIDE enforcement.
-- Plan: docs/superpowers/plans/2026-11-11-auto-close-followups.md (T5, Codex R2 design). Applied BEFORE the 2b code merges (the new code
-- writes the new columns); the bypass guard trigger is the separate migration 20261122100300 and goes on its own later go.
--
-- 1. idof_entries answer columns: auto_close_when_ended (NULL = not asked), auto_close_answered_by (no FK), auto_close_answered_at. No grant or
--    policy change (table-level grants stay; admin write policies unchanged).
-- 2. idof_entries_stamp_informed_by(): GUC-aware actor. It trusted only an `authenticated` JWT; the service-role RPC below would have blanked
--    accounting_informed_by for lines sent to Accounting. For current_user = service_role it now reads the transaction-local GUC
--    eaglewatch.idof_actor that save_idof_entry sets. A session role never reaches that branch (an authenticated JWT wins), so a session
--    cannot spoof the actor by setting the GUC.
-- 3. save_idof_entry / delete_idof_entry: service_role-only RPCs behind the gated server actions. LOCK ORDER: the DETACHMENT ROW first
--    (FOR NO KEY UPDATE), then the IDOF tuples, i.e. the closer's own order (auto_close_ended_detachment: [advisory] -> employees -> detachment
--    row FOR UPDATE -> IDOF tuples FOR SHARE). Nothing locks IDOF tuples before the row, so there is no inversion; FOR NO KEY UPDATE does not
--    conflict with the KEY SHARE an IDOF insert's foreign-key check takes. The RPCs never take the store-group advisory lock.
--
-- Outcomes of save_idof_entry: saved | answer_required (nothing written) | report_owned | stale | not_found.
-- ROLLBACK: (1) set detachment_auto_close_enabled = false, (2) drop the B3 trigger if applied, (3) revert the 2b code, (4) the columns and RPCs
-- may stay (old code ignores them; stored No answers keep holding).

ALTER TABLE public.idof_entries
  ADD COLUMN IF NOT EXISTS auto_close_when_ended boolean,
  ADD COLUMN IF NOT EXISTS auto_close_answered_by uuid,
  ADD COLUMN IF NOT EXISTS auto_close_answered_at timestamptz;
COMMENT ON COLUMN public.idof_entries.auto_close_when_ended IS
  'Answer to "Close this store automatically when this line ends?" (temporary lines that are the store''s last). NULL = not asked (today''s behaviour: the store closes). FALSE keeps the store open (auto-close hold keep_open_requested). Written only by save_idof_entry.';

CREATE OR REPLACE FUNCTION public.idof_entries_stamp_informed_by()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_claims jsonb := coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb);
  v_actor  uuid  := CASE
                      WHEN v_claims ->> 'role' = 'authenticated' THEN auth.uid()
                      WHEN current_user = 'service_role' THEN nullif(current_setting('eaglewatch.idof_actor', true), '')::uuid
                    END;
BEGIN
  IF tg_op = 'INSERT' THEN
    new.accounting_informed_by := CASE WHEN new.accounting_informed_at IS NOT NULL THEN v_actor END;
  ELSIF new.accounting_informed_at IS NULL THEN
    new.accounting_informed_by := NULL;
  ELSIF new.accounting_informed_at IS DISTINCT FROM old.accounting_informed_at THEN
    new.accounting_informed_by := v_actor;
  ELSIF new.accounting_informed_by IS NULL
        AND old.accounting_informed_by IS NOT NULL
        AND current_user NOT IN ('anon', 'authenticated')
        AND NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = old.accounting_informed_by) THEN
    -- The FK action (ON DELETE SET NULL) for a deleted profile: let the NULL stand (20261106130000).
    NULL;
  ELSE
    new.accounting_informed_by := old.accounting_informed_by;
  END IF;
  RETURN new;
END;
$$;

CREATE OR REPLACE FUNCTION public.save_idof_entry(
  p_op text, p_detachment_id uuid, p_id uuid, p_row jsonb, p_answer text, p_actor uuid, p_expect_synthetic boolean)
RETURNS TABLE (outcome text, id uuid, store_status text, store_end_date date, ask boolean)
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
#variable_conflict use_column
DECLARE
  -- The keys parseIdofForm produces (minus detachment_id, which is p_detachment_id) plus photo_urls and synthetic_end_date. A parity test pins this list.
  v_allowed constant text[] := ARRAY[
    'post_assignment','request_type','shift','post_type','request_date','start_date','end_date','hours_per_day','idof_number','idof_type','remarks',
    'mon_ds_count','tue_ds_count','wed_ds_count','thu_ds_count','fri_ds_count','sat_ds_count','sun_ds_count',
    'mon_ns_count','tue_ns_count','wed_ns_count','thu_ns_count','fri_ns_count','sat_ns_count','sun_ns_count',
    'mon_count','tue_count','wed_count','thu_count','fri_count','sat_count','sun_count',
    'reported_by','reported_by_employee_id','reported_date','received_by','received_date',
    'accounting_informed_at','accounting_confirmed_at','accounting_confirmed_by_name','photo_urls','synthetic_end_date'];
  v_store_status text;
  v_store_end    date;
  v_old          public.idof_entries%ROWTYPE;
  v_key          text;
  v_post_type    text;
  v_end          date;
  v_eligible     boolean;
  v_keeps        boolean;
  v_prev         boolean;
  v_new          boolean;
  v_by           uuid;
  v_at           timestamptz;
  v_cols         text;
  v_id           uuid;
BEGIN
  IF p_op NOT IN ('insert', 'update') OR p_row IS NULL OR jsonb_typeof(p_row) <> 'object' THEN
    RAISE EXCEPTION 'save_idof_entry: bad arguments' USING ERRCODE = '22023';
  END IF;
  IF p_answer IS NOT NULL AND p_answer NOT IN ('yes', 'no') THEN
    RAISE EXCEPTION 'save_idof_entry: answer must be yes, no or null' USING ERRCODE = '22023';
  END IF;
  FOR v_key IN SELECT jsonb_object_keys(p_row) LOOP
    IF NOT (v_key = ANY (v_allowed)) THEN
      RAISE EXCEPTION 'save_idof_entry: column % is not writable here', v_key USING ERRCODE = '22023';
    END IF;
  END LOOP;
  PERFORM set_config('eaglewatch.idof_actor', coalesce(p_actor::text, ''), true);

  -- 1. the detachment row first (the closer's order). The same row also tells us the store's status.
  SELECT d.status, d.end_date INTO v_store_status, v_store_end
    FROM public.detachments d WHERE d.id = p_detachment_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::uuid, NULL::text, NULL::date, false; RETURN;
  END IF;

  -- 2. the IDOF row (update): locked read; the previous answer comes from HERE, never from the action's earlier unlocked read.
  IF p_op = 'update' THEN
    SELECT * INTO v_old FROM public.idof_entries i WHERE i.id = p_id AND i.detachment_id = p_detachment_id FOR UPDATE;
    IF NOT FOUND THEN
      RETURN QUERY SELECT 'not_found'::text, NULL::uuid, v_store_status, v_store_end, false; RETURN;
    END IF;
    IF v_old.augmentation_report_id IS NOT NULL THEN
      RETURN QUERY SELECT 'report_owned'::text, p_id, v_store_status, v_store_end, false; RETURN;
    END IF;
    IF p_expect_synthetic IS NOT NULL AND v_old.synthetic_end_date IS DISTINCT FROM p_expect_synthetic THEN
      RETURN QUERY SELECT 'stale'::text, p_id, v_store_status, v_store_end, false; RETURN;
    END IF;
    v_prev := v_old.auto_close_when_ended;
    v_post_type := CASE WHEN p_row ? 'post_type' THEN p_row ->> 'post_type' ELSE v_old.post_type END;
    v_end := CASE WHEN p_row ? 'end_date' THEN nullif(p_row ->> 'end_date', '')::date ELSE v_old.end_date END;
  ELSE
    v_prev := NULL;
    v_post_type := p_row ->> 'post_type';
    v_end := nullif(p_row ->> 'end_date', '')::date;
  END IF;

  -- 3. eligibility on FRESH committed state: active store, a temporary line with an end date, and no OTHER line (any request type) ending
  --    later or open-ended. Mirrors idofs/auto-close-ask.ts shouldAskAutoClose.
  v_eligible := v_store_status IN ('operational', 'single_post') AND v_post_type = 'temporary' AND v_end IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.idof_entries o
                     WHERE o.detachment_id = p_detachment_id AND o.id IS DISTINCT FROM p_id AND (o.end_date IS NULL OR o.end_date > v_end));
  v_keeps := v_post_type = 'temporary' AND v_end IS NOT NULL;

  -- 4. the answer: omitted = unchanged; kept only on a temporary line with an end date; required when eligible and still unanswered.
  v_new := CASE p_answer WHEN 'yes' THEN true WHEN 'no' THEN false ELSE v_prev END;
  IF NOT v_keeps THEN v_new := NULL; END IF;
  IF v_eligible AND v_new IS NULL THEN
    RETURN QUERY SELECT 'answer_required'::text, p_id, v_store_status, v_store_end, true; RETURN;
  END IF;

  -- 5. attribution: stamped only when the answer is present and differs from the locked previous one; both cleared with the answer.
  IF v_new IS NULL THEN
    v_by := NULL; v_at := NULL;
  ELSIF v_new IS DISTINCT FROM v_prev THEN
    v_by := p_actor; v_at := now();
  ELSE
    v_by := v_old.auto_close_answered_by; v_at := v_old.auto_close_answered_at;
  END IF;

  -- 6. write ONLY the whitelisted keys present in p_row (omitted columns keep their defaults / stored values, e.g. the importer-owned ones).
  SELECT string_agg(format('%I', k), ', ' ORDER BY k) INTO v_cols FROM jsonb_object_keys(p_row) k;
  IF p_op = 'insert' THEN
    EXECUTE format(
      'INSERT INTO public.idof_entries (detachment_id%s, auto_close_when_ended, auto_close_answered_by, auto_close_answered_at) '
      'SELECT $1%s, $3, $4, $5 FROM jsonb_populate_record(NULL::public.idof_entries, $2) RETURNING id',
      coalesce(', ' || v_cols, ''), coalesce(', ' || v_cols, ''))
      INTO v_id USING p_detachment_id, p_row, v_new, v_by, v_at;
  ELSE
    IF v_cols IS NOT NULL THEN
      EXECUTE format(
        'UPDATE public.idof_entries SET (%s) = (SELECT %s FROM jsonb_populate_record(NULL::public.idof_entries, $2)) WHERE id = $1',
        v_cols, v_cols) USING p_id, p_row;
    END IF;
    UPDATE public.idof_entries i SET auto_close_when_ended = v_new, auto_close_answered_by = v_by, auto_close_answered_at = v_at WHERE i.id = p_id;
    v_id := p_id;
  END IF;
  RETURN QUERY SELECT 'saved'::text, v_id, v_store_status, v_store_end, v_eligible;
END $$;
REVOKE ALL ON FUNCTION public.save_idof_entry(text, uuid, uuid, jsonb, text, uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_idof_entry(text, uuid, uuid, jsonb, text, uuid, boolean) TO service_role;

CREATE OR REPLACE FUNCTION public.delete_idof_entry(p_detachment_id uuid, p_id uuid)
RETURNS TABLE (outcome text)
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_owner uuid;
  v_found boolean;
BEGIN
  PERFORM 1 FROM public.detachments d WHERE d.id = p_detachment_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN QUERY SELECT 'not_found'::text; RETURN; END IF;
  SELECT i.augmentation_report_id, true INTO v_owner, v_found FROM public.idof_entries i
    WHERE i.id = p_id AND i.detachment_id = p_detachment_id FOR UPDATE;
  IF v_found IS NOT TRUE THEN RETURN QUERY SELECT 'not_found'::text; RETURN; END IF;
  IF v_owner IS NOT NULL THEN RETURN QUERY SELECT 'report_owned'::text; RETURN; END IF;
  DELETE FROM public.idof_entries i WHERE i.id = p_id;
  RETURN QUERY SELECT 'deleted'::text;
END $$;
REVOKE ALL ON FUNCTION public.delete_idof_entry(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_idof_entry(uuid, uuid) TO service_role;

-- ── Postcondition: accumulate every defect, raise once ──────────────────────────────────────────────────
DO $$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_t regclass := 'public.idof_entries'::regclass;
  v_fn regprocedure;
  v_cfg text[];
  v_src text;
  c record;
  p text;
BEGIN
  FOR c IN SELECT * FROM (VALUES ('auto_close_when_ended', 'boolean'), ('auto_close_answered_by', 'uuid'), ('auto_close_answered_at', 'timestamp with time zone')) x(col, typ) LOOP
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'idof_entries' AND column_name = c.col AND data_type = c.typ) THEN
      problems := problems || format('idof_entries.%s is missing or not %s', c.col, c.typ);
    END IF;
    IF has_column_privilege('anon', v_t, c.col, 'SELECT, INSERT, UPDATE') THEN problems := problems || format('anon has a privilege on idof_entries.%s', c.col); END IF;
  END LOOP;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = v_t) THEN problems := problems || format('RLS is off on idof_entries'); END IF;
  FOREACH p IN ARRAY ARRAY['idof_read_all', 'idof_admin_insert', 'idof_admin_update', 'idof_admin_delete'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = v_t AND polname = p) THEN problems := problems || format('policy %s is missing from idof_entries', p); END IF;
  END LOOP;
  SELECT prosrc INTO v_src FROM pg_proc WHERE oid = 'public.idof_entries_stamp_informed_by()'::regprocedure;
  IF v_src IS NULL OR position('eaglewatch.idof_actor' IN v_src) = 0 THEN problems := problems || format('idof_entries_stamp_informed_by() is not GUC-aware'); END IF;
  FOREACH p IN ARRAY ARRAY['public.save_idof_entry(text,uuid,uuid,jsonb,text,uuid,boolean)', 'public.delete_idof_entry(uuid,uuid)'] LOOP
    v_fn := to_regprocedure(p);
    IF v_fn IS NULL THEN
      problems := problems || format('function %s is missing', p);
    ELSE
      SELECT proconfig INTO v_cfg FROM pg_proc WHERE oid = v_fn::oid;
      IF (SELECT prosecdef FROM pg_proc WHERE oid = v_fn::oid) THEN problems := problems || format('%s must be SECURITY INVOKER', p); END IF;
      IF v_cfg IS NULL OR NOT (v_cfg @> ARRAY['search_path=public, pg_temp', 'lock_timeout=5s']) THEN problems := problems || format('%s settings are not pinned (%s)', p, coalesce(array_to_string(v_cfg, ','), 'none')); END IF;
      IF has_function_privilege('anon', v_fn, 'EXECUTE') OR has_function_privilege('authenticated', v_fn, 'EXECUTE') THEN problems := problems || format('a session role can EXECUTE %s', p); END IF;
      IF NOT has_function_privilege('service_role', v_fn, 'EXECUTE') THEN problems := problems || format('service_role cannot EXECUTE %s', p); END IF;
      IF EXISTS (SELECT 1 FROM pg_proc q, aclexplode(coalesce(q.proacl, acldefault('f', q.proowner))) a WHERE q.oid = v_fn::oid AND a.grantee = 0) THEN problems := problems || format('PUBLIC can EXECUTE %s', p); END IF;
    END IF;
  END LOOP;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'idof_auto_close_choice: % postcondition(s) failed:%', cardinality(problems), E'\n  - ' || array_to_string(problems, E'\n  - ');
  END IF;
END $$;
