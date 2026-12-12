-- 20261020120000_client_ids_and_groups.sql
-- Legacy Client ID per company + Client Groups (spec docs/superpowers/specs/2026-10-19-client-ids-groups-design.md §2).
-- Additive and inert until the app ships: two nullable columns, one new table, one RPC.
--
-- clients.client_number is the old system's "Client ID" (UI label). It is NOT named client_id: that name is the uuid FK
-- to clients on a dozen tables, and clients.client_id meaning an integer would be a trap in every join and embed.
--
-- client_groups: read by every active signed-in user (same as clients); written by the active admin tier only. Sessions
-- hold column grants on `name` only, so id / created_by / created_at are always the database's own values.
-- Direct PostgREST/RPC writes by a Clients-restricted admin bypass the app's section gate and audit (owner accepted, §2.3).
--
-- No top-level DROP anywhere (the Supabase MCP apply refuses it); policies are created inside DO blocks (idempotent).

CREATE TABLE IF NOT EXISTS public.client_groups (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  created_by  uuid DEFAULT auth.uid() REFERENCES public.profiles(id) ON DELETE SET NULL,
  CONSTRAINT client_groups_name_clean CHECK (name = btrim(name) AND char_length(name) BETWEEN 1 AND 120)
);
CREATE UNIQUE INDEX IF NOT EXISTS client_groups_name_lower_key ON public.client_groups (lower(name));
CREATE INDEX IF NOT EXISTS client_groups_created_by_idx ON public.client_groups (created_by);

ALTER TABLE public.clients ADD COLUMN IF NOT EXISTS client_number integer;
ALTER TABLE public.clients ADD COLUMN IF NOT EXISTS client_group_id uuid REFERENCES public.client_groups(id) ON DELETE SET NULL;
DO $con$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'clients_client_number_positive' AND conrelid = 'public.clients'::regclass) THEN
    ALTER TABLE public.clients ADD CONSTRAINT clients_client_number_positive CHECK (client_number IS NULL OR client_number > 0);
  END IF;
  -- DEFERRABLE INITIALLY IMMEDIATE: ordinary edits behave as a plain unique constraint; the import RPC defers it so a
  -- file that swaps or chains IDs between companies is judged on the final state.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'clients_client_number_key' AND conrelid = 'public.clients'::regclass) THEN
    ALTER TABLE public.clients ADD CONSTRAINT clients_client_number_key UNIQUE (client_number) DEFERRABLE INITIALLY IMMEDIATE;
  END IF;
END
$con$;
CREATE INDEX IF NOT EXISTS clients_client_group_id_idx ON public.clients (client_group_id);
COMMENT ON COLUMN public.clients.client_number IS 'Legacy "Client ID" from the old system (UI label Client ID). Not an FK.';

ALTER TABLE public.client_groups ENABLE ROW LEVEL SECURITY;

-- BEGIN POLICIES
DO $pol$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'client_groups'
                 AND policyname = 'client_groups: authenticated read') THEN
    CREATE POLICY "client_groups: authenticated read" ON public.client_groups
      FOR SELECT TO authenticated
      USING ((SELECT public.is_active_user()));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'client_groups'
                 AND policyname = 'client_groups: admin tier insert') THEN
    CREATE POLICY "client_groups: admin tier insert" ON public.client_groups
      FOR INSERT TO authenticated
      WITH CHECK ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier())
                  AND (created_by IS NULL OR created_by = (SELECT auth.uid())));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'client_groups'
                 AND policyname = 'client_groups: admin tier update') THEN
    CREATE POLICY "client_groups: admin tier update" ON public.client_groups
      FOR UPDATE TO authenticated
      USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()))
      WITH CHECK ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'client_groups'
                 AND policyname = 'client_groups: admin tier delete') THEN
    CREATE POLICY "client_groups: admin tier delete" ON public.client_groups
      FOR DELETE TO authenticated
      USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));
  END IF;
END
$pol$;
-- END POLICIES

GRANT SELECT, DELETE ON public.client_groups TO authenticated;
GRANT INSERT (name), UPDATE (name) ON public.client_groups TO authenticated;
GRANT ALL ON public.client_groups TO service_role;

