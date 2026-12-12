// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// Shared world for the store-group SQL proofs:
//   scripts/sql-arms/20261005120000-store-group-names.mjs
//   scripts/sql-arms/20261006170100-store-group-names-activate.mjs
//   scripts/test-store-group-races.mjs
// It builds the PRE-migration state: the slices of the real schema the
// migrations touch. is_active_user / sa_supervised_client_ids /
// sync_detachment_supervisors are copied from their migrations
// (20260604140001, 20260604145000, 20260618040000) — keep them verbatim.

export const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`

export const ids = {
  // clients
  PS: id(1), MC: id(2), OT: id(3),
  // auth users = profiles
  ADMIN: id(101), SA1_USER: id(102), SA2_LINKED: id(103), GUARD_LINKED: id(104),
  SA_OTHER: id(105), INACTIVE: id(106), SUPERVISOR: id(107),
  // employees (SA1 'Ana Reyes', SA2 'Ben Cruz', SA3 'Cara Diaz'; SV1 'Dan Uy' is a supervisor-type
  // employee whose id sorts BELOW SA1, for the D6 'sa'-type preference)
  SV1: id(200), SA1: id(201), SA2: id(202), SA3: id(203),
  // Planet Sports branches
  P1: id(301), P2: id(302), P3: id(303), P4: id(304), P5: id(305), P6: id(306),
  P7: id(307), P8: id(308), P9: id(309), P10: id(310), P11: id(311), P12: id(312), P13: id(313),
  // McDonalds + the third (never enabled) client
  M1: id(401), O1: id(501), O2: id(502),
}
const I = ids

// Pre-migration state, gaps and all (spec §2):
//   SA1: P1,P2,P3 → 3 · P4 → 5 · P7 → 8 (minority on a number SA2 holds twice) · P9 terminated → 4 · P10,P13 ungrouped
//   SA2: P5,P6 → 8
//   raw 'Dee Lim' (no junction row): P8 → 12, P12 ('  dee LIM ') → 12
//   no SA at all: P11 → 14
//   names: 3 'Iloilo', 8 'Cebu', 20 'Ghost' (orphan)
//   McDonalds: M1 (SA1) → 2 · Other Co: O1 (SA3) → 7, O2 (SA3) → 9
export const fixture = `
ALTER ROLE service_role BYPASSRLS;
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid $$;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;

CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[] NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'active');
CREATE TABLE public.clients (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.detachments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL,
  status text NOT NULL DEFAULT 'operational', area text NOT NULL DEFAULT 'NCR', city text,
  client_id uuid REFERENCES public.clients(id) ON DELETE SET NULL,
  store_group integer, sa_name_raw text);
CREATE TABLE public.employees (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), full_name text,
  user_id uuid, linked_user_ids uuid[] NOT NULL DEFAULT '{}', employee_type text);
CREATE TABLE public.detachment_supervisors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id uuid NOT NULL REFERENCES public.detachments(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  position text, shift text, promotion_order_label text,
  created_at timestamptz NOT NULL DEFAULT now(), UNIQUE (detachment_id, employee_id));
CREATE TABLE public.branch_guard_slots (detachment_id uuid, slot_number int, guard_name text, employee_id uuid);
CREATE TABLE public.audit_log (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz NOT NULL DEFAULT now(),
  action text NOT NULL, resource_type text, resource_id text, metadata jsonb NOT NULL DEFAULT '{}');

CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.profiles WHERE id = (SELECT auth.uid()) AND status = 'active') $$;
CREATE FUNCTION public.is_admin() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.profiles WHERE id = (SELECT auth.uid()) AND roles @> ARRAY['admin']::text[]) $$;
CREATE FUNCTION public.sa_supervised_client_ids() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT DISTINCT asg_d.client_id
  FROM detachment_supervisors ds
  JOIN employees e       ON e.id = ds.employee_id
  JOIN detachments asg_d ON asg_d.id = ds.detachment_id
  WHERE ds.position = 'Security Assistant'
    AND ((SELECT auth.uid()) = e.user_id OR (SELECT auth.uid()) = ANY(e.linked_user_ids))
    AND asg_d.client_id IS NOT NULL $$;
