-- Store group names - ROLLBACK of Migration B (spec section 8 step 4).
-- Rehearsed by scripts/sql-arms/20261006170100-store-group-names-activate.mjs.
-- Run ONCE, owner-approved, as ONE transaction (execute_sql / apply_migration).
-- Restores pre-activation numbers + names ONLY for an untouched cutover window.
-- If anything changed after activation it REFUSES and prints a reconciliation
-- report (NOTICE lines) for a manual decision. The deployed app keeps working
-- with the flags off (RPCs do plain writes, spec section 4.1) - no code revert needed.
DO $rollback$
DECLARE
  v_ids      uuid[];
  v_id       uuid;
  v_run      uuid;
  v_at       timestamptz;
  v_last_bk  bigint;
  v_lines    integer;
  v_blockers integer;
  v_n        integer;
  r          record;
  problems   text[] := '{}';
BEGIN
  -- Fail fast instead of queueing behind a long writer: retry in a quiet minute.
  PERFORM set_config('lock_timeout', '5s', true);
  PERFORM pg_advisory_xact_lock(hashtext('store_group_renumber'));
  -- Same tables, same order as Migration B (no lock-order inversion).
  LOCK TABLE public.detachments, public.detachment_supervisors, public.store_group_names, public.store_group_relievers, public.employees IN EXCLUSIVE MODE;
  SELECT array_agg(id ORDER BY id) INTO v_ids FROM public.clients WHERE gapless_store_groups;
  IF v_ids IS NULL THEN
    RAISE NOTICE 'store-group rollback: no client is enabled - nothing to do';
    RETURN;
  END IF;

  FOREACH v_id IN ARRAY v_ids LOOP
    v_run := NULL;
    SELECT l.run_id, min(l.created_at) INTO v_run, v_at
    FROM public.store_group_renumber_log l
    WHERE l.client_id = v_id AND l.kind = 'backup'
    GROUP BY l.run_id ORDER BY min(l.created_at) DESC, l.run_id LIMIT 1;
    IF v_run IS NULL THEN
      problems := problems || format('client %s: no activation backup found', v_id);
      CONTINUE;
    END IF;

    -- "Untouched window" is anchored on LOG ORDER, not the clock: created_at is the writer's
    -- transaction start, so a writer blocked behind B's locks commits AFTER B with an EARLIER
    -- timestamp. Identity ids are handed out at insert time, so anything logged after the
    -- backup rows has a larger id.
    SELECT max(l.id) INTO v_last_bk FROM public.store_group_renumber_log l
    WHERE l.run_id = v_run AND l.kind IN ('backup', 'backup_reliever');
    v_blockers := 0;
    v_lines := 0;
    FOR r IN
      SELECT l.kind, l.trigger_source, l.detachment_id, l.old_group, l.new_group, l.old_name, l.new_name, l.created_at
      FROM public.store_group_renumber_log l
      WHERE l.client_id = v_id AND l.kind NOT IN ('backup', 'backup_reliever') AND l.id > v_last_bk
        AND l.trigger_source NOT IN ('activation', 'activation-check')
      ORDER BY l.id
    LOOP
      v_blockers := v_blockers + 1;
      RAISE NOTICE 'client % post-activation change: % via % - branch % - % -> % - name % -> % - at %',
        v_id, r.kind, r.trigger_source, r.detachment_id, r.old_group, r.new_group, r.old_name, r.new_name, r.created_at;
      -- NOTICEs may not reach the operator through every client: the same lines travel in the EXCEPTION (first 20).
      v_lines := v_lines + 1;
      IF v_lines <= 20 THEN
        problems := problems || format('client %s change: %s via %s - branch %s - %s -> %s - name %s -> %s - at %s',
          v_id, r.kind, r.trigger_source, r.detachment_id, r.old_group, r.new_group, r.old_name, r.new_name, r.created_at);
      END IF;
    END LOOP;
    IF v_lines > 20 THEN problems := problems || format('client %s: ... and %s more change(s)', v_id, v_lines - 20); END IF;
    -- Secondary, clock-based backstop (the app audit trail): the log-id check above is the primary one.
    SELECT count(*) INTO v_n FROM public.audit_log a WHERE a.action LIKE 'store_group.%' AND a.created_at >= v_at;
    IF v_n > 0 THEN
      v_blockers := v_blockers + v_n;
      RAISE NOTICE 'client %: % store_group.* audit event(s) since activation', v_id, v_n;
      problems := problems || format('client %s: %s store_group.* audit event(s) since activation', v_id, v_n);
    END IF;

    IF v_blockers > 0 THEN
      v_lines := 0;
      FOR r IN
        SELECT d.name, b.detachment_id, b.old_group AS backup_group, d.store_group AS current_group
        FROM public.store_group_renumber_log b
        LEFT JOIN public.detachments d ON d.id = b.detachment_id
        WHERE b.run_id = v_run AND b.kind = 'backup' AND b.detachment_id IS NOT NULL AND b.client_id = v_id
          AND d.store_group IS DISTINCT FROM b.old_group
        ORDER BY d.name
      LOOP
        RAISE NOTICE 'client % reconcile: % (%) - backup % - current %', v_id, r.name, r.detachment_id, r.backup_group, r.current_group;
        v_lines := v_lines + 1;
        IF v_lines <= 20 THEN
          problems := problems || format('client %s reconcile: %s (%s) - backup %s - current %s',
            v_id, r.name, r.detachment_id, r.backup_group, coalesce(r.current_group::text, 'none'));
        END IF;
      END LOOP;
      IF v_lines > 20 THEN problems := problems || format('client %s reconcile: ... and %s more', v_id, v_lines - 20); END IF;
      problems := problems || format('client %s: %s change(s) after activation - manual reconciliation needed', v_id, v_blockers);
    END IF;
  END LOOP;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'store-group rollback refused:%', E'\n  ' || array_to_string(problems, E'\n  ');
  END IF;

  -- (a) flags off first: every trigger is inert from here on.
  UPDATE public.clients SET gapless_store_groups = false WHERE id = ANY (v_ids);
  FOREACH v_id IN ARRAY v_ids LOOP
    SELECT l.run_id INTO v_run FROM public.store_group_renumber_log l
    WHERE l.client_id = v_id AND l.kind = 'backup'
    GROUP BY l.run_id ORDER BY min(l.created_at) DESC, l.run_id LIMIT 1;
    -- (b) numbers
    UPDATE public.detachments d SET store_group = b.old_group
    FROM public.store_group_renumber_log b
    WHERE b.run_id = v_run AND b.kind = 'backup' AND b.detachment_id = d.id AND b.client_id = v_id
      AND d.store_group IS DISTINCT FROM b.old_group;
    -- (c) names
    DELETE FROM public.store_group_names WHERE client_id = v_id;
    INSERT INTO public.store_group_names (client_id, store_group, name)
    SELECT v_id, b.old_group, b.old_name FROM public.store_group_renumber_log b
    WHERE b.run_id = v_run AND b.kind = 'backup' AND b.detachment_id IS NULL AND b.client_id = v_id;   -- B writes ONE run for both clients
    -- (c2) reliever pointers (extra E4)
    DELETE FROM public.store_group_relievers WHERE client_id = v_id;
    INSERT INTO public.store_group_relievers (client_id, store_group, detachment_id)
    SELECT v_id, b.old_group, b.old_detachment_id FROM public.store_group_renumber_log b
    WHERE b.run_id = v_run AND b.kind = 'backup_reliever' AND b.client_id = v_id
      AND EXISTS (SELECT 1 FROM public.detachments d WHERE d.id = b.old_detachment_id);
    -- (d) postcondition
    SELECT count(*) INTO v_n FROM public.store_group_renumber_log b
    JOIN public.detachments d ON d.id = b.detachment_id
    WHERE b.run_id = v_run AND b.kind = 'backup' AND b.client_id = v_id AND d.store_group IS DISTINCT FROM b.old_group;
    IF v_n > 0 THEN problems := problems || format('client %s: %s branch(es) not restored', v_id, v_n); END IF;
  END LOOP;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'store-group rollback postcondition failed:%', E'\n  ' || array_to_string(problems, E'\n  ');
  END IF;
  RAISE NOTICE 'store-group rollback: restored % client(s)', cardinality(v_ids);
END $rollback$;
