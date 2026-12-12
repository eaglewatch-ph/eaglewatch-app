// scripts/sql-arms/20261010100000-sa-soundoff-corrections-schema.mjs
// SA payroll PR 4a, migration A — sa_soundoff_corrections + the provenance guard on
// sa_soundoffs. Proves: (1) FIXTURE FAITHFUL — before the migration an ADMIN session
// can PATCH sa_soundoffs.submitted_at (the hole); (2) after it NO signed-in session
// (admin, SA, linked login) can change submitted_at / sa_id / submitted_by /
// created_by_correction_id, nor INSERT created_by_correction_id, while every column
// the app edits today (type/status/shift/cities/deleted_*/updated_at/last_edited_by),
// an offline-replay INSERT with its own submitted_at and a no-op write still work;
// service_role and no-JWT callers bypass; (3) the corrections table is born closed
// (SELECT only for authenticated, nothing for anon, ALL for service_role) with a
// working own-or-admin read policy (incl. linked logins; inactive users read none);
// (4) the table's CHECKs, partial unique index and FK behaviour; (5) the migration's
// own postcondition catches each way the privileges/trigger/policy can be wrong.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import { id, asService, asAuth, asPostgres, assert, slice } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20261010100000_sa_soundoff_corrections_schema.sql'
const schemaSql = slice(MIG, '-- BEGIN SCHEMA', '-- END SCHEMA')
// Supabase applies a migration in one transaction, so SET LOCAL is meaningful there.
const payload = `BEGIN;\n${schemaSql}\nCOMMIT;`
const postBlock = slice(MIG, 'DO $post$', 'END $post$;')

// auth users / profiles
const SA = 1, SA_LINKED = 2, OTHER_SA = 3, ADMIN = 5, INACTIVE_LINKED = 8, INACTIVE_ADMIN = 9, STRANGER = 10
// employees (SA records)
const EMP = 101, OTHER_EMP = 102
// sound-offs
const S_START = 301, S_END = 302, S_OTHER = 303, S_ADDED = 304
// corrections
const C1 = 701, C2 = 702, C3 = 703

const fixture = `
ALTER ROLE service_role BYPASSRLS;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid $$;
GRANT USAGE ON SCHEMA auth TO authenticated, service_role, anon;
-- Mimic Supabase: functions created in public are born executable by every API
-- role (and PUBLIC). Without this the REVOKE in the migration would be redundant
-- here and deleting it would pass every arm.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;

CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[] NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'active');
-- Faithful copies of the live helper bodies (20260604144000 / 20260604140001).
CREATE FUNCTION public.is_admin() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  select exists (select 1 from public.profiles where id = (select auth.uid()) and roles @> array['admin']::text[]);
$$;
REVOKE EXECUTE ON FUNCTION public.is_admin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated;
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  select exists (select 1 from public.profiles where id = (select auth.uid()) and status = 'active');
$$;
REVOKE EXECUTE ON FUNCTION public.is_active_user() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_active_user() TO authenticated;

INSERT INTO auth.users VALUES ('${id(SA)}'), ('${id(SA_LINKED)}'), ('${id(OTHER_SA)}'), ('${id(ADMIN)}'),
  ('${id(INACTIVE_LINKED)}'), ('${id(INACTIVE_ADMIN)}'), ('${id(STRANGER)}');
INSERT INTO public.profiles (id, roles, status) VALUES
  ('${id(SA)}', ARRAY['guard','supervisor','sa'], 'active'),
  ('${id(SA_LINKED)}', ARRAY['guard','supervisor','sa'], 'active'),
  ('${id(OTHER_SA)}', ARRAY['guard','supervisor','sa'], 'active'),
  ('${id(ADMIN)}', ARRAY['admin'], 'active'),
  ('${id(INACTIVE_LINKED)}', ARRAY['guard','supervisor','sa'], 'inactive'),
  ('${id(INACTIVE_ADMIN)}', ARRAY['admin'], 'inactive'),
  ('${id(STRANGER)}', ARRAY['guard'], 'active');

-- employees: RLS is not modelled (the corrections policy reads it as the caller,
-- exactly like the live sa_payroll_dmcs policies do); SELECT is granted as on prod.
CREATE TABLE public.employees (id uuid PRIMARY KEY, user_id uuid, linked_user_ids uuid[]);
GRANT SELECT ON public.employees TO authenticated;
GRANT ALL ON public.employees TO service_role;
INSERT INTO public.employees VALUES
  ('${id(EMP)}', '${id(SA)}', ARRAY['${id(SA_LINKED)}'::uuid, '${id(INACTIVE_LINKED)}'::uuid]),
  ('${id(OTHER_EMP)}', '${id(OTHER_SA)}', ARRAY[]::uuid[]);

-- sa_soundoffs: the real columns the corrections work touches + the real one-day-off index.
CREATE TABLE public.sa_soundoffs (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  sa_id         uuid        NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  submitted_by  uuid        NOT NULL REFERENCES auth.users(id),
  status        text        NOT NULL CHECK (status IN ('on_duty', 'day_off')),
  shift         text        CHECK (shift IN ('DS', 'NS')),
  type          text        NOT NULL CHECK (type = ANY (ARRAY['start'::text, 'end'::text, 'day_off'::text])),
  submitted_at  timestamptz NOT NULL DEFAULT now(),
  cities        text[]      DEFAULT '{}'::text[],
  deleted_at    timestamptz,
  deleted_by    uuid,
  updated_at    timestamptz,
  last_edited_by uuid REFERENCES auth.users(id)
);
CREATE UNIQUE INDEX sa_soundoffs_one_day_off_per_pht_day
  ON public.sa_soundoffs (sa_id, (timezone('Asia/Manila', submitted_at)::date))
  WHERE type = 'day_off' AND deleted_at IS NULL;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.sa_soundoffs TO authenticated;
GRANT ALL ON public.sa_soundoffs TO service_role;
ALTER TABLE public.sa_soundoffs ENABLE ROW LEVEL SECURITY;
-- Own-or-admin policies in the shape the live rls_p1/p2 rewrite leaves (is_active_user() AND …).
-- NO column-level restriction here: the guard, not RLS, is what must stop submitted_at.
CREATE POLICY "sa_soundoffs: read own or admin" ON public.sa_soundoffs FOR SELECT TO authenticated
  USING ((SELECT is_active_user()) AND (submitted_by = (SELECT auth.uid()) OR (SELECT is_admin())));
CREATE POLICY "sa_soundoffs: sa insert" ON public.sa_soundoffs FOR INSERT TO authenticated
  WITH CHECK ((SELECT is_active_user()) AND submitted_by = (SELECT auth.uid()));
CREATE POLICY "sa_soundoffs: submitter or admin update" ON public.sa_soundoffs FOR UPDATE TO authenticated
  USING ((SELECT is_active_user()) AND (submitted_by = (SELECT auth.uid()) OR (SELECT is_admin())))
  WITH CHECK ((SELECT is_active_user()) AND (submitted_by = (SELECT auth.uid()) OR (SELECT is_admin())));

INSERT INTO public.sa_soundoffs (id, sa_id, submitted_by, status, shift, type, submitted_at) VALUES
  ('${id(S_START)}', '${id(EMP)}', '${id(SA)}', 'on_duty', 'DS', 'start', '2026-05-01 08:00:00+08'),
  ('${id(S_END)}', '${id(EMP)}', '${id(SA)}', 'on_duty', 'DS', 'end', '2026-05-01 17:00:00+08'),
  ('${id(S_OTHER)}', '${id(OTHER_EMP)}', '${id(OTHER_SA)}', 'on_duty', 'DS', 'start', '2026-05-01 08:00:00+08');
`

