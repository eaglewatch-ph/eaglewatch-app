-- Store group names + gapless group numbering — Migration A (schema, INERT).
-- Spec: docs/superpowers/specs/2026-10-02-store-group-names-design.md (rev 3.3)
-- Plan: docs/superpowers/plans/2026-10-02-store-group-names.md
--
-- Leaves every clients.gapless_store_groups = false. While no client is enabled
-- the triggers below take no lock and change no data, and the RPCs do plain
-- writes (spec §4.1, §8 step 1). Migration B (…_store_group_names_activate.sql)
-- turns Planet Sports + McDonalds on AFTER the app deploy is verified.
--
-- PRIVILEGES NOTE (spec §5.3): Postgres checks EXECUTE on a trigger function only
-- at CREATE TRIGGER, never when it fires. The trigger functions here have EXECUTE
-- revoked from every session role ON PURPOSE. Do not "fix" that with a GRANT.

SET check_function_bodies = off;

-- ── 1. Scope flag (§4.1) ─────────────────────────────────────────────
ALTER TABLE public.clients
  ADD COLUMN IF NOT EXISTS gapless_store_groups boolean NOT NULL DEFAULT false;

-- ── 2. Group names (§4.2) ────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.store_group_names (
  client_id   uuid        NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  store_group integer     NOT NULL CHECK (store_group > 0),
  name        text        NOT NULL CONSTRAINT store_group_names_name_check
                          CHECK (name = btrim(name) AND char_length(name) BETWEEN 1 AND 40),
  updated_by  uuid        REFERENCES public.profiles(id) ON DELETE SET NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (client_id, store_group)
);
ALTER TABLE public.store_group_names ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "store_group_names: active read" ON public.store_group_names;
CREATE POLICY "store_group_names: active read" ON public.store_group_names
  FOR SELECT TO authenticated USING ((SELECT public.is_active_user()));
-- No INSERT/UPDATE/DELETE policy: writes only through the SECURITY DEFINER
-- functions below (set_store_group_name, renumber_store_groups).
REVOKE ALL ON public.store_group_names FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.store_group_names TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.store_group_names TO service_role;

-- ── 2b. Explicit reliever pointer (spec §13 idea, folded in — extra E4) ─
-- A group's reliever (slot 5) lives on this branch instead of "first branch by
-- name". Moved with its group by the renumber; dropped when the branch leaves.
CREATE TABLE IF NOT EXISTS public.store_group_relievers (
  client_id     uuid        NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  store_group   integer     NOT NULL CHECK (store_group > 0),
  detachment_id uuid        NOT NULL REFERENCES public.detachments(id) ON DELETE CASCADE,
  updated_by    uuid        REFERENCES public.profiles(id) ON DELETE SET NULL,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (client_id, store_group)
);
ALTER TABLE public.store_group_relievers ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "store_group_relievers: active read" ON public.store_group_relievers;
CREATE POLICY "store_group_relievers: active read" ON public.store_group_relievers
  FOR SELECT TO authenticated USING ((SELECT public.is_active_user()));
REVOKE ALL ON public.store_group_relievers FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.store_group_relievers TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.store_group_relievers TO service_role;

-- ── 3. Renumber audit + undo log (§4.3) ──────────────────────────────
CREATE TABLE IF NOT EXISTS public.store_group_renumber_log (
  id             bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id         uuid        NOT NULL,
  client_id      uuid        NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  detachment_id  uuid,       -- no FK: the log must outlive a deleted branch; NULL on name rows
  kind           text        NOT NULL CHECK (kind IN ('backup','backup_reliever','branch','name','name_dropped',
                                                      'terminated_cleared','reliever','reliever_dropped')),
  old_group      integer,
  new_group      integer,
  old_status     text,       -- backup rows
  old_name       text,
  new_name       text,       -- rename rows (plan clarification 5)
  old_detachment_id uuid,    -- reliever rows: the previous reliever branch (extra E4)
  trigger_source text        NOT NULL,  -- 'activation' | 'commit' | 'rpc:move' | 'rpc:reassign' | 'rpc:rename' | …
  actor          uuid,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS store_group_renumber_log_client_created_idx
  ON public.store_group_renumber_log (client_id, created_at);
ALTER TABLE public.store_group_renumber_log ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "store_group_renumber_log: admin read" ON public.store_group_renumber_log;
CREATE POLICY "store_group_renumber_log: admin read" ON public.store_group_renumber_log
  FOR SELECT TO authenticated USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin()));
REVOKE ALL ON public.store_group_renumber_log FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.store_group_renumber_log TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.store_group_renumber_log TO service_role;

-- ── 4. Canonical SA key + one-snapshot read (§5.1, §7.1) ─────────────
-- The ONE definition of a branch's SA. TS never recomputes it: every grouping
-- surface reads it from load_store_groups (plan clarification 2).
CREATE OR REPLACE FUNCTION public.store_group_sa_key(p_detachment_id uuid)
RETURNS text
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  SELECT coalesce(
    -- Decision D6: a real SA (employee_type 'sa') beats anyone else listed as
    -- 'Security Assistant' (e.g. a promoted supervisor); smallest employee_id is only
    -- the stable tiebreak. detachment_supervisors_sa_uniqueness allows one 'sa' per store.
    -- employees + employee_type are readable by every active user, so every viewer
    -- computes the same key.
    (SELECT ds.employee_id::text FROM public.detachment_supervisors ds
      LEFT JOIN public.employees e ON e.id = ds.employee_id
      WHERE ds.detachment_id = p_detachment_id AND ds.position = 'Security Assistant'
      ORDER BY (e.employee_type IS DISTINCT FROM 'sa'), ds.employee_id LIMIT 1),
    (SELECT 'raw:' || lower(btrim(d.sa_name_raw)) FROM public.detachments d
      WHERE d.id = p_detachment_id AND nullif(btrim(d.sa_name_raw), '') IS NOT NULL),
    'unassigned')
