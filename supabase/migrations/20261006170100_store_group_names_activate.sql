-- Store group names - Migration B: ACTIVATE Planet Sports + McDonalds.
-- Spec section 8 step 3 (D4). Apply ONLY after the PR 2 deploy is verified, owner-approved,
-- with apply_migration (never `supabase db push`). Off-prod (no such clients) -> no-op.
-- Undo: docs/superpowers/specs/2026-10-02-store-group-names-rollback.sql
--
-- Re-apply guard: if BOTH clients are already active this is an idempotent retry (e.g. after a
-- timeout) and does nothing; if exactly ONE is active it refuses (half-state, needs a human).
-- A second run must never take a fresh backup of the already-renumbered state.
-- lock_timeout is 5s: if it fails waiting for a lock, retry in a quiet minute.
--
-- NOTICE lines may not reach the operator through every client. To read what was backed up (and the
-- run id) right after applying, run this read-only SELECT (the arm file executes it verbatim):
-- INVENTORY-SELECT-START
-- SELECT l.run_id, c.name AS client,
--        count(*) FILTER (WHERE l.kind = 'backup' AND l.detachment_id IS NOT NULL) AS branches,
--        count(*) FILTER (WHERE l.kind = 'backup' AND l.detachment_id IS NULL) AS names,
--        count(*) FILTER (WHERE l.kind = 'backup_reliever') AS reliever_pointers
-- FROM public.store_group_renumber_log l
-- JOIN public.clients c ON c.id = l.client_id
-- WHERE l.trigger_source = 'activation' AND l.kind IN ('backup', 'backup_reliever')
-- GROUP BY l.run_id, c.name
-- ORDER BY l.run_id, c.name
-- INVENTORY-SELECT-END

DO $activate$
DECLARE
  v_matched integer;
  v_ids     uuid[];
  v_id      uuid;
  v_run     uuid := gen_random_uuid();
  v_n       integer;
  v_mx      integer;
  r         record;
  problems  text[] := '{}';