// A statement that must hit exactly one row (a silent RLS 0-row UPDATE must not pass an arm vacuously).
const one = (stmt, msg = 'expected exactly one row') =>
  `DO $t$ DECLARE n int; BEGIN ${stmt.replace(/;\s*$/, '')}; GET DIAGNOSTICS n = ROW_COUNT; IF n <> 1 THEN RAISE EXCEPTION '${msg}: %', n; END IF; END $t$;`
const so = (n) => `(SELECT s FROM public.sa_soundoffs s WHERE id = '${id(n)}')`
const T0 = `timestamptz '2026-05-01 08:00:00+08'`

// Seed (as postgres, after the payload): two applied corrections + a sound-off added by C1.
const SEED = `${asPostgres}
INSERT INTO public.sa_soundoff_corrections (id, sa_id, soundoff_id, kind, reason, status, requested_by, target_snapshot) VALUES
  ('${id(C1)}', '${id(EMP)}', '${id(S_START)}', 'trash', 'seed', 'applied', '${id(ADMIN)}', '{}'),
  ('${id(C2)}', '${id(OTHER_EMP)}', '${id(S_OTHER)}', 'trash', 'seed', 'applied', '${id(ADMIN)}', '{}');
INSERT INTO public.sa_soundoffs (id, sa_id, submitted_by, status, shift, type, submitted_at, created_by_correction_id) VALUES
  ('${id(S_ADDED)}', '${id(EMP)}', '${id(SA)}', 'on_duty', 'DS', 'end', '2026-05-01 20:00:00+08', '${id(C1)}');
`
const seeded = (body) => `${SEED}\n${body}`

// An applied add_end correction C3 (target S_START) whose created row S_ADDED is live and points back at it.
const addedRowOf = () => `${asPostgres}
INSERT INTO public.sa_soundoff_corrections (id, sa_id, soundoff_id, kind, proposed_at, reason, status, requested_by, target_snapshot, created_soundoff_id)
  VALUES ('${id(C3)}', '${id(EMP)}', '${id(S_START)}', 'add_end', timestamptz '2026-05-01 20:00:00+08', 'seed', 'applied', '${id(ADMIN)}', '{}', '${id(S_ADDED)}');
UPDATE public.sa_soundoffs SET created_by_correction_id = '${id(C3)}' WHERE id = '${id(S_ADDED)}';`

const upd = (set, sid = S_START) => `UPDATE public.sa_soundoffs SET ${set} WHERE id = '${id(sid)}';`

// Corrections insert helper — defaults are a valid 'trash' request on S_START.
const corrIns = (o = {}) => {
  const v = {
    sa_id: `'${id(EMP)}'`, soundoff_id: `'${id(S_START)}'`, kind: `'trash'`, reason: `'because'`,
    status: `'requested'`, requested_by: `'${id(ADMIN)}'`, target_snapshot: `'{}'::jsonb`, ...o,
  }
  const keys = Object.keys(v)
  return `INSERT INTO public.sa_soundoff_corrections (${keys.join(', ')}) VALUES (${keys.map((k) => v[k]).join(', ')});`
}
const T1 = `'2026-05-01 09:00:00+08'`

