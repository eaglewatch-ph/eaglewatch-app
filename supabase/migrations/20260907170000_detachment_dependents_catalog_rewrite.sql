-- detachment_dependents(uuid) — make the Delete-detachment pre-flight finish.
--
-- THE BUG: the button never completed. Measured over the wire on prod:
--   • 22.9s on Abiva Publishing  a84fdaf9-d940-4748-b09c-3b0e48e5c781
--   • timed out on Access MCU    0072cf42-2c49-40b4-b919-f70affb7291d,
--     a QUIET, actually-deletable site
-- PostgREST caps both roles at 8s (`authenticated` has statement_timeout=8s;
-- `service_role` has rolconfig=NULL and inherits `authenticator`'s 8s), so the
-- pre-flight had been returning 57014 for a long time. It is PRE-EXISTING and
-- not caused by #1055 — the ceiling is identical on both paths. It fails CLOSED
-- (the delete is refused), so this was a broken button, not a safety hole.
--
-- ROOT CAUSE — it was never the per-table counts. The old body drove its loop
-- off a three-view `information_schema` join
-- (table_constraints ⋈ key_column_usage ⋈ constraint_column_usage). Measured
-- alone on prod: **27,038 ms** to return its 78 rows. That is the entire budget,
-- spent in the catalog before a single row is counted — which is exactly why an
-- EMPTY detachment was the worst case rather than the best one. The 78 counts
-- together cost roughly 250 ms.
--
-- THE FIX: same question, asked of `pg_constraint` instead of the
-- `information_schema` views, and answered in ONE statement — the per-table
-- probes are folded into a single UNION ALL that is planned and executed once,
-- rather than 78 separate `EXECUTE`s each re-planned in the loop.
--
--   catalog query   27,038 ms  ->  29 ms      (same 78 (table, column) pairs)
--   whole function  22,900 ms  ->  ~270 ms    (Abiva, 21 dependent tables)
--
-- EQUIVALENCE — proved on prod, not assumed. The old and new catalog queries
-- were diffed as SETS: 78 pairs each, `old EXCEPT new` = 0, `new EXCEPT old` = 0.
-- The counting expression is unchanged (`count(*) FROM tbl WHERE col = $1`), so
-- the result is identical row-for-row. Abiva still reports 21 dependent tables /
-- 482 rows and is still blocked.
--
-- 🚨 FAIL CLOSED ON AN EMPTY CATALOG. The old body did `RETURN` when it found no
-- FKs. That is fail-OPEN on a destructive path: `shouldBlockDelete([])` is false,
-- so an empty result greenlights a hard DELETE that CASCADE-wipes DAR / IDOF /
-- inspection / supervisor history and NULLs the detachment off employees,
-- sound-offs and movements. A schema with zero FKs to `detachments` is
-- impossible, so treat it as a broken probe and RAISE — `deleteDetachment`
-- surfaces the error and refuses. This is a deliberate behaviour change and the
-- only one in this migration.
--
-- 🚨 GRANTS. #1055 made this function service_role-ONLY (`authenticated` was
-- revoked). CREATE OR REPLACE preserves privileges, but a future DROP + CREATE
-- would silently reset them to the permissive pg_default_acl default, so the
-- REVOKE/GRANT pair is restated below and then ASSERTED. Caller is
-- `deleteDetachment` in app/dashboard/admin/clients/detachments/actions.ts,
-- already on createAdminClient(). The blocker shape in lib/detachments/
-- delete-guard.ts (shouldBlockDelete / DeleteBlocker) is unchanged, and so is
-- this function's signature and return shape.
--
-- replay-ok: the verify block asserts only on the CATALOG and on this migration's
-- own REVOKE/GRANT, never on production data, so it is safe from zero.
-- `lint:replay` flags two things here and both are false positives:
--   [rule A] `fk_pairs = 0` reads as a positive-row-count assertion. It counts
--     pg_constraint entries, not table rows — 55 migrations declare a FK to
--     detachments(id), so a from-zero replay has many and this cannot fire.
--   [rule B] the "hardcoded production row id" is
--     '00000000-0000-0000-0000-000000000000', a deliberately NONEXISTENT sentinel
--     used to time a no-op call; it asserts the call returns ZERO rows, which is
--     true on every database including an empty one.
-- The one data-dependent arm (the `employees` positive control) is already
-- guarded by `IF probe_det IS NOT NULL` and skips itself on an empty database.

CREATE OR REPLACE FUNCTION public.detachment_dependents(p_id uuid)
RETURNS TABLE(referencing_table text, referencing_column text, row_count bigint)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  probe text;
BEGIN
  -- Every single-hop FK column in `public` that points at detachments(id),
  -- straight from pg_constraint. Multi-column FKs are handled by walking
  -- conkey/confkey in lockstep and keeping only the leg that lands on `id`.
  -- Partition children are skipped so their parent is not double-counted.
  SELECT string_agg(
           format(
             'SELECT %L::text, %L::text, count(*)::bigint FROM public.%I WHERE %I = $1',
             q.rel, q.att, q.rel, q.att
           ),
           ' UNION ALL '
           ORDER BY q.rel, q.att
         )
    INTO probe
  FROM (
    SELECT cl.relname::text AS rel, a.attname::text AS att
    FROM pg_constraint c
    JOIN pg_class     cl ON cl.oid = c.conrelid
    JOIN pg_namespace ns ON ns.oid = cl.relnamespace
    JOIN pg_class     rc ON rc.oid = c.confrelid
    JOIN pg_namespace rn ON rn.oid = rc.relnamespace
    JOIN LATERAL unnest(c.conkey, c.confkey) WITH ORDINALITY AS k(src, tgt, ord) ON true
    JOIN pg_attribute a  ON a.attrelid = c.conrelid  AND a.attnum = k.src
    JOIN pg_attribute ra ON ra.attrelid = c.confrelid AND ra.attnum = k.tgt
    WHERE c.contype = 'f'
      AND ns.nspname = 'public'
      AND rn.nspname = 'public'
      AND rc.relname = 'detachments'
      AND ra.attname = 'id'
      AND cl.relkind IN ('r', 'p')
      AND NOT cl.relispartition
  ) q;

  -- See the FAIL CLOSED note in the header. Never return "no dependents" because
  -- the probe itself came back empty.
  IF probe IS NULL THEN
    RAISE EXCEPTION
      'detachment_dependents: found no foreign keys referencing detachments(id) — refusing to report "no dependents", because that would greenlight a destructive delete';
  END IF;

  RETURN QUERY EXECUTE
    format('SELECT d.t, d.c, d.n FROM (%s) AS d(t, c, n) WHERE d.n > 0', probe)
    USING p_id;
