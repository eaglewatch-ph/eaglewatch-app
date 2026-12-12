// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// Arms for the SA linked-login UIR repair. Spec: docs/superpowers/specs/2026-10-08-head-sa-design.md §4.3
//
// The fixture is the PRE-migration world. The OLD bodies are NOT retyped: they are SLICED, byte for byte, out of
// the migrations that define them, between two anchor lines each, so they are verbatim by construction and a
// moved/renamed anchor fails loudly (like `payloadFrom` in the runner):
//   sa_uir_detachment_ids() + its grants ... 20260928100000_guard_uirs_sa_detachment_access.sql (lines 32-51)
//   "guard_uirs: read scoped" + "guard_uirs: update" ... same file (lines 59-129)
//   ai_grammar_actor_can_update_uir + its revoke/grant ... 20260928110000_ai_grammar_core.sql (lines 201-237)
// Nothing later redefines any of the three on this base. The users/tables around them are synthetic and carry
// only the columns those bodies touch.
//
// FIDELITY (arm f): the runner applies a per-arm `payload` override (fixture -> setup -> payload -> inject ->
// check). The `pre-fix` arms set `payload: ''`, so the migration is NOT applied and the OLD bodies answer; the
// linked-login read/helper/AI check must come back EMPTY/false there (expectError on the "linked ... " raise).
// That is what proves the fixture really models the bug the migration repairs.
import fs from 'node:fs'

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const I = {
  LINKED_USER: id(101), PRIMARY_USER: id(102), OTHER_USER: id(103), GUARD_USER: id(104),
  GL_USER: id(105), INACT_USER: id(106),             // negative cases: a guard-role linked login, an inactive linked SA
  LINKED: id(201), PRIMARY: id(202), OTHER: id(203), GL: id(204), INACT: id(205),
  S1: id(301), S3: id(303), S5: id(305), S6: id(306), S9: id(309),            // stores
  D1: id(401), D2: id(402), D3: id(403), D4: id(404), D5: id(405), D6: id(406), D9: id(409),   // detachments
  U_STORE: id(501), U_DET_ST: id(502), U_DET_DS: id(503), P_STORE: id(504), P_DET_DS: id(505),
  G_STORE: id(506), G_DET: id(507), I_STORE: id(508), I_DET: id(509),
}
const asUser = (uid) => `RESET ROLE; SET ROLE authenticated; SELECT set_config('request.jwt.claims', '{"sub":"${uid}"}', false);`
const asService = `RESET ROLE; SET ROLE service_role; SELECT set_config('request.jwt.claims', '', false);`
const asPostgres = `RESET ROLE; SELECT set_config('request.jwt.claims', '', false);`

const GUARD_UIRS = 'supabase/migrations/20260928100000_guard_uirs_sa_detachment_access.sql'
const AI_GRAMMAR = 'supabase/migrations/20260928110000_ai_grammar_core.sql'
/** Slice [fromLine .. toLine-end] out of a real migration; both anchors must exist exactly once. */
const slice = (file, from, to) => {
  const src = fs.readFileSync(file, 'utf8')
  const a = src.indexOf(from)
  if (a === -1 || src.indexOf(from, a + 1) !== -1) throw new Error(`slice: start anchor missing/ambiguous in ${file}: ${from}`)
  const b = src.indexOf(to, a)
  if (b === -1) throw new Error(`slice: end anchor not found in ${file}: ${to}`)
  return src.slice(a, b + to.length)
}
const OLD_HELPER = slice(GUARD_UIRS,
  'create or replace function public.sa_uir_detachment_ids()',
  'revoke execute on function public.sa_uir_detachment_ids() from public, anon;')