$$;
REVOKE ALL ON FUNCTION public.store_group_sa_key(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.store_group_sa_key(uuid) TO authenticated, service_role;

-- SECURITY INVOKER: RLS applies. One statement → one snapshot, so a label and
-- the membership it describes can never come from two generations.
CREATE OR REPLACE FUNCTION public.load_store_groups(p_client_id uuid)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  SELECT jsonb_build_object(
    'branches', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'id', d.id, 'name', d.name, 'store_group', d.store_group, 'status', d.status,
               'sa_key', public.store_group_sa_key(d.id), 'sa_name_raw', d.sa_name_raw)
             ORDER BY d.id)
      FROM public.detachments d WHERE d.client_id = p_client_id), '[]'::jsonb),
    'names', coalesce((
      SELECT jsonb_agg(jsonb_build_object('store_group', n.store_group, 'name', n.name) ORDER BY n.store_group)
      FROM public.store_group_names n WHERE n.client_id = p_client_id), '[]'::jsonb),
    'relievers', coalesce((
      SELECT jsonb_agg(jsonb_build_object('store_group', r.store_group, 'detachment_id', r.detachment_id) ORDER BY r.store_group)
      FROM public.store_group_relievers r WHERE r.client_id = p_client_id), '[]'::jsonb))
$$;
REVOKE ALL ON FUNCTION public.load_store_groups(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.load_store_groups(uuid) TO authenticated, service_role;

-- The DMC "Group No." parts for one branch, number AND name from ONE statement (one
-- snapshot), so a renumber committing between two reads can never pair one group's
-- number with another group's name, a mismatch D5 would otherwise freeze forever.
-- SECURITY INVOKER: RLS applies. NULL when the branch is unreadable or missing.
CREATE OR REPLACE FUNCTION public.store_group_label_for(p_detachment_id uuid)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  SELECT jsonb_build_object('store_group', d.store_group, 'name', n.name)
  FROM public.detachments d
  LEFT JOIN public.store_group_names n ON n.client_id = d.client_id AND n.store_group = d.store_group
  WHERE d.id = p_detachment_id
$$;
REVOKE ALL ON FUNCTION public.store_group_label_for(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.store_group_label_for(uuid) TO authenticated, service_role;

-- ── 5. Renumber (§5.1–5.2) ───────────────────────────────────────────
-- Dirty-set helpers (§5.3c). The set is a transaction-local GUC holding
-- 'uuid,uuid,' — it vanishes at COMMIT/ROLLBACK and on a subtransaction abort.
CREATE OR REPLACE FUNCTION public.store_groups_undirty(p_client_id uuid)
RETURNS void
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM set_config('app.store_groups_dirty',
    replace(coalesce(current_setting('app.store_groups_dirty', true), ''), p_client_id::text || ',', ''), true);
END $$;
REVOKE ALL ON FUNCTION public.store_groups_undirty(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.store_groups_undirty(uuid) TO service_role;

-- The numbering decision, as data. M = active + grouped (§5.1).
CREATE OR REPLACE FUNCTION public.store_group_plan(p_client_id uuid)
RETURNS TABLE (detachment_id uuid, sa_key text, old_group integer, new_group integer, is_stray boolean)
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  WITH m AS (
    SELECT d.id, d.store_group AS old_group, public.store_group_sa_key(d.id) AS sa_key
    FROM public.detachments d
    WHERE d.client_id = p_client_id
      AND d.status IN ('operational', 'single_post')
      AND d.store_group IS NOT NULL
  ),
  keyed AS (
    SELECT m.*,
      CASE
        WHEN m.sa_key = 'unassigned' THEN NULL
        WHEN m.sa_key LIKE 'raw:%' THEN substr(m.sa_key, 5)
        ELSE (SELECT lower(e.full_name) FROM public.employees e WHERE e.id = m.sa_key::uuid)
      END AS sa_sort_name
    FROM m
  ),
  buckets AS (
    SELECT old_group, sa_key, min(sa_sort_name) AS sa_sort_name, count(*) AS n
    FROM keyed GROUP BY old_group, sa_key
  ),
  owner AS (            -- step 5: the SA key with most branches keeps a shared number
    SELECT DISTINCT ON (old_group) old_group, sa_key AS owner_key
    FROM buckets
    ORDER BY old_group, n DESC, sa_sort_name NULLS LAST, sa_key
  ),
  flagged AS (
    SELECT b.old_group, b.sa_key, b.sa_sort_name, (b.sa_key <> o.owner_key) AS is_stray
    FROM buckets b JOIN owner o USING (old_group)
  ),
  blocks AS (           -- step 6: block position ignores strays (fallback: plan clarification 8)
    SELECT sa_key,
           coalesce(min(old_group) FILTER (WHERE NOT is_stray), min(old_group)) AS block_pos,
           min(sa_sort_name) AS sa_sort_name
    FROM flagged GROUP BY sa_key
  ),
  numbered AS (
    SELECT f.old_group, f.sa_key, f.is_stray,
           row_number() OVER (ORDER BY (f.sa_key = 'unassigned'), bl.block_pos,
                                       bl.sa_sort_name NULLS LAST, f.sa_key,
                                       f.is_stray, f.old_group)::int AS new_group
    FROM flagged f JOIN blocks bl USING (sa_key)
  )
  SELECT k.id, k.sa_key, k.old_group, n.new_group, n.is_stray
  FROM keyed k JOIN numbered n USING (old_group, sa_key)
$$;
REVOKE ALL ON FUNCTION public.store_group_plan(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.store_group_plan(uuid) TO service_role;

-- Renumber one client. Returns the number of log rows written (0 = no-op).
-- SECURITY DEFINER: one save renumbers a whole client and rewrites the names
-- table and the log, which have no write policies (§5.2).
CREATE OR REPLACE FUNCTION public.renumber_store_groups(p_client_id uuid, p_source text)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_prev    text  := coalesce(current_setting('app.store_groups_renumbering', true), '');
  v_run     uuid  := gen_random_uuid();
  v_actor   uuid  := auth.uid();
  v_plan    jsonb;
  v_names   jsonb;
  v_rel     jsonb;
  v_written integer := 0;
  v_n       integer;
BEGIN
  -- 1. scope
  IF NOT coalesce((SELECT c.gapless_store_groups FROM public.clients c WHERE c.id = p_client_id), false) THEN
    RETURN 0;
  END IF;
  -- 2. lock (re-entrant; normally already held via lock-first)
  PERFORM pg_advisory_xact_lock(hashtext('store_group_renumber'));
  PERFORM set_config('app.store_groups_renumbering', 'on', true);
  BEGIN
    -- 3. clear terminated
    INSERT INTO public.store_group_renumber_log (run_id, client_id, detachment_id, kind, old_group, new_group, trigger_source, actor)
    SELECT v_run, p_client_id, d.id, 'terminated_cleared', d.store_group, NULL, p_source, v_actor
    FROM public.detachments d
    WHERE d.client_id = p_client_id AND d.status = 'terminated' AND d.store_group IS NOT NULL;
    GET DIAGNOSTICS v_n = ROW_COUNT; v_written := v_written + v_n;
    UPDATE public.detachments SET store_group = NULL
    WHERE client_id = p_client_id AND status = 'terminated' AND store_group IS NOT NULL;

    -- 4–6. snapshot + order
    SELECT coalesce(jsonb_agg(jsonb_build_object('id', p.detachment_id, 'old', p.old_group, 'new', p.new_group)), '[]'::jsonb)
      INTO v_plan FROM public.store_group_plan(p_client_id) p;

    -- 7. one UPDATE for the branches
    INSERT INTO public.store_group_renumber_log (run_id, client_id, detachment_id, kind, old_group, new_group, trigger_source, actor)
    SELECT v_run, p_client_id, (e->>'id')::uuid, 'branch', (e->>'old')::int, (e->>'new')::int, p_source, v_actor
    FROM jsonb_array_elements(v_plan) e
    WHERE (e->>'old')::int <> (e->>'new')::int;
    GET DIAGNOSTICS v_n = ROW_COUNT; v_written := v_written + v_n;
    UPDATE public.detachments d SET store_group = (e->>'new')::int
    FROM jsonb_array_elements(v_plan) e
    WHERE d.id = (e->>'id')::uuid AND d.store_group IS DISTINCT FROM (e->>'new')::int;

    -- 8. names follow their group: want = every current name at each new number its old number maps to
    SELECT coalesce(jsonb_agg(jsonb_build_object('old', n.store_group, 'new', mv.new_group, 'name', n.name,
                                                 'by', n.updated_by, 'at', n.updated_at)), '[]'::jsonb)
      INTO v_names
    FROM public.store_group_names n
    JOIN (SELECT DISTINCT (e->>'old')::int AS old_group, (e->>'new')::int AS new_group
            FROM jsonb_array_elements(v_plan) e) mv ON mv.old_group = n.store_group
    WHERE n.client_id = p_client_id;

    IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_names) w WHERE (w->>'old')::int <> (w->>'new')::int)
       OR EXISTS (SELECT 1 FROM public.store_group_names n WHERE n.client_id = p_client_id
                    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_names) w WHERE (w->>'old')::int = n.store_group))
    THEN
      INSERT INTO public.store_group_renumber_log (run_id, client_id, kind, old_group, new_group, old_name, new_name, trigger_source, actor)
      SELECT v_run, p_client_id, 'name', (w->>'old')::int, (w->>'new')::int, w->>'name', w->>'name', p_source, v_actor
      FROM jsonb_array_elements(v_names) w WHERE (w->>'old')::int <> (w->>'new')::int;
      GET DIAGNOSTICS v_n = ROW_COUNT; v_written := v_written + v_n;

      INSERT INTO public.store_group_renumber_log (run_id, client_id, kind, old_group, old_name, trigger_source, actor)
      SELECT v_run, p_client_id, 'name_dropped', n.store_group, n.name, p_source, v_actor
      FROM public.store_group_names n
      WHERE n.client_id = p_client_id
        AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_names) w WHERE (w->>'old')::int = n.store_group);
      GET DIAGNOSTICS v_n = ROW_COUNT; v_written := v_written + v_n;

      DELETE FROM public.store_group_names WHERE client_id = p_client_id;
      INSERT INTO public.store_group_names (client_id, store_group, name, updated_by, updated_at)
      SELECT p_client_id, (w->>'new')::int, w->>'name', (w->>'by')::uuid, (w->>'at')::timestamptz
      FROM jsonb_array_elements(v_names) w;
    END IF;

    -- 8b. reliever pointers follow their BRANCH (extra E4). A pointer is valid iff its
    -- branch is in M on the pointer's number; it moves to that branch's new number
    -- (in a split, only the half holding the branch keeps it). Otherwise it is dropped.
    SELECT coalesce(jsonb_agg(jsonb_build_object('old', r.store_group, 'new', (e->>'new')::int,
             'det', r.detachment_id, 'by', r.updated_by, 'at', r.updated_at)), '[]'::jsonb)
      INTO v_rel
    FROM public.store_group_relievers r
    JOIN jsonb_array_elements(v_plan) e
      ON (e->>'id')::uuid = r.detachment_id AND (e->>'old')::int = r.store_group
    WHERE r.client_id = p_client_id;

    IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_rel) w WHERE (w->>'old')::int <> (w->>'new')::int)
       OR (SELECT count(*) FROM public.store_group_relievers r WHERE r.client_id = p_client_id) <> jsonb_array_length(v_rel)
    THEN
      INSERT INTO public.store_group_renumber_log (run_id, client_id, detachment_id, old_detachment_id, kind, old_group, new_group, trigger_source, actor)
      SELECT v_run, p_client_id, (w->>'det')::uuid, (w->>'det')::uuid, 'reliever', (w->>'old')::int, (w->>'new')::int, p_source, v_actor
      FROM jsonb_array_elements(v_rel) w WHERE (w->>'old')::int <> (w->>'new')::int;
      GET DIAGNOSTICS v_n = ROW_COUNT; v_written := v_written + v_n;

      INSERT INTO public.store_group_renumber_log (run_id, client_id, old_detachment_id, kind, old_group, trigger_source, actor)
      SELECT v_run, p_client_id, r.detachment_id, 'reliever_dropped', r.store_group, p_source, v_actor
      FROM public.store_group_relievers r
      WHERE r.client_id = p_client_id
        AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_rel) w WHERE (w->>'old')::int = r.store_group);
      GET DIAGNOSTICS v_n = ROW_COUNT; v_written := v_written + v_n;

      DELETE FROM public.store_group_relievers WHERE client_id = p_client_id;
      INSERT INTO public.store_group_relievers (client_id, store_group, detachment_id, updated_by, updated_at)
      SELECT p_client_id, (w->>'new')::int, (w->>'det')::uuid, (w->>'by')::uuid, (w->>'at')::timestamptz
      FROM jsonb_array_elements(v_rel) w;
    END IF;

    -- 9. restore the flag; this client is clean
    PERFORM set_config('app.store_groups_renumbering', v_prev, true);
    PERFORM public.store_groups_undirty(p_client_id);
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('app.store_groups_renumbering', v_prev, true);
    RAISE;
  END;
  RETURN v_written;