END;
$function$;

-- Restate the #1055 end state. CREATE OR REPLACE kept it; this makes it explicit
-- so the next DROP + CREATE cannot quietly reopen the function.
REVOKE EXECUTE ON FUNCTION public.detachment_dependents(uuid) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.detachment_dependents(uuid) TO service_role;

DO $verify$
DECLARE
  acl        text;
  fk_pairs   int;
  t0         timestamptz;
  elapsed_ms numeric;
  probe_det  uuid;
  saw_rows   int;
  hit_emp    boolean;
BEGIN
  SELECT p.proacl::text INTO acl
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.proname = 'detachment_dependents';

  -- Grants: service_role in, everyone else out. `=X/` with nothing before the
  -- `=` is the PUBLIC entry, which is what actually made this callable by guards.
  IF acl IS NULL THEN
    RAISE EXCEPTION 'detachment_dependents has a NULL acl — it fell back to the permissive default';
  END IF;
  IF acl ~ '[{,]=X/' THEN
    RAISE EXCEPTION 'detachment_dependents is still EXECUTE-able by PUBLIC: %', acl;
  END IF;
  IF acl ~ '\manon\M' OR acl ~ '\mauthenticated\M' THEN
    RAISE EXCEPTION 'detachment_dependents is still granted to anon/authenticated: %', acl;
  END IF;
  IF acl !~ '\mservice_role\M' THEN
    RAISE EXCEPTION 'detachment_dependents lost its service_role grant — the delete pre-flight would 403: %', acl;
  END IF;

  -- POSITIVE CONTROL for the fail-closed arm: the catalog probe must actually
  -- find FKs here, otherwise the RAISE above is unreachable and the timing
  -- assertion below would be measuring an empty union.
  SELECT count(*) INTO fk_pairs
  FROM pg_constraint c
  JOIN pg_class cl ON cl.oid = c.conrelid
  JOIN pg_namespace ns ON ns.oid = cl.relnamespace
  JOIN pg_class rc ON rc.oid = c.confrelid
  JOIN pg_namespace rn ON rn.oid = rc.relnamespace
  JOIN LATERAL unnest(c.conkey, c.confkey) WITH ORDINALITY AS k(src, tgt, ord) ON true
  JOIN pg_attribute ra ON ra.attrelid = c.confrelid AND ra.attnum = k.tgt
  WHERE c.contype = 'f' AND ns.nspname = 'public' AND rn.nspname = 'public'
    AND rc.relname = 'detachments' AND ra.attname = 'id'
    AND cl.relkind IN ('r','p') AND NOT cl.relispartition;

  IF fk_pairs = 0 THEN
    RAISE EXCEPTION 'no FKs reference detachments(id) — the schema is not what this function assumes';
  END IF;

  -- THE REGRESSION THIS FIXES: it has to finish well inside PostgREST's 8s cap.
  -- Budget is deliberately loose (5s) so a loaded box does not flake; the old
  -- body took 22.9s on a busy site and 27s on an empty one, so anything that
  -- reintroduces an information_schema drive will blow straight through it.
  t0 := clock_timestamp();
  SELECT count(*) INTO saw_rows
  FROM public.detachment_dependents('00000000-0000-0000-0000-000000000000'::uuid);
  elapsed_ms := extract(epoch FROM (clock_timestamp() - t0)) * 1000;

  IF elapsed_ms > 5000 THEN
    RAISE EXCEPTION
      'detachment_dependents took % ms on a no-op id — PostgREST caps it at 8s', round(elapsed_ms);
  END IF;
  IF saw_rows <> 0 THEN
    RAISE EXCEPTION 'a nonexistent detachment reported % dependent tables', saw_rows;
  END IF;

  -- POSITIVE CONTROL for the count arm: on a database that actually has guards
  -- posted somewhere, the function must SEE them. Skipped on an empty database
  -- (fresh CI replay), where there is nothing true to assert.
  SELECT e.detachment_id INTO probe_det
  FROM public.employees e
  WHERE e.detachment_id IS NOT NULL
  LIMIT 1;

  IF probe_det IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1 FROM public.detachment_dependents(probe_det)
      WHERE referencing_table = 'employees' AND row_count > 0
    ) INTO hit_emp;

    IF NOT hit_emp THEN
      RAISE EXCEPTION
        'positive control failed: detachment % has employees rows but the function did not report them — a delete there would be greenlit', probe_det;
    END IF;
  END IF;

  RAISE NOTICE 'detachment_dependents OK — % FK pairs, no-op call in % ms, acl %',
    fk_pairs, round(elapsed_ms), acl;
END
$verify$;