REVOKE EXECUTE ON FUNCTION public.is_active_user(), public.is_admin(), public.sa_supervised_client_ids() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_active_user(), public.is_admin(), public.sa_supervised_client_ids() TO authenticated;

CREATE FUNCTION public.sync_detachment_supervisors(p_detachment_id uuid, p_rows jsonb) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
BEGIN
  DELETE FROM public.detachment_supervisors WHERE detachment_id = p_detachment_id;
  INSERT INTO public.detachment_supervisors (detachment_id, employee_id, position, shift, promotion_order_label)
  SELECT DISTINCT ON (x.employee_id) p_detachment_id, x.employee_id, x.position, x.shift, x.promotion_order_label
  FROM (
    SELECT (elem->>'employee_id')::uuid AS employee_id, nullif(elem->>'position', '') AS position,
           nullif(elem->>'shift', '') AS shift, nullif(elem->>'promotion_order_label', '') AS promotion_order_label, ord
    FROM jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
  ) x
  WHERE x.employee_id IS NOT NULL
  ORDER BY x.employee_id, x.ord;
END $$;
GRANT EXECUTE ON FUNCTION public.sync_detachment_supervisors(uuid, jsonb) TO authenticated, service_role;

ALTER TABLE public.detachments ENABLE ROW LEVEL SECURITY;
CREATE POLICY "detachments: authenticated read" ON public.detachments FOR SELECT TO authenticated
  USING ((SELECT public.is_active_user()) AND true);
CREATE POLICY "detachments: admin_update" ON public.detachments FOR UPDATE TO authenticated
  USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin()))
  WITH CHECK ((SELECT public.is_active_user()) AND (SELECT public.is_admin()));
CREATE POLICY "detachments: sa_update" ON public.detachments FOR UPDATE TO authenticated
  USING ((SELECT public.is_active_user()) AND detachments.client_id IN (SELECT public.sa_supervised_client_ids()))
  WITH CHECK ((SELECT public.is_active_user()) AND detachments.client_id IN (SELECT public.sa_supervised_client_ids()));
GRANT SELECT, UPDATE ON public.detachments TO authenticated;
GRANT SELECT ON public.clients, public.profiles, public.employees, public.detachment_supervisors, public.branch_guard_slots TO authenticated;
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;

INSERT INTO public.clients (id, name) VALUES ('${I.PS}', 'Planet Sports'), ('${I.MC}', 'McDonalds'), ('${I.OT}', 'Other Co');
INSERT INTO public.profiles (id, roles, status) VALUES
  ('${I.ADMIN}', '{admin}', 'active'), ('${I.SA1_USER}', '{sa}', 'active'), ('${I.SA2_LINKED}', '{sa}', 'active'),
  ('${I.GUARD_LINKED}', '{guard}', 'active'), ('${I.SA_OTHER}', '{sa}', 'active'),
  ('${I.INACTIVE}', '{admin}', 'inactive'), ('${I.SUPERVISOR}', '{supervisor}', 'active');
INSERT INTO public.employees (id, full_name, user_id, linked_user_ids, employee_type) VALUES
  ('${I.SA1}', 'Ana Reyes', '${I.SA1_USER}', ARRAY['${I.GUARD_LINKED}']::uuid[], 'sa'),
  ('${I.SA2}', 'Ben Cruz',  NULL,            ARRAY['${I.SA2_LINKED}']::uuid[],   'sa'),
  ('${I.SA3}', 'Cara Diaz', '${I.SA_OTHER}', '{}',                                'sa'),
  ('${I.SV1}', 'Dan Uy',    NULL,            '{}',                                'supervisor');