END $$;
REVOKE ALL ON FUNCTION public.renumber_store_groups(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.renumber_store_groups(uuid, text) TO service_role;

-- ── 6. Triggers: lock first, mark dirty, renumber at COMMIT (§5.3) ───
-- Add a client to this transaction's dirty set, unless the renumber itself is
-- writing, or the client is not enabled (plan clarification 4).
CREATE OR REPLACE FUNCTION public.store_groups_mark_dirty(p_client_id uuid)
RETURNS void
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v text := coalesce(current_setting('app.store_groups_dirty', true), '');
BEGIN
  IF p_client_id IS NULL THEN RETURN; END IF;
  IF coalesce(current_setting('app.store_groups_renumbering', true), '') = 'on' THEN RETURN; END IF;
  IF strpos(v, p_client_id::text || ',') > 0 THEN RETURN; END IF;
  IF NOT coalesce((SELECT c.gapless_store_groups FROM public.clients c WHERE c.id = p_client_id), false) THEN RETURN; END IF;
  PERFORM set_config('app.store_groups_dirty', v || p_client_id::text || ',', true);
END $$;
REVOKE ALL ON FUNCTION public.store_groups_mark_dirty(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.store_groups_mark_dirty(uuid) TO service_role;

-- (a) Lock FIRST — before the statement locks any row, so a renumber can never
-- wait on a row held by a transaction that is itself waiting on this lock.
CREATE OR REPLACE FUNCTION public.store_groups_lock_first()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.clients WHERE gapless_store_groups) THEN
    PERFORM pg_advisory_xact_lock(hashtext('store_group_renumber'));
  END IF;
  RETURN NULL;
END $$;

-- (c) Dirty marking, immediate, per row.
CREATE OR REPLACE FUNCTION public.store_groups_dirty_detachment()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN PERFORM public.store_groups_mark_dirty(OLD.client_id); END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN PERFORM public.store_groups_mark_dirty(NEW.client_id); END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION public.store_groups_dirty_supervisor()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  -- A row removed by the ON DELETE CASCADE of a detachments DELETE finds no
  -- detachment here: skip it — that DELETE already marked its client (§5.3b).
  IF TG_OP IN ('UPDATE', 'DELETE') AND OLD.position = 'Security Assistant' THEN
    PERFORM public.store_groups_mark_dirty((SELECT d.client_id FROM public.detachments d WHERE d.id = OLD.detachment_id));
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.position = 'Security Assistant' THEN
    PERFORM public.store_groups_mark_dirty((SELECT d.client_id FROM public.detachments d WHERE d.id = NEW.detachment_id));
  END IF;
  RETURN NULL;
END $$;

-- Decision D6: the SA key prefers employee_type = 'sa', so a type change on someone
-- listed as 'Security Assistant' can change a store's key with no write to
-- detachments or detachment_supervisors. Mark every client they are listed on.
CREATE OR REPLACE FUNCTION public.store_groups_dirty_employee()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE r record;
BEGIN
  FOR r IN SELECT DISTINCT d.client_id FROM public.detachment_supervisors ds
             JOIN public.detachments d ON d.id = ds.detachment_id
            WHERE ds.employee_id = NEW.id AND ds.position = 'Security Assistant'
  LOOP
    PERFORM public.store_groups_mark_dirty(r.client_id);
  END LOOP;
  RETURN NULL;
END $$;

-- (b) At COMMIT: renumber every dirty client once (plan clarification 3).
CREATE OR REPLACE FUNCTION public.store_groups_flush_dirty()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v    text;
  v_id uuid;
BEGIN
  LOOP
    v := coalesce(current_setting('app.store_groups_dirty', true), '');
    EXIT WHEN v = '';
    v_id := split_part(v, ',', 1)::uuid;
    PERFORM public.store_groups_undirty(v_id);  -- first: a client switched off mid-transaction cannot loop
    PERFORM public.renumber_store_groups(v_id, 'commit');
  END LOOP;
  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION public.store_groups_lock_first(), public.store_groups_dirty_detachment(),
  public.store_groups_dirty_supervisor(), public.store_groups_dirty_employee(), public.store_groups_flush_dirty()
  FROM PUBLIC, anon, authenticated;

-- NAME ORDER MATTERS. Postgres fires same-event AFTER triggers in NAME order. The commit-time flush
-- (store_groups_zz_commit_*) therefore has to sort AFTER the dirty markers (store_groups_dirty_*): with a
-- name like store_groups_zz_commit_* a non-deferred run flushes BEFORE the client is marked dirty and never
-- renumbers, which makes the CONTROL arm and the deferral mutation toothless.
-- detachments
DROP TRIGGER IF EXISTS store_groups_lock_ins ON public.detachments;
DROP TRIGGER IF EXISTS store_groups_lock_del ON public.detachments;
DROP TRIGGER IF EXISTS store_groups_lock_upd ON public.detachments;
CREATE TRIGGER store_groups_lock_ins BEFORE INSERT ON public.detachments
  FOR EACH STATEMENT EXECUTE FUNCTION public.store_groups_lock_first();
CREATE TRIGGER store_groups_lock_del BEFORE DELETE ON public.detachments
  FOR EACH STATEMENT EXECUTE FUNCTION public.store_groups_lock_first();
-- UPDATE OF fires whenever a listed column is in the SET list, even unchanged:
-- a full-row DetachmentForm save takes the lock too (rare, harmless). The hot
-- single-purpose updates (duty hours, drift, geocode) never name these columns.
CREATE TRIGGER store_groups_lock_upd BEFORE UPDATE OF store_group, status, client_id, sa_name_raw ON public.detachments
  FOR EACH STATEMENT EXECUTE FUNCTION public.store_groups_lock_first();

DROP TRIGGER IF EXISTS store_groups_dirty_ins ON public.detachments;
DROP TRIGGER IF EXISTS store_groups_dirty_upd ON public.detachments;
DROP TRIGGER IF EXISTS store_groups_dirty_del ON public.detachments;
CREATE TRIGGER store_groups_dirty_ins AFTER INSERT ON public.detachments
  FOR EACH ROW EXECUTE FUNCTION public.store_groups_dirty_detachment();
CREATE TRIGGER store_groups_dirty_upd AFTER UPDATE ON public.detachments
  FOR EACH ROW WHEN (OLD.store_group IS DISTINCT FROM NEW.store_group OR OLD.status IS DISTINCT FROM NEW.status
                  OR OLD.client_id IS DISTINCT FROM NEW.client_id OR OLD.sa_name_raw IS DISTINCT FROM NEW.sa_name_raw)
  EXECUTE FUNCTION public.store_groups_dirty_detachment();
CREATE TRIGGER store_groups_dirty_del AFTER DELETE ON public.detachments
  FOR EACH ROW EXECUTE FUNCTION public.store_groups_dirty_detachment();

DROP TRIGGER IF EXISTS store_groups_zz_commit_ins ON public.detachments;
DROP TRIGGER IF EXISTS store_groups_zz_commit_upd ON public.detachments;
DROP TRIGGER IF EXISTS store_groups_zz_commit_del ON public.detachments;
CREATE CONSTRAINT TRIGGER store_groups_zz_commit_ins AFTER INSERT ON public.detachments
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.store_groups_flush_dirty();
CREATE CONSTRAINT TRIGGER store_groups_zz_commit_upd AFTER UPDATE ON public.detachments
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (OLD.store_group IS DISTINCT FROM NEW.store_group OR OLD.status IS DISTINCT FROM NEW.status
     OR OLD.client_id IS DISTINCT FROM NEW.client_id OR OLD.sa_name_raw IS DISTINCT FROM NEW.sa_name_raw)
  EXECUTE FUNCTION public.store_groups_flush_dirty();
CREATE CONSTRAINT TRIGGER store_groups_zz_commit_del AFTER DELETE ON public.detachments
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.store_groups_flush_dirty();

-- detachment_supervisors
DROP TRIGGER IF EXISTS store_groups_lock_sup ON public.detachment_supervisors;
CREATE TRIGGER store_groups_lock_sup BEFORE INSERT OR UPDATE OR DELETE ON public.detachment_supervisors
  FOR EACH STATEMENT EXECUTE FUNCTION public.store_groups_lock_first();

DROP TRIGGER IF EXISTS store_groups_dirty_sup_ins ON public.detachment_supervisors;
DROP TRIGGER IF EXISTS store_groups_dirty_sup_upd ON public.detachment_supervisors;
DROP TRIGGER IF EXISTS store_groups_dirty_sup_del ON public.detachment_supervisors;
CREATE TRIGGER store_groups_dirty_sup_ins AFTER INSERT ON public.detachment_supervisors
  FOR EACH ROW WHEN (NEW.position = 'Security Assistant')
  EXECUTE FUNCTION public.store_groups_dirty_supervisor();
CREATE TRIGGER store_groups_dirty_sup_upd AFTER UPDATE ON public.detachment_supervisors
  FOR EACH ROW WHEN ((OLD.position = 'Security Assistant' OR NEW.position = 'Security Assistant')
                 AND (OLD.position IS DISTINCT FROM NEW.position OR OLD.employee_id IS DISTINCT FROM NEW.employee_id
                      OR OLD.detachment_id IS DISTINCT FROM NEW.detachment_id))
  EXECUTE FUNCTION public.store_groups_dirty_supervisor();
CREATE TRIGGER store_groups_dirty_sup_del AFTER DELETE ON public.detachment_supervisors
  FOR EACH ROW WHEN (OLD.position = 'Security Assistant')
  EXECUTE FUNCTION public.store_groups_dirty_supervisor();

DROP TRIGGER IF EXISTS store_groups_zz_commit_sup_ins ON public.detachment_supervisors;
DROP TRIGGER IF EXISTS store_groups_zz_commit_sup_upd ON public.detachment_supervisors;
DROP TRIGGER IF EXISTS store_groups_zz_commit_sup_del ON public.detachment_supervisors;
CREATE CONSTRAINT TRIGGER store_groups_zz_commit_sup_ins AFTER INSERT ON public.detachment_supervisors
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.position = 'Security Assistant')
  EXECUTE FUNCTION public.store_groups_flush_dirty();