// both policies run to the end of that file
const OLD_POLICIES_ALL = (() => {
  const src = fs.readFileSync(GUARD_UIRS, 'utf8')
  const from = 'drop policy if exists "guard_uirs: read scoped" on public.guard_uirs;'
  if (src.indexOf(from) === -1) throw new Error('slice: policy anchor missing in ' + GUARD_UIRS)
  return src.slice(src.indexOf(from))
})()
const OLD_AI = slice(AI_GRAMMAR,
  'create or replace function public.ai_grammar_actor_can_update_uir(',
  '$fn$;') +
  '\n' + slice(AI_GRAMMAR,
  'revoke execute on function public.ai_grammar_actor_can_update_uir(uuid, uuid, uuid) from public, anon, authenticated;',
  'revoke execute on function public.ai_grammar_actor_can_update_uir(uuid, uuid, uuid) from public, anon, authenticated;') +
  '\n' + slice(AI_GRAMMAR,
  'grant execute on function public.ai_grammar_actor_can_update_uir(uuid, uuid, uuid) to service_role;',
  'grant execute on function public.ai_grammar_actor_can_update_uir(uuid, uuid, uuid) to service_role;')

// PRE-migration world.
const fixture = `
ALTER ROLE service_role BYPASSRLS;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
INSERT INTO auth.users (id) VALUES ('${I.LINKED_USER}'), ('${I.PRIMARY_USER}'), ('${I.OTHER_USER}'), ('${I.GUARD_USER}'), ('${I.GL_USER}'), ('${I.INACT_USER}');
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid $$;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;

CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[] NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'active');
CREATE TABLE public.employees (id uuid PRIMARY KEY, full_name text, user_id uuid, linked_user_ids uuid[] NOT NULL DEFAULT '{}');
CREATE TABLE public.detachments (id uuid PRIMARY KEY, name text NOT NULL);
CREATE TABLE public.stores (id uuid PRIMARY KEY, name text NOT NULL, detachment_id uuid REFERENCES public.detachments(id));
CREATE TABLE public.sa_store_assignments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sa_id uuid NOT NULL REFERENCES public.employees(id), store_id uuid NOT NULL REFERENCES public.stores(id));
CREATE TABLE public.detachment_supervisors (detachment_id uuid NOT NULL REFERENCES public.detachments(id),
  employee_id uuid NOT NULL REFERENCES public.employees(id), position text, UNIQUE (detachment_id, employee_id));
CREATE TABLE public.guard_uirs (id uuid PRIMARY KEY, submitted_by uuid NOT NULL, review_status text NOT NULL DEFAULT 'pending',
  store_id uuid REFERENCES public.stores(id), detachment_id uuid REFERENCES public.detachments(id), description text);

-- Plain reference tables: no RLS in this fixture (the arms judge guard_uirs RLS + the three bodies, nothing else).
GRANT SELECT ON public.profiles, public.employees, public.detachments, public.stores,
  public.sa_store_assignments, public.detachment_supervisors TO authenticated, service_role;
GRANT SELECT, UPDATE ON public.guard_uirs TO authenticated;
GRANT ALL ON public.guard_uirs TO service_role;
ALTER TABLE public.guard_uirs ENABLE ROW LEVEL SECURITY;

CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.profiles WHERE id = (SELECT auth.uid()) AND status = 'active') $$;
GRANT EXECUTE ON FUNCTION public.is_active_user() TO authenticated;

-- ===== OLD bodies, sliced verbatim from ${GUARD_UIRS} and ${AI_GRAMMAR} =====
${OLD_HELPER}

${OLD_POLICIES_ALL}

${OLD_AI}

-- ===== users: three SA-ONLY profiles (no supervisor/admin role, so only the SA arms can admit them) =====
INSERT INTO public.profiles (id, roles, status) VALUES
  ('${I.LINKED_USER}', '{sa}', 'active'), ('${I.PRIMARY_USER}', '{sa}', 'active'), ('${I.OTHER_USER}', '{sa}', 'active'), ('${I.GUARD_USER}', '{guard}', 'active'),
  -- negative cases: both are LINKED logins of an employee holding real SA assignments, but one is not an SA (guard role) and
  -- one is an SA whose profile is inactive. Neither may be admitted by the repair.
  ('${I.GL_USER}', '{guard}', 'active'), ('${I.INACT_USER}', '{sa}', 'inactive');
-- LINKED: user_id NULL, the login only in linked_user_ids. PRIMARY: user_id. OTHER: unrelated, own user_id.
INSERT INTO public.employees (id, full_name, user_id, linked_user_ids) VALUES
  ('${I.LINKED}', 'Linked SA', NULL, ARRAY['${I.LINKED_USER}']::uuid[]),
  ('${I.PRIMARY}', 'Primary SA', '${I.PRIMARY_USER}', '{}'),
  ('${I.OTHER}', 'Other SA', '${I.OTHER_USER}', '{}'),
  ('${I.GL}', 'Guard-role linked', NULL, ARRAY['${I.GL_USER}']::uuid[]),
  ('${I.INACT}', 'Inactive linked SA', NULL, ARRAY['${I.INACT_USER}']::uuid[]);
INSERT INTO public.detachments (id, name) VALUES ('${I.D1}', 'D1'), ('${I.D2}', 'D2'), ('${I.D3}', 'D3'), ('${I.D4}', 'D4'), ('${I.D5}', 'D5'), ('${I.D6}', 'D6'), ('${I.D9}', 'D9');
INSERT INTO public.stores (id, name, detachment_id) VALUES ('${I.S1}', 'S1', '${I.D1}'), ('${I.S3}', 'S3', '${I.D3}'), ('${I.S5}', 'S5', '${I.D5}'), ('${I.S6}', 'S6', '${I.D6}'), ('${I.S9}', 'S9', '${I.D9}');
-- LINKED: store S1 (-> D1 via the store) + Security Assistant at D2 (detachment_supervisors only).
-- PRIMARY: store S3 (-> D3) + Security Assistant at D4. OTHER: store S9 (-> D9) only.
INSERT INTO public.sa_store_assignments (sa_id, store_id) VALUES ('${I.LINKED}', '${I.S1}'), ('${I.PRIMARY}', '${I.S3}'), ('${I.OTHER}', '${I.S9}'),
  ('${I.GL}', '${I.S5}'), ('${I.INACT}', '${I.S6}');
INSERT INTO public.detachment_supervisors (detachment_id, employee_id, position) VALUES
  ('${I.D2}', '${I.LINKED}', 'Security Assistant'), ('${I.D4}', '${I.PRIMARY}', 'Security Assistant');
-- UIRs filed by a guard. Store-anchored rows carry NO detachment_id (so ONLY the store arm can admit them);
-- detachment-anchored rows carry NO store_id (so ONLY the helper-driven arm can).
INSERT INTO public.guard_uirs (id, submitted_by, store_id, detachment_id) VALUES
  ('${I.U_STORE}',  '${I.GUARD_USER}', '${I.S1}', NULL),
  ('${I.U_DET_ST}', '${I.GUARD_USER}', NULL, '${I.D1}'),
  ('${I.U_DET_DS}', '${I.GUARD_USER}', NULL, '${I.D2}'),
  ('${I.P_STORE}',  '${I.GUARD_USER}', '${I.S3}', NULL),
  ('${I.P_DET_DS}', '${I.GUARD_USER}', NULL, '${I.D4}'),
  ('${I.G_STORE}', '${I.GUARD_USER}', '${I.S5}', NULL), ('${I.G_DET}', '${I.GUARD_USER}', NULL, '${I.D5}'),
  ('${I.I_STORE}', '${I.GUARD_USER}', '${I.S6}', NULL), ('${I.I_DET}', '${I.GUARD_USER}', NULL, '${I.D6}');
`