INSERT INTO public.detachments (id, name, status, client_id, store_group, sa_name_raw) VALUES
  ('${I.P1}',  'PS Alpha',   'operational', '${I.PS}', 3,    NULL),
  ('${I.P2}',  'PS Bravo',   'operational', '${I.PS}', 3,    NULL),
  ('${I.P3}',  'PS Charlie', 'single_post', '${I.PS}', 3,    NULL),
  ('${I.P4}',  'PS Delta',   'operational', '${I.PS}', 5,    NULL),
  ('${I.P5}',  'PS Echo',    'operational', '${I.PS}', 8,    NULL),
  ('${I.P6}',  'PS Foxtrot', 'operational', '${I.PS}', 8,    NULL),
  ('${I.P7}',  'PS Golf',    'operational', '${I.PS}', 8,    NULL),
  ('${I.P8}',  'PS Hotel',   'operational', '${I.PS}', 12,   'Dee Lim'),
  ('${I.P9}',  'PS India',   'terminated',  '${I.PS}', 4,    NULL),
  ('${I.P10}', 'PS Juliet',  'operational', '${I.PS}', NULL, NULL),
  ('${I.P11}', 'PS Kilo',    'operational', '${I.PS}', 14,   NULL),
  ('${I.P12}', 'PS Lima',    'operational', '${I.PS}', 12,   '  dee LIM '),
  ('${I.P13}', 'PS Mike',    'operational', '${I.PS}', NULL, NULL),
  ('${I.M1}',  'MC One',     'operational', '${I.MC}', 2,    NULL),
  ('${I.O1}',  'OT One',     'operational', '${I.OT}', 7,    NULL),
  ('${I.O2}',  'OT Two',     'operational', '${I.OT}', 9,    NULL);
INSERT INTO public.detachment_supervisors (detachment_id, employee_id, position) VALUES
  ('${I.P1}', '${I.SA1}', 'Security Assistant'), ('${I.P2}', '${I.SA1}', 'Security Assistant'),
  ('${I.P3}', '${I.SA1}', 'Security Assistant'), ('${I.P4}', '${I.SA1}', 'Security Assistant'),
  ('${I.P5}', '${I.SA2}', 'Security Assistant'), ('${I.P6}', '${I.SA2}', 'Security Assistant'),
  ('${I.P7}', '${I.SA1}', 'Security Assistant'), ('${I.P9}', '${I.SA1}', 'Security Assistant'),
  ('${I.P10}', '${I.SA1}', 'Security Assistant'), ('${I.P13}', '${I.SA1}', 'Security Assistant'),
  ('${I.M1}', '${I.SA1}', 'Security Assistant'),
  ('${I.O1}', '${I.SA3}', 'Security Assistant'), ('${I.O2}', '${I.SA3}', 'Security Assistant');
`

// Names are seeded AFTER the payload (the table is created by the migration).
export const seedNames = `
INSERT INTO public.store_group_names (client_id, store_group, name) VALUES
  ('${I.PS}', 3, 'Iloilo'), ('${I.PS}', 8, 'Cebu'), ('${I.PS}', 20, 'Ghost');
`

// Act as a signed-in user / anon / back to the migration superuser.
export const asUser = (uid) =>
  `RESET ROLE; SET ROLE authenticated; SELECT set_config('request.jwt.claims', '{"sub":"${uid}","role":"authenticated"}', false);`
export const asAnon = `RESET ROLE; SET ROLE anon; SELECT set_config('request.jwt.claims', '{"role":"anon"}', false);`
export const asPostgres = `RESET ROLE; SELECT set_config('request.jwt.claims', '', false);`

export const enable = (...clients) =>
  `${asPostgres} UPDATE public.clients SET gapless_store_groups = true WHERE id IN (${clients.map((c) => `'${c}'`).join(',')});`

// The normalised starting state N0 most arms begin from: names seeded, PS + MC enabled and renumbered.
export const N0 = `${seedNames}${enable(I.PS, I.MC)}
SELECT public.renumber_store_groups('${I.PS}', 'seed');
SELECT public.renumber_store_groups('${I.MC}', 'seed');`

// expectGroups({P1: 1, P9: null, ...}) — every listed branch's store_group, all mismatches in one error.
export const expectGroups = (want) => `${asPostgres}
DO $t$ DECLARE problems text[] := '{}'; v int; BEGIN
${Object.entries(want).map(([k, g]) => `  SELECT store_group INTO v FROM public.detachments WHERE id = '${I[k]}';
  IF v IS DISTINCT FROM ${g === null ? 'NULL' : g} THEN problems := problems || format('${k} expected %s got %s', ${g === null ? `'null'` : `'${g}'`}, coalesce(v::text, 'null')); END IF;`).join('\n')}
  IF cardinality(problems) > 0 THEN RAISE EXCEPTION 'groups wrong: %', array_to_string(problems, '; '); END IF;