CREATE CONSTRAINT TRIGGER store_groups_zz_commit_sup_upd AFTER UPDATE ON public.detachment_supervisors
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN ((OLD.position = 'Security Assistant' OR NEW.position = 'Security Assistant')
    AND (OLD.position IS DISTINCT FROM NEW.position OR OLD.employee_id IS DISTINCT FROM NEW.employee_id
         OR OLD.detachment_id IS DISTINCT FROM NEW.detachment_id))
  EXECUTE FUNCTION public.store_groups_flush_dirty();
CREATE CONSTRAINT TRIGGER store_groups_zz_commit_sup_del AFTER DELETE ON public.detachment_supervisors
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD.position = 'Security Assistant')
  EXECUTE FUNCTION public.store_groups_flush_dirty();

-- employees (decision D6: employee_type feeds the SA key). UPDATE OF fires when the
-- column is in the SET list, so a full-row employee form save takes the lock too.
-- Only while some client is enabled, released at COMMIT. The hot single-purpose
-- employee updates never name employee_type.
DROP TRIGGER IF EXISTS store_groups_lock_emp ON public.employees;
DROP TRIGGER IF EXISTS store_groups_dirty_emp ON public.employees;
DROP TRIGGER IF EXISTS store_groups_zz_commit_emp ON public.employees;
CREATE TRIGGER store_groups_lock_emp BEFORE UPDATE OF employee_type ON public.employees
  FOR EACH STATEMENT EXECUTE FUNCTION public.store_groups_lock_first();