-- Apply a confirmed import in ONE transaction (spec §2.4). SECURITY INVOKER: the caller's RLS applies, so this can never
-- do more than the same user could with direct writes. No EXCEPTION block: failures propagate and roll the call back.
CREATE OR REPLACE FUNCTION public.import_client_identifiers(p_rows jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_n          int;
  v_updated    int;
  v_assigned   int;
  v_import_id  uuid := gen_random_uuid();
  v_created    jsonb := '[]'::jsonb;
  v_companies  jsonb;
  v_new_id     uuid;
  r            record;
  v_uuid_re    constant text := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
BEGIN
  IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' THEN
    RAISE EXCEPTION 'client_ids_import_invalid' USING ERRCODE = '22023';
  END IF;
  v_n := jsonb_array_length(p_rows);
  IF v_n = 0 OR v_n > 1000 THEN
    RAISE EXCEPTION 'client_ids_import_invalid' USING ERRCODE = '22023';
  END IF;

  -- Shape, checked on the raw JSON BEFORE any cast or jsonb_to_recordset, so malformed input always surfaces as 22023
  -- client_ids_import_invalid (never a native 22P02 / 22003 / 22023 from a cast). Every element must be an object;
  -- client_id / expect_group_id / group.id canonical uuid text; expect_number / new_number whole JSON numbers in
  -- 1..2147483647 (or null / absent); a group is null / absent, {kind:'existing', id, name} or {kind:'new', name 1-120
  -- chars after btrim}; and each row changes something. Each test is coalesced so a missing key can never make the
  -- predicate NULL (which would let a malformed row through).
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_rows) t(e) WHERE jsonb_typeof(e) IS DISTINCT FROM 'object') THEN
    RAISE EXCEPTION 'client_ids_import_invalid' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1
      FROM jsonb_array_elements(p_rows) t(e)
     CROSS JOIN LATERAL (SELECT e -> 'client_id' AS cid, e -> 'expect_number' AS en, e -> 'expect_group_id' AS eg,
                                e -> 'new_number' AS nn, e -> 'group' AS g) f
     WHERE NOT (
       coalesce(jsonb_typeof(f.cid) = 'string' AND (f.cid #>> '{}') ~ v_uuid_re, false)
       AND (f.en IS NULL OR jsonb_typeof(f.en) = 'null'
            OR coalesce(jsonb_typeof(f.en) = 'number' AND CASE WHEN (f.en #>> '{}') ~ '^[0-9]{1,10}$'
                          THEN (f.en #>> '{}')::bigint BETWEEN 1 AND 2147483647 ELSE false END, false))
       AND (f.eg IS NULL OR jsonb_typeof(f.eg) = 'null'
            OR coalesce(jsonb_typeof(f.eg) = 'string' AND (f.eg #>> '{}') ~ v_uuid_re, false))
       AND (f.nn IS NULL OR jsonb_typeof(f.nn) = 'null'
            OR coalesce(jsonb_typeof(f.nn) = 'number' AND CASE WHEN (f.nn #>> '{}') ~ '^[0-9]{1,10}$'
                          THEN (f.nn #>> '{}')::bigint BETWEEN 1 AND 2147483647 ELSE false END, false))
       AND (f.g IS NULL OR jsonb_typeof(f.g) = 'null'
            OR coalesce(jsonb_typeof(f.g) = 'object' AND (
                 (f.g ->> 'kind' = 'existing' AND jsonb_typeof(f.g -> 'id') = 'string' AND (f.g ->> 'id') ~ v_uuid_re
                    AND jsonb_typeof(f.g -> 'name') = 'string')
              OR (f.g ->> 'kind' = 'new' AND jsonb_typeof(f.g -> 'name') = 'string'
                    AND char_length(btrim(f.g ->> 'name')) BETWEEN 1 AND 120)), false))
       AND ((f.nn IS NOT NULL AND jsonb_typeof(f.nn) <> 'null') OR (f.g IS NOT NULL AND jsonb_typeof(f.g) <> 'null'))
     )
  ) THEN
    RAISE EXCEPTION 'client_ids_import_invalid' USING ERRCODE = '22023';
  END IF;
  -- Each company once (compared as uuid, so the same id in another letter case counts as a duplicate).
  IF (SELECT count(DISTINCT (e ->> 'client_id')::uuid) FROM jsonb_array_elements(p_rows) e) <> v_n THEN
    RAISE EXCEPTION 'client_ids_import_invalid' USING ERRCODE = '22023';
  END IF;

  -- (1) Uniqueness is judged on the final state.
  SET CONSTRAINTS public.clients_client_number_key DEFERRED;

  -- (2) Existing targets: lock (blocks a concurrent rename/delete) and check the previewed name.
  PERFORM 1 FROM public.client_groups g
   WHERE g.id IN (SELECT (e -> 'group' ->> 'id')::uuid FROM jsonb_array_elements(p_rows) e WHERE e -> 'group' ->> 'kind' = 'existing')
   ORDER BY g.id FOR SHARE;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_rows) e
     WHERE e -> 'group' ->> 'kind' = 'existing'
       AND NOT EXISTS (SELECT 1 FROM public.client_groups g
                        WHERE g.id = (e -> 'group' ->> 'id')::uuid AND g.name = e -> 'group' ->> 'name')
  ) THEN
    RAISE EXCEPTION 'client_ids_import_stale' USING ERRCODE = 'P0001';
  END IF;

  -- (3) Proposed new groups: case variants collapse to the first spelling; a name that exists now is a changed picture.
  --     Inner whitespace runs collapse to one space, as the app's normaliser does, so a direct call cannot create
  --     "Ayala  Land" next to "Ayala Land".
  FOR r IN
    SELECT DISTINCT ON (lower(nm)) nm
      FROM (SELECT regexp_replace(btrim(e -> 'group' ->> 'name'), '\s+', ' ', 'g') AS nm, ord
              FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS t(e, ord)
             WHERE e -> 'group' ->> 'kind' = 'new') s
     ORDER BY lower(nm), ord
  LOOP
    v_new_id := NULL;
    INSERT INTO public.client_groups (name) VALUES (r.nm)
      ON CONFLICT ((lower(name))) DO NOTHING
      RETURNING id INTO v_new_id;
    IF v_new_id IS NULL THEN
      RAISE EXCEPTION 'client_ids_import_stale' USING ERRCODE = 'P0001';
    END IF;
    v_created := v_created || jsonb_build_array(jsonb_build_object('id', v_new_id, 'name', r.nm));
  END LOOP;

  -- (4) Lock the companies in id order, so two imports (or an import and a form save) touching the SAME companies
  --     queue. Two imports claiming the same FREE number on DIFFERENT companies can still wait on each other through
  --     the deferred unique check (40P01 is possible; the action maps it to "try again"). Then one optimistic UPDATE:
  --     only rows still at their previewed values change.
  PERFORM 1 FROM public.clients c
   WHERE c.id IN (SELECT (e ->> 'client_id')::uuid FROM jsonb_array_elements(p_rows) e)
   ORDER BY c.id FOR UPDATE;

  WITH x AS (
    SELECT p.client_id, p.expect_number, p.expect_group_id, p.new_number,
           CASE p."group" ->> 'kind'
             WHEN 'existing' THEN (p."group" ->> 'id')::uuid
             WHEN 'new' THEN (SELECT (cg ->> 'id')::uuid FROM jsonb_array_elements(v_created) cg
                               WHERE lower(cg ->> 'name') = lower(regexp_replace(btrim(p."group" ->> 'name'), '\s+', ' ', 'g')))
           END AS group_id
      FROM jsonb_to_recordset(p_rows) AS p(client_id uuid, expect_number int, expect_group_id uuid, new_number int, "group" jsonb)
  ), upd AS (
    UPDATE public.clients c
       SET client_number   = COALESCE(x.new_number, c.client_number),
           client_group_id = COALESCE(x.group_id, c.client_group_id)
      FROM x
     WHERE c.id = x.client_id
       AND c.client_number IS NOT DISTINCT FROM x.expect_number
       AND c.client_group_id IS NOT DISTINCT FROM x.expect_group_id
    RETURNING c.id, x.expect_number AS before_number, c.client_number AS after_number,
              x.expect_group_id AS before_group_id, c.client_group_id AS after_group_id, x.group_id AS assigned_group
  )
  SELECT count(*)::int,
         (count(*) FILTER (WHERE assigned_group IS NOT NULL AND after_group_id IS DISTINCT FROM before_group_id))::int,
         coalesce(jsonb_agg(jsonb_build_object(
           'clientId', id, 'beforeNumber', before_number, 'afterNumber', after_number,
           'beforeGroupId', before_group_id, 'afterGroupId', after_group_id) ORDER BY id), '[]'::jsonb)
    INTO v_updated, v_assigned, v_companies
    FROM upd;

  -- (5) One check covers RLS-filtered rows, rows edited after the preview, and companies deleted since.
  IF v_updated <> v_n THEN
    RAISE EXCEPTION 'client_ids_import_stale' USING ERRCODE = 'P0001';
  END IF;

  -- (6) Reach the uniqueness verdict inside this call (raises 23505 on a duplicate final state).
  SET CONSTRAINTS public.clients_client_number_key IMMEDIATE;

  -- (7) The ONE recovery payload (groupsAssigned = companies whose group actually changed): audit event, done screen and counts all come from it.
  RETURN jsonb_build_object(
    'importId', v_import_id,
    'createdGroups', v_created,
    'companies', v_companies,
    'updated', v_updated,
    'groupsCreated', jsonb_array_length(v_created),
    'groupsAssigned', v_assigned);
END
$fn$;
COMMENT ON FUNCTION public.import_client_identifiers(jsonb) IS
  'Apply a previewed Client ID / Client Group import atomically. INVOKER; stale picture -> P0001 client_ids_import_stale.';
REVOKE ALL ON FUNCTION public.import_client_identifiers(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.import_client_identifiers(jsonb) TO authenticated, service_role;