END $t$;`

// expectNames('PS', {1: 'Iloilo', 3: 'Cebu'}) — the client's names table EXACTLY.
export const expectNames = (client, want) => `${asPostgres}
DO $t$ DECLARE got text; BEGIN
  SELECT coalesce(string_agg(store_group || '=' || name, ',' ORDER BY store_group), '') INTO got
    FROM public.store_group_names WHERE client_id = '${I[client]}';
  IF got <> '${Object.entries(want).map(([g, n]) => `${g}=${n}`).join(',')}' THEN
    RAISE EXCEPTION 'names wrong: got %', got; END IF;
END $t$;`

// expectRelievers('PS', {3: 'P7'}) — the client's reliever pointers EXACTLY (group → branch key in ids).
export const expectRelievers = (client, want) => `${asPostgres}
DO $t$ DECLARE got text; BEGIN
  SELECT coalesce(string_agg(store_group || '=' || detachment_id, ',' ORDER BY store_group), '') INTO got
    FROM public.store_group_relievers WHERE client_id = '${I[client]}';
  IF got <> '${Object.entries(want).map(([g, k]) => `${g}=${I[k]}`).join(',')}' THEN
    RAISE EXCEPTION 'relievers wrong: got %', got; END IF;
END $t$;`

// expectLog("kind = 'branch' AND trigger_source = 'commit'", 3)
export const expectLog = (where, n) => `${asPostgres}
DO $t$ DECLARE c int; BEGIN
  SELECT count(*) INTO c FROM public.store_group_renumber_log WHERE ${where};
  IF c <> ${n} THEN RAISE EXCEPTION 'log rows (${where.replace(/'/g, "''")}) expected ${n} got %', c; END IF;
END $t$;`

// expectRuns('commit', 1) — how many renumber runs with that source CHANGED something (no-op runs log nothing).
export const expectRuns = (source, n) => `${asPostgres}
DO $t$ DECLARE c int; BEGIN
  SELECT count(DISTINCT run_id) INTO c FROM public.store_group_renumber_log WHERE trigger_source = '${source}';
  IF c <> ${n} THEN RAISE EXCEPTION 'runs (${source}) expected ${n} got %', c; END IF;
END $t$;`

// No advisory lock held by this session right now (call inside an open transaction).
export const expectNoAdvisoryLock = `DO $t$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()) THEN
    RAISE EXCEPTION 'advisory lock taken'; END IF; END $t$;`
export const expectAdvisoryLock = `DO $t$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()) THEN
    RAISE EXCEPTION 'advisory lock NOT taken'; END IF; END $t$;`

// Invariant §5.1 for one client: active grouped numbers are exactly 1..N and each has one SA key.
export const expectGapless = (client) => `${asPostgres}
DO $t$ DECLARE n int; mx int; shared int; BEGIN
  SELECT count(DISTINCT store_group), coalesce(max(store_group), 0) INTO n, mx FROM public.detachments
   WHERE client_id = '${I[client]}' AND status IN ('operational','single_post') AND store_group IS NOT NULL;
  IF n <> mx THEN RAISE EXCEPTION 'not gapless: % numbers, max %', n, mx; END IF;
  SELECT count(*) INTO shared FROM (SELECT store_group FROM public.detachments
   WHERE client_id = '${I[client]}' AND status IN ('operational','single_post') AND store_group IS NOT NULL
   GROUP BY store_group HAVING count(DISTINCT public.store_group_sa_key(id)) > 1) s;
  IF shared > 0 THEN RAISE EXCEPTION 'numbers shared by two SA keys: %', shared; END IF;
END $t$;`