// payload = the migration under test.
const payload = fs.readFileSync('supabase/migrations/20261008150100_sa_uir_alias_repair.sql', 'utf8')

// Visible-row count of one UIR (RLS applies) must equal n.
const sees = (uirId, n, label) => `DO $t$ DECLARE c int; BEGIN
  SELECT count(*) INTO c FROM public.guard_uirs WHERE id = '${uirId}';
  IF c <> ${n} THEN RAISE EXCEPTION '${label}: % rows visible, expected ${n}', c; END IF; END $t$;`
// UPDATE of one UIR must touch exactly n rows (RLS denies silently with 0).
const updates = (uirId, n, label) => `DO $t$ DECLARE c int; BEGIN
  UPDATE public.guard_uirs SET description = 'edited' WHERE id = '${uirId}'; GET DIAGNOSTICS c = ROW_COUNT;
  IF c <> ${n} THEN RAISE EXCEPTION '${label}: % rows updated, expected ${n}', c; END IF; END $t$;`
// ai_grammar_actor_can_update_uir(actor, store, detachment) must equal want. Run as service_role (the only grantee).
const ai = (actor, store, det, want, label) => asService + `DO $t$ DECLARE r boolean; BEGIN
  r := public.ai_grammar_actor_can_update_uir('${actor}', ${store ? `'${store}'` : 'NULL'}::uuid, ${det ? `'${det}'` : 'NULL'}::uuid);
  IF r IS DISTINCT FROM ${want} THEN RAISE EXCEPTION '${label}: got %, expected ${want}', r; END IF; END $t$;`