const cntOwn = `(SELECT count(*) FROM public.sa_soundoff_corrections WHERE sa_id = '${id(EMP)}') = 1`
const cntOwn0 = `(SELECT count(*) FROM public.sa_soundoff_corrections WHERE sa_id = '${id(EMP)}') = 0`
const cntAll2 = '(SELECT count(*) FROM public.sa_soundoff_corrections) = 2'
const cntAll0 = '(SELECT count(*) FROM public.sa_soundoff_corrections) = 0'
const GUARD_MSG = 'time and owner can only be changed through a payroll correction'

// What each guarded column moves to (all valid per FK/CHECK, so only the guard can object).
const guardedChanges = [
  ['submitted_at', `submitted_at = submitted_at + interval '1 hour'`],
  ['sa_id', `sa_id = '${id(OTHER_EMP)}'`],
  ['submitted_by', `submitted_by = '${id(OTHER_SA)}'`],
  ['created_by_correction_id', `created_by_correction_id = '${id(C1)}'`],
]

// Postcondition controls: sabotage the world AFTER the migration, re-run its own DO block.
const postArm = (name, inject, expectError) => ({ name: `postcondition bites: ${name}`, inject, check: postBlock, expectError })

export default {
  fixture,
  payload,
  arms: [
    // ---- fixture faithfulness -------------------------------------------------------------
    {
      name: 'fixture faithful: pre-fix, an ADMIN session can PATCH sa_soundoffs.submitted_at',
      payload: '',
      check: `${asAuth(ADMIN)} ${one(upd(`submitted_at = submitted_at + interval '1 hour'`), 'admin UPDATE did not reach the row')}
        ${asPostgres} ${assert(`${so(S_START)}.submitted_at = timestamptz '2026-05-01 09:00:00+08'`, 'submitted_at did not change')}`,
      expect: 'pass',
    },

    // ---- the guard: every guarded column, for admin and SA -------------------------------
    ...guardedChanges.map(([col, set]) => ({
      name: `admin session cannot change ${col}`,
      check: seeded(`${asAuth(ADMIN)} ${upd(set)}`),
      expectError: GUARD_MSG,
    })),
    {
      name: 'admin session cannot CLEAR created_by_correction_id (a badge cannot be stripped)',
      check: seeded(`${asAuth(ADMIN)} ${upd(`created_by_correction_id = NULL`, S_ADDED)}`),
      expectError: GUARD_MSG,
    },
    {
      name: 'SA submitter cannot change submitted_at (own row)',
      check: seeded(`${asAuth(SA)} ${upd(`submitted_at = submitted_at + interval '1 hour'`)}`),
      expectError: GUARD_MSG,
    },
    {
      name: 'SA submitter cannot re-own their row (sa_id)',
      check: seeded(`${asAuth(SA)} ${upd(`sa_id = '${id(OTHER_EMP)}'`)}`),
      expectError: GUARD_MSG,
    },
    {
      name: 'a bundled UPDATE (allowed column + submitted_at) is refused as a whole',
      check: seeded(`${asAuth(SA)} ${upd(`type = 'end', submitted_at = submitted_at + interval '1 hour'`)}`),
      expectError: GUARD_MSG,
    },
    {
      name: 'refused UPDATE leaves the row untouched (check after catching the denial)',
      check: seeded(`${asAuth(ADMIN)}
        DO $t$ BEGIN
          UPDATE public.sa_soundoffs SET submitted_at = submitted_at + interval '1 hour' WHERE id = '${id(S_START)}';
          RAISE EXCEPTION 'guard did not refuse';
        EXCEPTION WHEN insufficient_privilege THEN NULL; END $t$;
        ${asPostgres} ${assert(`${so(S_START)}.submitted_at = ${T0}`, 'submitted_at moved despite the refusal')}`),
      expect: 'pass',
    },

    // ---- INSERT branch --------------------------------------------------------------------
    ...[['SA', SA], ['ADMIN', ADMIN]].map(([who, n]) => ({
      name: `session INSERT with created_by_correction_id is refused (${who})`,
      check: seeded(`${asAuth(n)} INSERT INTO public.sa_soundoffs (sa_id, submitted_by, status, shift, type, created_by_correction_id)
        VALUES ('${id(EMP)}', '${id(n)}', 'on_duty', 'DS', 'start', '${id(C1)}');`),
      expectError: 'created_by_correction_id is set by payroll corrections only',
    })),
    {
      name: 'session INSERT with an explicit submitted_at (offline replay) still works',
      check: seeded(`${asAuth(SA)} INSERT INTO public.sa_soundoffs (id, sa_id, submitted_by, status, shift, type, submitted_at)
        VALUES ('${id(399)}', '${id(EMP)}', '${id(SA)}', 'on_duty', 'NS', 'start', '2026-04-30 22:00:00+08');
        ${asPostgres} ${assert(`${so(399)}.submitted_at = timestamptz '2026-04-30 22:00:00+08' AND ${so(399)}.created_by_correction_id IS NULL`, 'replayed row not stored as sent')}`),
      expect: 'pass',
    },

    // ---- positives next to the denials (a guard that denies everything must fail) ---------
    ...[['SA submitter', SA], ['admin', ADMIN]].map(([who, n]) => ({
      name: `${who} UPDATE of type/status/shift/cities/deleted_at/deleted_by/updated_at/last_edited_by still works`,
      check: seeded(`${asAuth(n)} ${one(upd(`type = 'day_off', status = 'day_off', shift = NULL, cities = ARRAY['Manila'], deleted_at = timestamptz '2026-05-02 10:00:00+08', deleted_by = '${id(ADMIN)}', updated_at = timestamptz '2026-05-02 10:00:00+08', last_edited_by = '${id(ADMIN)}'`))}
        ${asPostgres} ${assert(`${so(S_START)}.type = 'day_off' AND ${so(S_START)}.cities = ARRAY['Manila'] AND ${so(S_START)}.deleted_at IS NOT NULL AND ${so(S_START)}.shift IS NULL AND ${so(S_START)}.submitted_at = ${T0}`, 'allowed columns not stored')}`),
      expect: 'pass',
    })),
    {
      name: 'no-op UPDATE OF the guarded columns (same values) is allowed',
      check: seeded(`${asAuth(SA)} ${one(upd(`submitted_at = submitted_at, sa_id = sa_id, submitted_by = submitted_by, created_by_correction_id = created_by_correction_id`))}
        ${asAuth(ADMIN)} ${one(upd(`submitted_at = submitted_at`))}`),
      expect: 'pass',
    },
    {
      name: 'service_role can change submitted_at, sa_id, submitted_by and created_by_correction_id',
      check: seeded(`${asService} ${upd(`submitted_at = submitted_at + interval '1 hour', sa_id = '${id(OTHER_EMP)}', submitted_by = '${id(OTHER_SA)}', created_by_correction_id = '${id(C2)}'`)}
        INSERT INTO public.sa_soundoffs (id, sa_id, submitted_by, status, shift, type, created_by_correction_id)
          VALUES ('${id(398)}', '${id(EMP)}', '${id(SA)}', 'on_duty', 'DS', 'end', '${id(C1)}');
        ${asPostgres} ${assert(`${so(S_START)}.submitted_at = timestamptz '2026-05-01 09:00:00+08' AND ${so(S_START)}.sa_id = '${id(OTHER_EMP)}' AND ${so(S_START)}.submitted_by = '${id(OTHER_SA)}' AND ${so(S_START)}.created_by_correction_id = '${id(C2)}' AND ${so(398)}.created_by_correction_id = '${id(C1)}'`, 'service_role write not stored')}`),
      expect: 'pass',
    },
    {
      name: 'no-JWT (postgres / migrations) can change the guarded columns',
      check: seeded(`${asPostgres} ${upd(`submitted_at = submitted_at + interval '1 hour', sa_id = '${id(OTHER_EMP)}', submitted_by = '${id(OTHER_SA)}', created_by_correction_id = '${id(C2)}'`)}
        ${assert(`${so(S_START)}.submitted_at = timestamptz '2026-05-01 09:00:00+08' AND ${so(S_START)}.created_by_correction_id = '${id(C2)}'`, 'postgres write not stored')}`),
      expect: 'pass',
    },

    // ---- hard-deleting an SA who has an ADDED row: the FK cascades run under the caller's authenticated claim -----------
    // deleteEmployee deletes through the SESSION client, so the cascade (employees -> sa_soundoffs / corrections, and the
    // corrections cascade's SET NULL on sa_soundoffs.created_by_correction_id) sees an authenticated claim. The guard must not
    // refuse that SET NULL on a row that is still live.
    {
      name: 'an admin session can hard-delete an SA employee who has an add_end correction + its live created row (cascade SET NULL is not refused)',
      check: seeded(addedRowOf() + `
        ${asPostgres} GRANT DELETE ON public.employees TO authenticated;
        ${asAuth(ADMIN)} ${one(`DELETE FROM public.employees WHERE id = '${id(EMP)}'`, 'employee delete did not reach the row')}
        ${asPostgres} ${assert(`NOT EXISTS (SELECT 1 FROM public.sa_soundoffs WHERE sa_id = '${id(EMP)}') AND NOT EXISTS (SELECT 1 FROM public.sa_soundoff_corrections WHERE sa_id = '${id(EMP)}')`, 'the SA rows survived the cascade')}
        ${assert(`(SELECT count(*) FROM public.sa_soundoffs WHERE sa_id = '${id(OTHER_EMP)}') = 1 AND (SELECT count(*) FROM public.sa_soundoff_corrections WHERE sa_id = '${id(OTHER_EMP)}') = 1`, 'other SA rows were touched')}`),
      expect: 'pass',
    },
    {
      name: 'control: a DIRECT session UPDATE setting created_by_correction_id to NULL on that live added row is still refused',
      check: seeded(addedRowOf() + `${asAuth(ADMIN)} ${upd(`created_by_correction_id = NULL`, S_ADDED)}`),
      expectError: GUARD_MSG,
    },

    // ---- born closed: catalog asserts -----------------------------------------------------
    {
      name: 'table is born closed: authenticated has SELECT only; anon nothing; service_role ALL; PUBLIC nothing',
      check: `${assert(`has_table_privilege('authenticated', 'public.sa_soundoff_corrections', 'SELECT')`, 'authenticated lacks SELECT')}
        ${['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'].map((v) => assert(`NOT has_table_privilege('authenticated', 'public.sa_soundoff_corrections', '${v}')`, `authenticated holds ${v}`)).join('\n')}
        ${['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'].map((v) => assert(`NOT has_table_privilege('anon', 'public.sa_soundoff_corrections', '${v}')`, `anon holds ${v}`)).join('\n')}
        ${['SELECT', 'INSERT', 'UPDATE', 'DELETE'].map((v) => assert(`has_table_privilege('service_role', 'public.sa_soundoff_corrections', '${v}')`, `service_role lacks ${v}`)).join('\n')}
        ${assert(`NOT EXISTS (SELECT 1 FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a WHERE c.oid = 'public.sa_soundoff_corrections'::regclass AND a.grantee = 0)`, 'PUBLIC holds a privilege')}
        ${assert(`(SELECT relrowsecurity FROM pg_class WHERE oid = 'public.sa_soundoff_corrections'::regclass)`, 'RLS off')}`,
      expect: 'pass',
    },
    {
      name: 'guard function is closed: authenticated / anon / PUBLIC cannot EXECUTE; the trigger still fires for a session',
      check: `${assert(`NOT has_function_privilege('authenticated', 'public.enforce_sa_soundoff_provenance()', 'EXECUTE')`, 'authenticated has EXECUTE')}
        ${assert(`NOT has_function_privilege('anon', 'public.enforce_sa_soundoff_provenance()', 'EXECUTE')`, 'anon has EXECUTE')}
        ${assert(`NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE p.oid = 'public.enforce_sa_soundoff_provenance()'::regprocedure AND a.grantee = 0 AND a.privilege_type = 'EXECUTE')`, 'PUBLIC has EXECUTE')}
        ${assert(`(SELECT prosecdef FROM pg_proc WHERE oid = 'public.enforce_sa_soundoff_provenance()'::regprocedure) = false`, 'guard is SECURITY DEFINER')}
        ${assert(`(SELECT proconfig FROM pg_proc WHERE oid = 'public.enforce_sa_soundoff_provenance()'::regprocedure) @> ARRAY['search_path=public']`, 'search_path not pinned')}
        ${asAuth(ADMIN)} ${upd(`submitted_at = submitted_at + interval '1 hour'`)}`,
      expectError: GUARD_MSG,
    },

    // ---- RLS: reads -----------------------------------------------------------------------
    {
      name: 'RLS: SA reads own corrections via user_id and via linked_user_ids; not another SA\'s; admin reads all; inactive and stranger read none',
      check: seeded(`${assert(`(SELECT count(*) FROM public.sa_soundoff_corrections) = 2`, 'seed (superuser) should see 2')}
        ${asAuth(SA)} ${assert(`(SELECT count(*) FROM public.sa_soundoff_corrections) = 1 AND (SELECT count(*) FROM public.sa_soundoff_corrections WHERE sa_id = '${id(EMP)}') = 1`, 'SA must read exactly its own')}
        ${asAuth(SA_LINKED)} ${assert(`(SELECT count(*) FROM public.sa_soundoff_corrections WHERE sa_id = '${id(EMP)}') = 1 AND (SELECT count(*) FROM public.sa_soundoff_corrections) = 1`, 'linked login must read the SA record')}
        ${asAuth(OTHER_SA)} ${assert(`(SELECT count(*) FROM public.sa_soundoff_corrections WHERE sa_id = '${id(EMP)}') = 0 AND (SELECT count(*) FROM public.sa_soundoff_corrections WHERE sa_id = '${id(OTHER_EMP)}') = 1`, 'other SA must read only its own')}
        ${asAuth(ADMIN)} ${assert(`(SELECT count(*) FROM public.sa_soundoff_corrections) = 2`, 'admin must read all')}
        ${asAuth(INACTIVE_LINKED)} ${assert(`(SELECT count(*) FROM public.sa_soundoff_corrections) = 0`, 'inactive linked login must read none')}
        ${asAuth(INACTIVE_ADMIN)} ${assert(`(SELECT count(*) FROM public.sa_soundoff_corrections) = 0`, 'inactive admin must read none')}
        ${asAuth(STRANGER)} ${assert(`(SELECT count(*) FROM public.sa_soundoff_corrections) = 0`, 'a user with no SA record and no admin role must read none')}`),
      expect: 'pass',
    },
    {
      name: 'RLS: the SAME user who reads their own correction while active reads NONE once inactive (is_active_user gate); admin likewise',
      check: seeded(`${asAuth(SA)} ${assert(cntOwn, 'active SA must read own correction')}
        ${asAuth(ADMIN)} ${assert(cntAll2, 'active admin must read all')}
        ${asPostgres} UPDATE public.profiles SET status = 'inactive' WHERE id IN ('${id(SA)}', '${id(ADMIN)}');
        ${asAuth(SA)} ${assert(cntOwn0, 'inactive SA must NOT read own correction')}
        ${asAuth(ADMIN)} ${assert(cntAll0, 'inactive admin must read none')}`),
      expect: 'pass',
    },
    { name: 'anon cannot read corrections', check: seeded(`RESET ROLE; SET ROLE anon; SELECT count(*) FROM public.sa_soundoff_corrections;`), expectError: 'permission denied for table sa_soundoff_corrections' },

    // ---- born closed: writes denied --------------------------------------------------------
    {
      name: 'session INSERT on corrections: permission denied (admin)',
      check: seeded(`${asAuth(ADMIN)} ${corrIns({ soundoff_id: `'${id(S_END)}'` })}`),
      expectError: 'permission denied for table sa_soundoff_corrections',
    },
    {
      name: 'session UPDATE on corrections: permission denied (admin)',
      check: seeded(`${asAuth(ADMIN)} UPDATE public.sa_soundoff_corrections SET reason = 'x' WHERE id = '${id(C1)}';`),
      expectError: 'permission denied for table sa_soundoff_corrections',
    },
    {
      name: 'session DELETE on corrections: permission denied (admin)',
      check: seeded(`${asAuth(ADMIN)} DELETE FROM public.sa_soundoff_corrections WHERE id = '${id(C1)}';`),
      expectError: 'permission denied for table sa_soundoff_corrections',
    },
    {
      name: 'session TRUNCATE on corrections: permission denied (admin)',
      check: seeded(`${asAuth(ADMIN)} TRUNCATE public.sa_soundoff_corrections;`),
      expectError: 'permission denied for table sa_soundoff_corrections',
    },
    {
      name: 'service_role can INSERT, UPDATE and DELETE corrections',
      check: seeded(`${asService} ${corrIns({ soundoff_id: `'${id(S_END)}'` })}
        UPDATE public.sa_soundoff_corrections SET reason = 'edited' WHERE id = '${id(C2)}';
        DELETE FROM public.sa_soundoff_corrections WHERE id = '${id(C1)}';
        ${asPostgres} ${assert(`(SELECT count(*) FROM public.sa_soundoff_corrections) = 2 AND (SELECT reason FROM public.sa_soundoff_corrections WHERE id = '${id(C2)}') = 'edited'`, 'service_role DML not stored')}`),
      expect: 'pass',
    },

    // ---- partial unique index --------------------------------------------------------------
    {
      name: 'one requested row per sound-off (partial unique): a second requested for the same sound-off is refused',
      check: seeded(`${asService} ${corrIns()} ${corrIns()}`),
      expectError: 'sa_soundoff_corrections_one_requested',
    },
    {
      name: 'one-requested index: requested + applied for the same sound-off, and requested on two different sound-offs, are fine; a cancelled one frees the slot',
      check: seeded(`${asService} ${corrIns()}
        ${corrIns({ status: `'applied'` })}
        ${corrIns({ soundoff_id: `'${id(S_END)}'` })}
        UPDATE public.sa_soundoff_corrections SET status = 'cancelled' WHERE soundoff_id = '${id(S_START)}' AND status = 'requested';
        ${corrIns()}`),
      expect: 'pass',
    },

    // ---- CHECKs (each refusal paired with the valid-row arm below) --------------------------
    ...[
      ['reason is blank', { reason: `'   '` }, 'sa_soundoff_corrections_reason_check'],
      ['reason is empty', { reason: `''` }, 'sa_soundoff_corrections_reason_check'],
      ['reason is 501 chars', { reason: `repeat('x', 501)` }, 'sa_soundoff_corrections_reason_check'],
      ['a time kind (correct_time) has no proposed_at', { kind: `'correct_time'` }, 'sa_soundoff_corrections_time_kind'],
      ['a time kind (add_end) has no proposed_at', { kind: `'add_end'` }, 'sa_soundoff_corrections_time_kind'],
      ['a time kind (add_start) has no proposed_at', { kind: `'add_start'` }, 'sa_soundoff_corrections_time_kind'],
      ['trash carries proposed_at', { proposed_at: T1 }, 'sa_soundoff_corrections_time_kind'],
      ['mark_day_off carries proposed_at', { kind: `'mark_day_off'`, proposed_at: T1 }, 'sa_soundoff_corrections_time_kind'],
      ['unknown kind', { kind: `'rewrite'` }, 'sa_soundoff_corrections_kind_check'],
      ['unknown status', { status: `'pending'` }, 'sa_soundoff_corrections_status_check'],
      ['status reverted with no stamp at all', { status: `'reverted'` }, 'sa_soundoff_corrections_reverted_stamp'],
      ['status reverted without reverted_at', { status: `'reverted'`, reverted_by: `'${id(ADMIN)}'`, revert_reason: `'r'` }, 'sa_soundoff_corrections_reverted_stamp'],
      ['status reverted without reverted_by', { status: `'reverted'`, reverted_at: T1, revert_reason: `'r'` }, 'sa_soundoff_corrections_reverted_stamp'],
      ['status reverted without revert_reason', { status: `'reverted'`, reverted_at: T1, reverted_by: `'${id(ADMIN)}'` }, 'sa_soundoff_corrections_reverted_stamp'],
      ['reverted_at on a non-reverted row', { reverted_at: T1 }, 'sa_soundoff_corrections_reverted_stamp'],
      ['reverted_by on a non-reverted row', { reverted_by: `'${id(ADMIN)}'` }, 'sa_soundoff_corrections_reverted_stamp'],
      ['revert_reason on a non-reverted row', { revert_reason: `'r'` }, 'sa_soundoff_corrections_reverted_stamp'],
      ['decision_note is 501 chars', { decision_note: `repeat('x', 501)` }, 'sa_soundoff_corrections_decision_note_check'],
      ['revert_reason is 501 chars', { status: `'reverted'`, reverted_at: T1, reverted_by: `'${id(ADMIN)}'`, revert_reason: `repeat('x', 501)` }, 'sa_soundoff_corrections_revert_reason_check'],
    ].map(([what, o, err]) => ({
      name: `CHECK refuses: ${what}`,
      check: seeded(`${asService} ${corrIns(o)}`),
      expectError: err,
    })),
    {
      name: 'CHECKs accept the valid shape of every kind (and a 500-char reason, a padded reason, a reverted row with its stamp)',
      check: seeded(`${asService}
        ${corrIns({ kind: `'correct_time'`, proposed_at: T1, status: `'applied'` })}
        ${corrIns({ kind: `'add_end'`, proposed_at: T1, status: `'applied'` })}
        ${corrIns({ kind: `'add_start'`, proposed_at: T1, status: `'applied'` })}
        ${corrIns({ kind: `'mark_day_off'`, status: `'rejected'` })}
        ${corrIns({ reason: `repeat('x', 500)`, status: `'rejected'`, decision_note: `repeat('n', 500)` })}
        ${corrIns({ reason: `'  padded  '`, status: `'cancelled'` })}
        ${corrIns({ status: `'reverted'`, reverted_at: T1, reverted_by: `'${id(ADMIN)}'`, revert_reason: `repeat('r', 500)` })}
        ${assert(`(SELECT count(*) FROM public.sa_soundoff_corrections) = 9`, 'valid rows were not all stored')}`),
      expect: 'pass',
    },
    {
      name: 'NOT NULL: target_snapshot and requested_by are required',
      check: seeded(`${asService} INSERT INTO public.sa_soundoff_corrections (sa_id, soundoff_id, kind, reason, requested_by) VALUES ('${id(EMP)}', '${id(S_END)}', 'trash', 'x', '${id(ADMIN)}');`),
      expectError: 'null value in column "target_snapshot"',
    },
    {
      name: 'FK: a correction needs a real sound-off',
      check: seeded(`${asService} ${corrIns({ soundoff_id: `'${id(999)}'` })}`),
      expectError: 'sa_soundoff_corrections_soundoff_id_fkey',
    },
    {
      name: 'FK: a correction needs a real SA record',
      check: seeded(`${asService} ${corrIns({ sa_id: `'${id(999)}'` })}`),
      expectError: 'sa_soundoff_corrections_sa_id_fkey',
    },
    {
      name: 'FK: created_by_correction_id must name a real correction',
      check: seeded(`${asPostgres} ${upd(`created_by_correction_id = '${id(999)}'`)}`),
      expectError: 'sa_soundoffs_created_by_correction_fk',
    },

    // ---- FK behaviour ----------------------------------------------------------------------
    {
      name: 'FK behaviour: deleting the target sound-off removes its corrections (CASCADE)',
      check: seeded(`${asPostgres} DELETE FROM public.sa_soundoffs WHERE id = '${id(S_START)}';
        ${assert(`NOT EXISTS (SELECT 1 FROM public.sa_soundoff_corrections WHERE id = '${id(C1)}') AND EXISTS (SELECT 1 FROM public.sa_soundoff_corrections WHERE id = '${id(C2)}')`, 'cascade removed the wrong rows')}`),
      expect: 'pass',
    },
    {
      name: 'FK behaviour: deleting a created sound-off sets created_soundoff_id to NULL (correction survives)',
      check: seeded(`${asPostgres} UPDATE public.sa_soundoff_corrections SET created_soundoff_id = '${id(S_ADDED)}' WHERE id = '${id(C1)}';
        DELETE FROM public.sa_soundoffs WHERE id = '${id(S_ADDED)}';
        ${assert(`EXISTS (SELECT 1 FROM public.sa_soundoff_corrections WHERE id = '${id(C1)}' AND created_soundoff_id IS NULL)`, 'created_soundoff_id not nulled / correction lost')}`),
      expect: 'pass',
    },
    {
      name: 'FK behaviour: deleting a correction clears created_by_correction_id on the sound-off it created (SET NULL)',
      check: seeded(`${asPostgres} DELETE FROM public.sa_soundoff_corrections WHERE id = '${id(C1)}';
        ${assert(`EXISTS (SELECT 1 FROM public.sa_soundoffs WHERE id = '${id(S_ADDED)}' AND created_by_correction_id IS NULL)`, 'created_by_correction_id not nulled / sound-off lost')}`),
      expect: 'pass',
    },
    {
      // sa_id cascades like its siblings sa_soundoffs.sa_id and sa_payroll_dmcs.sa_id (controller ruling).
      name: 'FK behaviour: deleting the SA record removes their corrections (sa_id ON DELETE CASCADE)',
      check: seeded(`${asPostgres} DELETE FROM public.employees WHERE id = '${id(EMP)}';
        ${assert(`(SELECT count(*) FROM public.sa_soundoff_corrections) = 1 AND NOT EXISTS (SELECT 1 FROM public.sa_soundoff_corrections WHERE sa_id = '${id(EMP)}')`, 'SA delete left or lost the wrong corrections')}`),
      expect: 'pass',
    },

    // ---- postcondition has teeth -----------------------------------------------------------
    postArm('trigger dropped', `DROP TRIGGER trg_sa_soundoffs_provenance_guard ON public.sa_soundoffs;`, 'provenance guard'),
    postArm('trigger disabled', `ALTER TABLE public.sa_soundoffs DISABLE TRIGGER trg_sa_soundoffs_provenance_guard;`, 'provenance guard trigger missing or disabled'),
    postArm('RLS switched off', `ALTER TABLE public.sa_soundoff_corrections DISABLE ROW LEVEL SECURITY;`, 'RLS is not enabled on sa_soundoff_corrections'),
    postArm('policy missing', `DROP POLICY "sa_soundoff_corrections: read own or admin" ON public.sa_soundoff_corrections;`, 'expected exactly 1 policy'),
    postArm('second policy added', `CREATE POLICY extra ON public.sa_soundoff_corrections FOR INSERT TO authenticated WITH CHECK (true);`, 'expected exactly 1 policy'),
    postArm('read policy without the is_active_user gate', `DROP POLICY "sa_soundoff_corrections: read own or admin" ON public.sa_soundoff_corrections; CREATE POLICY "sa_soundoff_corrections: read own or admin" ON public.sa_soundoff_corrections FOR SELECT TO authenticated USING ((SELECT is_admin()) OR sa_id IN (SELECT e.id FROM public.employees e WHERE e.user_id = (SELECT auth.uid())));`, 'read policy lacks the is_active_user / is_admin gates'),
    postArm('anon granted SELECT', `GRANT SELECT ON public.sa_soundoff_corrections TO anon;`, 'anon can SELECT corrections'),
    ...['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'].map((v) =>
      postArm(`authenticated granted ${v}`, `GRANT ${v} ON public.sa_soundoff_corrections TO authenticated;`, 'authenticated holds a non-SELECT privilege on corrections')),
    postArm('authenticated lost SELECT', `REVOKE SELECT ON public.sa_soundoff_corrections FROM authenticated;`, 'authenticated lost SELECT on corrections'),
    postArm('service_role lost DELETE', `REVOKE DELETE ON public.sa_soundoff_corrections FROM service_role;`, 'service_role lacks DML on corrections'),
    postArm('guard function granted to authenticated', `GRANT EXECUTE ON FUNCTION public.enforce_sa_soundoff_provenance() TO authenticated;`, 'provenance guard function is executable by a session role'),
    postArm('guard function granted to anon', `GRANT EXECUTE ON FUNCTION public.enforce_sa_soundoff_provenance() TO anon;`, 'provenance guard function is executable by a session role'),
    {
      name: 'postcondition passes on the healthy world (re-run of the DO block)',
      check: postBlock,
      expect: 'pass',
    },
    {
      name: 'legacy default ACL (GRANT ALL on new tables to API roles): the migration APPLIES and authenticated ends with SELECT only; anon nothing',
      setup: `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;`,
      check: `${['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'].map((v) => assert(`NOT has_table_privilege('authenticated', 'public.sa_soundoff_corrections', '${v}')`, `authenticated holds ${v}`)).join('\n')}
        ${assert(`has_table_privilege('authenticated', 'public.sa_soundoff_corrections', 'SELECT') AND NOT has_table_privilege('anon', 'public.sa_soundoff_corrections', 'SELECT')`, 'SELECT-only not reached')}`,
      expect: 'pass',
    },
    {
      name: 'postcondition still bites when a write grant lands AFTER the REVOKE (legacy default ACL + GRANT INSERT before the DO block)',
      inject: `GRANT INSERT ON public.sa_soundoff_corrections TO authenticated;`,
      check: postBlock,
      expectError: 'authenticated holds a non-SELECT privilege on corrections',
    },
    ...['REFERENCES', 'TRIGGER'].map((v) =>
      postArm(`authenticated granted ${v}`, `GRANT ${v} ON public.sa_soundoff_corrections TO authenticated;`, 'authenticated holds a non-SELECT privilege on corrections')),

    // ---- claim-vs-role (the guard keys on the JWT claim, never current_user) -----------------
    {
      name: 'claim beats role: postgres (RESET ROLE) carrying an authenticated claim is refused',
      check: seeded(`${asPostgres} SELECT set_config('request.jwt.claims', '{"sub":"${id(ADMIN)}","role":"authenticated"}', false);
        ${upd(`submitted_at = submitted_at + interval '1 hour'`)}`),
      expectError: GUARD_MSG,
    },
    {
      name: 'absent role claim: SET ROLE authenticated with a claim that carries no role passes (documents the no-claim path)',
      check: seeded(`RESET ROLE; SET ROLE authenticated; SELECT set_config('request.jwt.claims', '{"sub":"${id(ADMIN)}"}', false);
        ${one(upd(`submitted_at = submitted_at + interval '1 hour'`))}
        ${asPostgres} ${assert(`${so(S_START)}.submitted_at = timestamptz '2026-05-01 09:00:00+08'`, 'no-claim write not stored')}`),
      expect: 'pass',
    },
    {
      name: 'deleting a correction under an authenticated claim: the FK SET NULL cascade runs the guard and is refused (RI runs as the owner; the claim still says authenticated)',
      check: seeded(`${asPostgres} SELECT set_config('request.jwt.claims', '{"sub":"${id(ADMIN)}","role":"authenticated"}', false);
        DELETE FROM public.sa_soundoff_corrections WHERE id = '${id(C1)}';`),
      expectError: GUARD_MSG,
    },
    {
      name: 'a real authenticated session cannot even reach that delete: permission denied on the corrections table',
      check: seeded(`${asAuth(ADMIN)} DELETE FROM public.sa_soundoff_corrections WHERE id = '${id(C1)}';`),
      expectError: 'permission denied for table sa_soundoff_corrections',
    },

    // ---- idempotency ------------------------------------------------------------------------
    {
      name: 'idempotent: the payload runs twice; one policy, one trigger, one guard function, data kept',
      payload: `${payload}\n${asPostgres}\n${SEED}\n${payload}`,
      check: `${asPostgres}
        ${assert(`(SELECT count(*) FROM pg_policies WHERE tablename = 'sa_soundoff_corrections') = 1`, 'policy duplicated')}
        ${assert(`(SELECT count(*) FROM pg_trigger WHERE tgname = 'trg_sa_soundoffs_provenance_guard' AND NOT tgisinternal) = 1`, 'trigger duplicated')}
        ${assert(`(SELECT count(*) FROM pg_constraint WHERE conname = 'sa_soundoffs_created_by_correction_fk') = 1`, 'fk duplicated')}
        ${assert(`(SELECT count(*) FROM public.sa_soundoff_corrections) = 2 AND ${so(S_ADDED)}.created_by_correction_id = '${id(C1)}'`, 'second run lost data')}
        ${asAuth(ADMIN)} ${upd(`submitted_at = submitted_at + interval '1 hour'`)}`,
      expectError: GUARD_MSG,
    },
  ],
}