BEGIN
  SELECT count(*) INTO v_matched FROM public.clients WHERE name IN ('Planet Sports', 'McDonalds');
  IF v_matched = 0 THEN
    RAISE NOTICE 'store_group_names_activate: no target clients - not prod, skipping';
    RETURN;
  END IF;
  IF v_matched <> 2 THEN
    RAISE EXCEPTION 'store_group_names_activate: expected exactly 2 clients (Planet Sports, McDonalds), found %', v_matched;
  END IF;
  SELECT array_agg(id ORDER BY name) INTO v_ids FROM public.clients WHERE name IN ('Planet Sports', 'McDonalds');

  -- Transaction-local: fail fast instead of queueing behind a long writer (retry in a quiet minute).
  PERFORM set_config('lock_timeout', '5s', true);

  -- Serialise against every writer (plan clarification 9). Reads keep working.
  PERFORM pg_advisory_xact_lock(hashtext('store_group_renumber'));
  LOCK TABLE public.detachments, public.detachment_supervisors, public.store_group_names, public.store_group_relievers, public.employees IN EXCLUSIVE MODE;  -- employees: D6 (employee_type feeds the SA key)

  -- Re-apply guard (after the lock, before any backup): see the header.
  SELECT count(*) INTO v_n FROM public.clients c WHERE c.id = ANY (v_ids) AND c.gapless_store_groups;
  IF v_n = 2 THEN
    RAISE NOTICE 'store_group_names_activate: already active, nothing to do';
    RETURN;
  ELSIF v_n = 1 THEN
    RAISE EXCEPTION 'store_group_names_activate: exactly one of the two clients is already active - half-activated state, needs a human';
  END IF;

  -- Backup: the rollback restores from these rows.
  INSERT INTO public.store_group_renumber_log (run_id, client_id, detachment_id, kind, old_group, old_status, trigger_source)
  SELECT v_run, d.client_id, d.id, 'backup', d.store_group, d.status, 'activation'
  FROM public.detachments d WHERE d.client_id = ANY (v_ids);
  INSERT INTO public.store_group_renumber_log (run_id, client_id, kind, old_group, old_name, trigger_source)
  SELECT v_run, n.client_id, 'backup', n.store_group, n.name, 'activation'
  FROM public.store_group_names n WHERE n.client_id = ANY (v_ids);
  INSERT INTO public.store_group_renumber_log (run_id, client_id, old_detachment_id, kind, old_group, trigger_source)
  SELECT v_run, sr.client_id, sr.detachment_id, 'backup_reliever', sr.store_group, 'activation'
  FROM public.store_group_relievers sr WHERE sr.client_id = ANY (v_ids);   -- alias is NOT `r`: that is the DECLAREd record

  CREATE TEMP TABLE _sg_other ON COMMIT DROP AS
    SELECT d.id, d.store_group FROM public.detachments d WHERE d.client_id IS NULL OR NOT (d.client_id = ANY (v_ids));

  -- Inventory, BEFORE anything changes (section 8 step 3; owner checks these in section 8 step 5).
  FOR r IN
    WITH m AS (
      SELECT d.id, d.name, d.client_id, d.store_group, public.store_group_sa_key(d.id) AS sa_key
      FROM public.detachments d
      WHERE d.client_id = ANY (v_ids) AND d.status IN ('operational','single_post') AND d.store_group IS NOT NULL),
    shared AS (SELECT client_id, store_group FROM m GROUP BY 1, 2 HAVING count(DISTINCT sa_key) > 1),
    halves AS (
      SELECT DISTINCT ON (m.client_id, m.store_group, m.sa_key) m.client_id, m.store_group, m.sa_key, m.id, m.name
      FROM m JOIN shared USING (client_id, store_group)
      ORDER BY m.client_id, m.store_group, m.sa_key, m.name)
    SELECT c.name AS client, h.store_group, h.sa_key, h.name AS first_branch, s.guard_name, s.employee_id
    FROM halves h JOIN public.clients c ON c.id = h.client_id
    LEFT JOIN public.branch_guard_slots s ON s.detachment_id = h.id AND s.slot_number = 5
    ORDER BY 1, 2, 3
  LOOP
    RAISE NOTICE 'inventory: split group % #% - SA % - first branch % - slot 5: % / %',
      r.client, r.store_group, r.sa_key, r.first_branch, coalesce(r.guard_name, '(empty)'), coalesce(r.employee_id::text, '-');
  END LOOP;
  FOR r IN
    SELECT c.name AS client, d.name, s.guard_name
    FROM public.detachments d
    JOIN public.clients c ON c.id = d.client_id
    JOIN public.branch_guard_slots s ON s.detachment_id = d.id AND s.slot_number = 5
    WHERE d.client_id = ANY (v_ids) AND d.status IN ('operational','single_post') AND d.store_group IS NULL
      AND (s.guard_name IS NOT NULL OR s.employee_id IS NOT NULL)
    ORDER BY 1, 2
  LOOP
    RAISE NOTICE 'inventory: ungrouped branch with a filled slot 5: % / % (%)', r.client, r.name, r.guard_name;
  END LOOP;
  FOR r IN
    SELECT c.name AS client, d.name, count(*) AS n
    FROM public.detachment_supervisors ds
    JOIN public.detachments d ON d.id = ds.detachment_id
    JOIN public.clients c ON c.id = d.client_id
    WHERE ds.position = 'Security Assistant' AND d.client_id = ANY (v_ids)
    GROUP BY 1, 2 HAVING count(*) > 1 ORDER BY 1, 2
  LOOP
    RAISE NOTICE 'inventory: % SA rows on % / % (the sa-type employee wins; else smallest employee_id)', r.n, r.client, r.name;
  END LOOP;
  FOR r IN
    SELECT c.name AS client, d.name, d.status, d.store_group
    FROM public.detachments d JOIN public.clients c ON c.id = d.client_id
    WHERE d.client_id = ANY (v_ids) AND d.store_group IS NOT NULL
      AND d.status NOT IN ('operational', 'single_post', 'terminated')
    ORDER BY 1, 2
  LOOP
    RAISE NOTICE 'inventory: non-active branch keeps its number outside the sequence: % / % (%) #%', r.client, r.name, r.status, r.store_group;
  END LOOP;

  -- Activate.
  UPDATE public.clients SET gapless_store_groups = true WHERE id = ANY (v_ids);
  FOREACH v_id IN ARRAY v_ids LOOP
    PERFORM public.renumber_store_groups(v_id, 'activation');
  END LOOP;

  -- Postconditions: collect EVERY problem (typed text via format()), raise once.
  FOREACH v_id IN ARRAY v_ids LOOP
    SELECT count(DISTINCT d.store_group), coalesce(max(d.store_group), 0) INTO v_n, v_mx
    FROM public.detachments d
    WHERE d.client_id = v_id AND d.status IN ('operational','single_post') AND d.store_group IS NOT NULL;
    IF v_n <> v_mx THEN
      problems := problems || format('client %s: numbers are not 1..N (%s distinct, max %s)', v_id, v_n, v_mx);
    END IF;
    SELECT count(*) INTO v_n FROM (
      SELECT d.store_group FROM public.detachments d
      WHERE d.client_id = v_id AND d.status IN ('operational','single_post') AND d.store_group IS NOT NULL
      GROUP BY d.store_group HAVING count(DISTINCT public.store_group_sa_key(d.id)) > 1) s;
    IF v_n > 0 THEN problems := problems || format('client %s: %s number(s) held by two SA keys', v_id, v_n); END IF;
    SELECT count(*) INTO v_n FROM public.store_group_names n
    WHERE n.client_id = v_id AND NOT EXISTS (
      SELECT 1 FROM public.detachments d WHERE d.client_id = v_id AND d.store_group = n.store_group
        AND d.status IN ('operational','single_post'));
    IF v_n > 0 THEN problems := problems || format('client %s: %s name(s) point at a missing number', v_id, v_n); END IF;
    v_n := public.renumber_store_groups(v_id, 'activation-check');
    IF v_n <> 0 THEN problems := problems || format('client %s: a second renumber wrote %s row(s)', v_id, v_n); END IF;
  END LOOP;
  SELECT count(*) INTO v_n FROM _sg_other o JOIN public.detachments d ON d.id = o.id
  WHERE d.store_group IS DISTINCT FROM o.store_group;
  IF v_n > 0 THEN problems := problems || format('%s branch(es) of a non-enabled client changed', v_n); END IF;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'store_group_names_activate postconditions failed:%', E'\n  ' || array_to_string(problems, E'\n  ');
  END IF;
  RAISE NOTICE 'store_group_names_activate: activated % client(s)', cardinality(v_ids);
END $activate$;