const helperHas = (dets, label) => `DO $t$ DECLARE h uuid[]; BEGIN
  h := public.sa_uir_detachment_ids();
  IF NOT (h @> ARRAY[${dets.map((d) => `'${d}'`).join(',')}]::uuid[]) THEN RAISE EXCEPTION '${label}: helper returned %', h; END IF; END $t$;`

const L = asUser(I.LINKED_USER)
export default {
  fixture,
  payload,
  arms: [
    // ── (a) linked SA-only reads rows anchored on its store and on its detachment ──
    { name: '(a) linked SA-only reads a UIR anchored on its STORE', check: L + sees(I.U_STORE, 1, 'linked store read'), expect: 'pass' },
    { name: '(a) linked SA-only reads a UIR anchored on a detachment reached via its STORE assignment', check: L + sees(I.U_DET_ST, 1, 'linked det(store) read'), expect: 'pass' },
    { name: '(a) linked SA-only reads a UIR anchored on a detachment reached via detachment_supervisors', check: L + sees(I.U_DET_DS, 1, 'linked det(ds) read'), expect: 'pass' },
    { name: '(a) the helper returns the linked SA its detachments (D1 via store, D2 via supervisors) and not D3/D4', check: L + helperHas([I.D1, I.D2], 'linked helper')
        + `DO $t$ BEGIN IF public.sa_uir_detachment_ids() && ARRAY['${I.D3}','${I.D4}','${I.D9}']::uuid[] THEN RAISE EXCEPTION 'helper leaks foreign detachments'; END IF; END $t$;`, expect: 'pass' },
    // ── (b) linked SA-only can UPDATE both ──
    { name: '(b) linked SA-only can UPDATE the store-anchored UIR (1 row)', check: L + updates(I.U_STORE, 1, 'linked store update'), expect: 'pass' },
    { name: '(b) linked SA-only can UPDATE the store-derived detachment UIR (1 row)', check: L + updates(I.U_DET_ST, 1, 'linked det(store) update'), expect: 'pass' },
    { name: '(b) linked SA-only can UPDATE the supervisors-derived detachment UIR (1 row)', check: L + updates(I.U_DET_DS, 1, 'linked det(ds) update'), expect: 'pass' },
    // ── (c) the AI-grammar actor check ──
    { name: '(c) ai_grammar_actor_can_update_uir(linked login) true for its STORE', check: ai(I.LINKED_USER, I.S1, null, 'true', 'ai linked store'), expect: 'pass' },
    { name: '(c) ai_grammar_actor_can_update_uir(linked login) true for a detachment reached via its store', check: ai(I.LINKED_USER, null, I.D1, 'true', 'ai linked det(store)'), expect: 'pass' },
    { name: '(c) ai_grammar_actor_can_update_uir(linked login) true for a detachment reached via detachment_supervisors', check: ai(I.LINKED_USER, null, I.D2, 'true', 'ai linked det(ds)'), expect: 'pass' },
    { name: '(c) ai_grammar_actor_can_update_uir(linked login) false for a store/detachment it does NOT hold', check: ai(I.LINKED_USER, I.S3, null, 'false', 'ai linked foreign store')
        + ai(I.LINKED_USER, null, I.D4, 'false', 'ai linked foreign det'), expect: 'pass' },
    // ── (d) primary-login control unchanged ──
    { name: '(d) primary-login SA-only still reads + updates its store and detachment UIRs', check: asUser(I.PRIMARY_USER)
        + sees(I.P_STORE, 1, 'primary store read') + sees(I.P_DET_DS, 1, 'primary det read')
        + updates(I.P_STORE, 1, 'primary store update') + updates(I.P_DET_DS, 1, 'primary det update'), expect: 'pass' },
    { name: '(d) primary-login SA-only: AI check true for store and detachment', check: ai(I.PRIMARY_USER, I.S3, null, 'true', 'ai primary store')
        + ai(I.PRIMARY_USER, null, I.D4, 'true', 'ai primary det'), expect: 'pass' },
    { name: '(d) the linked login does not reach the PRIMARY login\'s rows (and vice versa)', check: L + sees(I.P_STORE, 0, 'linked sees primary store row') + sees(I.P_DET_DS, 0, 'linked sees primary det row')
        + asUser(I.PRIMARY_USER) + sees(I.U_STORE, 0, 'primary sees linked store row') + sees(I.U_DET_DS, 0, 'primary sees linked det row'), expect: 'pass' },
    // ── (e) unrelated SA-only: nothing ──
    { name: '(e) unrelated SA-only reads 0 rows and updates 0 rows of every UIR', check: asUser(I.OTHER_USER)
        + [I.U_STORE, I.U_DET_ST, I.U_DET_DS, I.P_STORE, I.P_DET_DS].map((u) => sees(u, 0, 'unrelated read ' + u) + updates(u, 0, 'unrelated update ' + u)).join('\n')
        + `DO $t$ BEGIN IF cardinality(public.sa_uir_detachment_ids()) <> 1 THEN RAISE EXCEPTION 'unrelated helper: %', public.sa_uir_detachment_ids(); END IF; END $t$;`, expect: 'pass' },
    { name: '(e) unrelated SA-only: AI check false for every store/detachment', check: [[I.S1, null], [I.S3, null], [null, I.D1], [null, I.D2], [null, I.D4]]
        .map(([s, d]) => ai(I.OTHER_USER, s, d, 'false', 'ai unrelated')).join('\n'), expect: 'pass' },
    // ── (g) NEGATIVE: a linked login the repair must NOT admit ──
    // A linked login of an employee with real SA assignments but a GUARD-role profile: the policy arms still demand the
    // 'sa' role, so linked_user_ids alone grants nothing.
    { name: '(g) guard-role linked login reads 0 rows and updates 0 rows of its employee\'s store + detachment UIRs', check: asUser(I.GL_USER)
        + [I.G_STORE, I.G_DET].map((u) => sees(u, 0, 'guard-role linked read ' + u) + updates(u, 0, 'guard-role linked update ' + u)).join('\n'), expect: 'pass' },
    { name: '(g) ai_grammar_actor_can_update_uir is false for the guard-role linked login (store and detachment)', check: ai(I.GL_USER, I.S5, null, 'false', 'ai guard-role store')
        + ai(I.GL_USER, null, I.D5, 'false', 'ai guard-role det'), expect: 'pass' },
    // An INACTIVE linked SA: is_active_user() gates every policy arm; the AI check demands status = 'active'.
    { name: '(g) inactive linked SA reads 0 rows and updates 0 rows of its store + detachment UIRs', check: asUser(I.INACT_USER)
        + [I.I_STORE, I.I_DET].map((u) => sees(u, 0, 'inactive linked read ' + u) + updates(u, 0, 'inactive linked update ' + u)).join('\n'), expect: 'pass' },
    { name: '(g) ai_grammar_actor_can_update_uir is false for the inactive linked SA (store and detachment)', check: ai(I.INACT_USER, I.S6, null, 'false', 'ai inactive store')
        + ai(I.INACT_USER, null, I.D6, 'false', 'ai inactive det'), expect: 'pass' },
    // Fixture control: the SAME inactive login IS admitted once its profile is active, so the zeros above are the
    // status gate and not an unreachable row.
    { name: '(g) control: the inactive linked SA is admitted once its profile is active (the zeros are the status gate)', check: asPostgres
        + `UPDATE public.profiles SET status = 'active' WHERE id = '${I.INACT_USER}';` + asUser(I.INACT_USER)
        + sees(I.I_STORE, 1, 'activated store read') + sees(I.I_DET, 1, 'activated det read')
        + ai(I.INACT_USER, I.S6, null, 'true', 'ai activated store'), expect: 'pass' },
    { name: '(g) control: the guard-role linked login is admitted once it also holds the sa role (the zeros are the role gate)', check: asPostgres
        + `UPDATE public.profiles SET roles = '{sa}' WHERE id = '${I.GL_USER}';` + asUser(I.GL_USER)
        + sees(I.G_STORE, 1, 'sa-role store read') + sees(I.G_DET, 1, 'sa-role det read')
        + ai(I.GL_USER, I.S5, null, 'true', 'ai sa-role store'), expect: 'pass' },
    // anon has no EXECUTE on the AI check (the existing arm covers authenticated).
    { name: 'ai_grammar_actor_can_update_uir is closed to anon', check: `RESET ROLE; SET ROLE anon; SELECT set_config('request.jwt.claims', '', false); SELECT public.ai_grammar_actor_can_update_uir('${I.LINKED_USER}', '${I.S1}', NULL);`,
      expectError: 'permission denied for function ai_grammar_actor_can_update_uir' },
    // ── guards that must survive the CREATE OR REPLACE ──
    { name: 'ai_grammar_actor_can_update_uir stays service_role only (authenticated refused)', check: asUser(I.LINKED_USER)
        + `SELECT public.ai_grammar_actor_can_update_uir('${I.LINKED_USER}', '${I.S1}', NULL);`, expectError: 'permission denied for function ai_grammar_actor_can_update_uir' },
    { name: 'sa_uir_detachment_ids stays closed to anon', check: `RESET ROLE; SET ROLE anon; SELECT set_config('request.jwt.claims', '', false); SELECT public.sa_uir_detachment_ids();`,
      expectError: 'permission denied for function sa_uir_detachment_ids' },
    { name: 'proconfig carried forward: both functions still pin search_path=public (+ helper is SECURITY DEFINER, AI check is not)', check: asPostgres + `DO $t$ DECLARE h record; a record; BEGIN
        SELECT prosecdef, proconfig INTO h FROM pg_proc WHERE proname = 'sa_uir_detachment_ids' AND pronamespace = 'public'::regnamespace;
        SELECT prosecdef, proconfig INTO a FROM pg_proc WHERE proname = 'ai_grammar_actor_can_update_uir' AND pronamespace = 'public'::regnamespace;
        IF NOT h.prosecdef OR h.proconfig IS DISTINCT FROM ARRAY['search_path=public'] THEN RAISE EXCEPTION 'helper lost definer/search_path: % %', h.prosecdef, h.proconfig; END IF;
        IF a.prosecdef OR a.proconfig IS DISTINCT FROM ARRAY['search_path=public'] THEN RAISE EXCEPTION 'ai fn changed: % %', a.prosecdef, a.proconfig; END IF;
      END $t$;`, expect: 'pass' },
    { name: 'a non-SA submitter (guard) still reads/updates nothing it did not submit-and-revise (policy shape unchanged)', check: asUser(I.GUARD_USER)
        + sees(I.U_STORE, 1, 'guard sees own submitted row') + updates(I.U_STORE, 0, 'guard update outside for_revision'), expect: 'pass' },
    // ── (f) PRE-FIX fidelity: payload '' => the migration is NOT applied, the OLD bodies answer ──
    { name: '(f) pre-fix: linked SA-only store read is EMPTY under the OLD bodies (fixture is faithful to the bug)', payload: '',
      check: L + sees(I.U_STORE, 1, 'linked store read'), expectError: 'linked store read: 0 rows visible, expected 1' },
    { name: '(f) pre-fix: linked SA-only detachment read is EMPTY under the OLD helper', payload: '',
      check: L + sees(I.U_DET_DS, 1, 'linked det(ds) read'), expectError: 'linked det(ds) read: 0 rows visible, expected 1' },
    { name: '(f) pre-fix: linked SA-only UPDATE touches 0 rows under the OLD policies', payload: '',
      check: L + updates(I.U_STORE, 1, 'linked store update'), expectError: 'linked store update: 0 rows updated, expected 1' },
    { name: '(f) pre-fix: AI check is FALSE for the linked login under the OLD body', payload: '',
      check: ai(I.LINKED_USER, I.S1, null, 'true', 'ai linked store'), expectError: 'ai linked store: got f, expected true' },
    { name: '(f) pre-fix control: the primary login already worked under the OLD bodies (only linked is broken)', payload: '',
      check: asUser(I.PRIMARY_USER) + sees(I.P_STORE, 1, 'primary store read') + updates(I.P_DET_DS, 1, 'primary det update'), expect: 'pass' },
  ],
}