CREATE TRIGGER store_groups_dirty_emp AFTER UPDATE OF employee_type ON public.employees
  FOR EACH ROW WHEN (OLD.employee_type IS DISTINCT FROM NEW.employee_type)
  EXECUTE FUNCTION public.store_groups_dirty_employee();
CREATE CONSTRAINT TRIGGER store_groups_zz_commit_emp AFTER UPDATE OF employee_type ON public.employees
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD.employee_type IS DISTINCT FROM NEW.employee_type)
  EXECUTE FUNCTION public.store_groups_flush_dirty();

-- ── 7. Authorization + one RPC per user action (§6) ──────────────────
-- DB authorization contract. Section rights (admin classifications) stay in the
-- app layer (requireSectionEdit('master-lists')) — no SQL helper exists for them.
-- The 'sa' role conjunct matters: sa_supervised_client_ids() proves only the
-- assignment link, so without it a guard-only account linked to an SA employee passes.
CREATE OR REPLACE FUNCTION public.can_edit_store_groups(p_client_id uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT (SELECT auth.uid()) IS NOT NULL
     AND public.is_active_user()
     AND EXISTS (
       SELECT 1 FROM public.profiles p
       WHERE p.id = (SELECT auth.uid())
         AND ( 'admin' = ANY (coalesce(p.roles, '{}'::text[]))
            OR ( 'sa' = ANY (coalesce(p.roles, '{}'::text[]))
                 AND p_client_id IN (SELECT public.sa_supervised_client_ids()) ) ))
$$;
REVOKE ALL ON FUNCTION public.can_edit_store_groups(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_edit_store_groups(uuid) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.store_groups_require_edit(p_client_id uuid)
RETURNS void
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT public.can_edit_store_groups(p_client_id) THEN
    RAISE EXCEPTION 'Not authorized to edit store groups' USING ERRCODE = '42501';
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.store_groups_require_edit(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.store_groups_require_edit(uuid) TO service_role;

-- The anchor's CURRENT active group membership, sorted.
CREATE OR REPLACE FUNCTION public.store_group_members(p_anchor_id uuid)
RETURNS uuid[]
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  SELECT coalesce(array_agg(d.id ORDER BY d.id), '{}'::uuid[])
  FROM public.detachments a
  JOIN public.detachments d ON d.client_id = a.client_id AND d.store_group = a.store_group
  WHERE a.id = p_anchor_id AND a.store_group IS NOT NULL
    AND a.status IN ('operational', 'single_post') AND d.status IN ('operational', 'single_post')
$$;
REVOKE ALL ON FUNCTION public.store_group_members(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.store_group_members(uuid) TO service_role;

-- The one place the stale-page refusal (SG409) is worded, so the three call sites below cannot drift.
CREATE OR REPLACE FUNCTION public.store_groups_raise_stale()
RETURNS void
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'This group changed — refresh the page and try again.' USING ERRCODE = 'SG409';
END $$;
REVOKE ALL ON FUNCTION public.store_groups_raise_stale() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.store_groups_raise_stale() TO service_role;

-- Group identity = anchor + the members the page saw (§6). Returns the anchor's
-- current number. A pure renumber keeps member sets, so it never trips this.
CREATE OR REPLACE FUNCTION public.store_groups_check_identity(p_anchor_id uuid, p_seen_members uuid[])
RETURNS integer
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_members uuid[] := public.store_group_members(p_anchor_id);
BEGIN
  IF cardinality(v_members) = 0
     OR v_members <> coalesce((SELECT array_agg(DISTINCT x ORDER BY x) FROM unnest(p_seen_members) x), '{}'::uuid[]) THEN
    PERFORM public.store_groups_raise_stale();
  END IF;
  RETURN (SELECT d.store_group FROM public.detachments d WHERE d.id = p_anchor_id);
END $$;
REVOKE ALL ON FUNCTION public.store_groups_check_identity(uuid, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.store_groups_check_identity(uuid, uuid[]) TO service_role;

-- The preamble the two anchor-based RPCs (rename, reliever) share: client of the anchor read WITHOUT a
-- row lock, caller authorized BEFORE anything is revealed (a missing anchor has a NULL client, which only
-- an admin passes), then the stale-page identity check. Returns the anchor's client and current number.
-- The anchor row is then share-locked (it blocks a concurrent client_id change until we commit) and its
-- client re-read: if the branch moved to another client between the first read and the lock, the caller must
-- be authorized for THAT client too (rename and reliever both come through here).
CREATE OR REPLACE FUNCTION public.store_groups_open_group(
  p_anchor_id uuid, p_seen_members uuid[], OUT o_client uuid, OUT o_group integer)
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_locked uuid;
BEGIN
  SELECT d.client_id INTO o_client FROM public.detachments d WHERE d.id = p_anchor_id;
  PERFORM public.store_groups_require_edit(o_client);
  SELECT d.client_id INTO v_locked FROM public.detachments d WHERE d.id = p_anchor_id FOR SHARE;
  IF v_locked IS DISTINCT FROM o_client THEN
    PERFORM public.store_groups_require_edit(v_locked);   -- re-check after the lock
    o_client := v_locked;
  END IF;
  IF o_client IS NULL THEN
    PERFORM public.store_groups_raise_stale();
  END IF;
  o_group := public.store_groups_check_identity(p_anchor_id, p_seen_members);
END $$;
REVOKE ALL ON FUNCTION public.store_groups_open_group(uuid, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.store_groups_open_group(uuid, uuid[]) TO service_role;

CREATE OR REPLACE FUNCTION public.move_store_group_branch(
  p_detachment_id uuid, p_mode text, p_anchor_id uuid DEFAULT NULL, p_seen_members uuid[] DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_branch    record;
  v_client    uuid;
  v_target    integer;
  v_prev_name text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('store_group_renumber'));  -- FIRST statement (§6)
  -- Authorize BEFORE answering "not found" (no existence oracle) and before taking a row lock.
  SELECT d.client_id INTO v_client FROM public.detachments d WHERE d.id = p_detachment_id;
  PERFORM public.store_groups_require_edit(v_client);
  SELECT d.id, d.client_id, d.status, d.store_group INTO v_branch
    FROM public.detachments d WHERE d.id = p_detachment_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Branch not found' USING ERRCODE = 'SG404';
  END IF;
  IF v_branch.client_id IS DISTINCT FROM v_client THEN   -- the branch changed client between the read and the lock
    PERFORM public.store_groups_require_edit(v_branch.client_id);
  END IF;
  IF v_branch.client_id IS NULL THEN
    RAISE EXCEPTION 'Branch not found' USING ERRCODE = 'SG404';
  END IF;
  SELECT n.name INTO v_prev_name FROM public.store_group_names n
   WHERE n.client_id = v_branch.client_id AND n.store_group = v_branch.store_group;

  IF p_mode = 'remove' THEN
    v_target := NULL;
  ELSIF p_mode IS NULL OR p_mode NOT IN ('join', 'new') THEN   -- NULL is an unknown move too, never a join
    RAISE EXCEPTION 'Unknown move' USING ERRCODE = 'SG422';
  ELSIF v_branch.status NOT IN ('operational', 'single_post') THEN
    RAISE EXCEPTION 'This branch is not active' USING ERRCODE = 'SG422';
  ELSIF p_mode = 'new' THEN
    SELECT coalesce(max(d.store_group), 0) + 1 INTO v_target   -- under the lock (plan clarification 7)
      FROM public.detachments d WHERE d.client_id = v_branch.client_id AND d.store_group IS NOT NULL;
  ELSE  -- join
    IF NOT EXISTS (SELECT 1 FROM public.detachments a WHERE a.id = p_anchor_id AND a.client_id = v_branch.client_id) THEN
      PERFORM public.store_groups_raise_stale();
    END IF;
    v_target := public.store_groups_check_identity(p_anchor_id, p_seen_members);
    IF public.store_group_sa_key(p_anchor_id) <> public.store_group_sa_key(p_detachment_id) THEN
      RAISE EXCEPTION 'That group belongs to another SA' USING ERRCODE = 'SG422';
    END IF;
  END IF;

  IF v_branch.store_group IS DISTINCT FROM v_target THEN
    -- store_group ONLY — never area (the old PS popover re-sent the rendered area).
    UPDATE public.detachments SET store_group = v_target WHERE id = p_detachment_id;
    INSERT INTO public.store_group_renumber_log (run_id, client_id, detachment_id, kind, old_group, new_group, trigger_source, actor)
    VALUES (gen_random_uuid(), v_branch.client_id, p_detachment_id, 'branch', v_branch.store_group, v_target, 'rpc:move', auth.uid());
  END IF;
  PERFORM public.renumber_store_groups(v_branch.client_id, 'rpc:move');  -- no-op for a non-enabled client (§4.1)
  -- prev_* = the label the user saw before the change (extra E3: before → after audit labels)
  RETURN public.store_group_label_for(p_detachment_id)
      || jsonb_build_object('prev_store_group', v_branch.store_group, 'prev_name', v_prev_name);
END $$;
REVOKE ALL ON FUNCTION public.move_store_group_branch(uuid, text, uuid, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.move_store_group_branch(uuid, text, uuid, uuid[]) TO authenticated;

CREATE OR REPLACE FUNCTION public.reassign_store_group_branch(p_old_id uuid, p_new_id uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_old        record;
  v_new        record;
  v_old_client uuid;
  v_new_client uuid;
  v_key        text;
  v_prev_name  text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('store_group_renumber'));  -- FIRST statement (§6)
  IF p_old_id IS NULL OR p_new_id IS NULL OR p_old_id = p_new_id THEN
    RAISE EXCEPTION 'Pick a different branch' USING ERRCODE = 'SG422';
  END IF;
  -- Authorize on BOTH branches' clients before any existence / same-client answer (no oracle), and
  -- before any row lock. A missing row has a NULL client, which only an admin passes.
  SELECT d.client_id INTO v_old_client FROM public.detachments d WHERE d.id = p_old_id;
  SELECT d.client_id INTO v_new_client FROM public.detachments d WHERE d.id = p_new_id;
  PERFORM public.store_groups_require_edit(v_old_client);
  IF v_new_client IS DISTINCT FROM v_old_client THEN PERFORM public.store_groups_require_edit(v_new_client); END IF;
  SELECT d.id, d.client_id, d.status, d.store_group, d.sa_name_raw INTO v_old
    FROM public.detachments d WHERE d.id = p_old_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Branch not found' USING ERRCODE = 'SG404'; END IF;
  IF v_old.client_id IS DISTINCT FROM v_old_client THEN PERFORM public.store_groups_require_edit(v_old.client_id); END IF;
  SELECT d.id, d.client_id, d.status, d.store_group INTO v_new
    FROM public.detachments d WHERE d.id = p_new_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Branch not found' USING ERRCODE = 'SG404'; END IF;
  IF v_new.client_id IS DISTINCT FROM v_new_client THEN PERFORM public.store_groups_require_edit(v_new.client_id); END IF;
  IF v_old.client_id IS NULL OR v_old.client_id IS DISTINCT FROM v_new.client_id THEN
    RAISE EXCEPTION 'Both branches must belong to the same client' USING ERRCODE = 'SG422';
  END IF;
  IF v_old.status NOT IN ('operational', 'single_post') OR v_old.store_group IS NULL THEN
    RAISE EXCEPTION 'This branch is not in an active group' USING ERRCODE = 'SG422';
  END IF;
  IF v_new.status NOT IN ('operational', 'single_post') THEN   -- plan clarification 6
    RAISE EXCEPTION 'The replacement branch is not active' USING ERRCODE = 'SG422';
  END IF;

  v_key := public.store_group_sa_key(p_old_id);   -- captured BEFORE clearing
  SELECT n.name INTO v_prev_name FROM public.store_group_names n
   WHERE n.client_id = v_new.client_id AND n.store_group = v_new.store_group;
  UPDATE public.detachments SET store_group = v_old.store_group, sa_name_raw = v_old.sa_name_raw WHERE id = p_new_id;
  UPDATE public.detachments SET store_group = NULL, sa_name_raw = NULL WHERE id = p_old_id;
  IF public.store_group_sa_key(p_new_id) <> v_key THEN
    RAISE EXCEPTION 'Assign the SA to the new branch first (Supervisors tab).' USING ERRCODE = 'SG422';
  END IF;

  INSERT INTO public.store_group_renumber_log (run_id, client_id, detachment_id, kind, old_group, new_group, trigger_source, actor)
  VALUES (gen_random_uuid(), v_old.client_id, p_new_id, 'branch', v_new.store_group, v_old.store_group, 'rpc:reassign', auth.uid()),
         (gen_random_uuid(), v_old.client_id, p_old_id, 'branch', v_old.store_group, NULL, 'rpc:reassign', auth.uid());
  -- If the old branch was its group's reliever, the replacement takes over the pointer (the renumber would
  -- otherwise drop it: the old branch is no longer in the group). Logged the way set_store_group_reliever logs it.
  UPDATE public.store_group_relievers r
     SET detachment_id = p_new_id, updated_by = auth.uid(), updated_at = now()
   WHERE r.client_id = v_old.client_id AND r.store_group = v_old.store_group AND r.detachment_id = p_old_id;
  IF FOUND THEN
    INSERT INTO public.store_group_renumber_log (run_id, client_id, detachment_id, old_detachment_id, kind, old_group, new_group, trigger_source, actor)
    VALUES (gen_random_uuid(), v_old.client_id, p_new_id, p_old_id, 'reliever', v_old.store_group, v_old.store_group, 'rpc:reassign', auth.uid());
  END IF;
  PERFORM public.renumber_store_groups(v_old.client_id, 'rpc:reassign');
  RETURN public.store_group_label_for(p_new_id)
      || jsonb_build_object('prev_store_group', v_new.store_group, 'prev_name', v_prev_name);
END $$;
REVOKE ALL ON FUNCTION public.reassign_store_group_branch(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reassign_store_group_branch(uuid, uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.set_store_group_name(p_anchor_id uuid, p_seen_members uuid[], p_name text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_client uuid;
  v_group  integer;
  -- Controller ruling: trim ALL whitespace (tab, newline, CR, and U+00A0 non-breaking space), not just spaces, so a name of only a tab
  -- or newline deletes the name instead of storing something that renders blank. Names then satisfy the
  -- table CHECK (name = btrim(name)) as well, because the stored text has no outer whitespace at all.
  -- The NBSP is built with chr(160) so the source holds no escape or invisible character.
  v_name   text := nullif(regexp_replace(coalesce(p_name, ''), '^[[:space:]' || chr(160) || ']+|[[:space:]' || chr(160) || ']+$', '', 'g'), '');
  v_old    text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('store_group_renumber'));  -- FIRST statement (§6)
  SELECT o.o_client, o.o_group INTO v_client, v_group
    FROM public.store_groups_open_group(p_anchor_id, p_seen_members) o;   -- authorize, then identity (shared with the reliever RPC)
  IF char_length(v_name) > 40 THEN
    RAISE EXCEPTION 'Group names can be at most 40 characters' USING ERRCODE = 'SG422';
  END IF;

  SELECT n.name INTO v_old FROM public.store_group_names n WHERE n.client_id = v_client AND n.store_group = v_group;
  IF v_name IS NULL THEN
    DELETE FROM public.store_group_names WHERE client_id = v_client AND store_group = v_group;
  ELSE
    INSERT INTO public.store_group_names (client_id, store_group, name, updated_by, updated_at)
    VALUES (v_client, v_group, v_name, auth.uid(), now())
    ON CONFLICT (client_id, store_group) DO UPDATE
      SET name = EXCLUDED.name, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at;
  END IF;
  IF v_old IS DISTINCT FROM v_name THEN
    INSERT INTO public.store_group_renumber_log (run_id, client_id, kind, old_group, new_group, old_name, new_name, trigger_source, actor)
    VALUES (gen_random_uuid(), v_client, 'name', v_group, v_group, v_old, v_name, 'rpc:rename', auth.uid());
  END IF;
  RETURN jsonb_build_object('store_group', v_group, 'name', v_name, 'prev_store_group', v_group, 'prev_name', v_old);
END $$;
REVOKE ALL ON FUNCTION public.set_store_group_name(uuid, uuid[], text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_store_group_name(uuid, uuid[], text) TO authenticated;

-- Extra E4: choose which branch of a group carries its reliever (slot 5).
-- NULL clears it (back to "first branch by name").
CREATE OR REPLACE FUNCTION public.set_store_group_reliever(p_anchor_id uuid, p_seen_members uuid[], p_detachment_id uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_client uuid;
  v_group  integer;
  v_old    uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('store_group_renumber'));  -- FIRST statement (§6)
  SELECT o.o_client, o.o_group INTO v_client, v_group
    FROM public.store_groups_open_group(p_anchor_id, p_seen_members) o;   -- authorize, then identity (shared with the rename RPC)
  IF p_detachment_id IS NOT NULL AND NOT (p_detachment_id = ANY (public.store_group_members(p_anchor_id))) THEN
    RAISE EXCEPTION 'Pick a branch from this group' USING ERRCODE = 'SG422';
  END IF;

  SELECT r.detachment_id INTO v_old FROM public.store_group_relievers r
   WHERE r.client_id = v_client AND r.store_group = v_group;
  IF p_detachment_id IS NULL THEN
    DELETE FROM public.store_group_relievers WHERE client_id = v_client AND store_group = v_group;
  ELSE
    INSERT INTO public.store_group_relievers (client_id, store_group, detachment_id, updated_by, updated_at)
    VALUES (v_client, v_group, p_detachment_id, auth.uid(), now())
    ON CONFLICT (client_id, store_group) DO UPDATE
      SET detachment_id = EXCLUDED.detachment_id, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at;
  END IF;
  IF v_old IS DISTINCT FROM p_detachment_id THEN
    INSERT INTO public.store_group_renumber_log (run_id, client_id, detachment_id, old_detachment_id, kind, old_group, new_group, trigger_source, actor)
    VALUES (gen_random_uuid(), v_client, p_detachment_id, v_old, 'reliever', v_group, v_group, 'rpc:reliever', auth.uid());
  END IF;
  RETURN jsonb_build_object('store_group', v_group, 'reliever_id', p_detachment_id, 'prev_reliever_id', v_old);
END $$;
REVOKE ALL ON FUNCTION public.set_store_group_reliever(uuid, uuid[], uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_store_group_reliever(uuid, uuid[], uuid) TO authenticated;
