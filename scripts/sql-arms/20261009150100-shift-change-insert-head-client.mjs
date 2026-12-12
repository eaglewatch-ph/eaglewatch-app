// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// Arms for the detachment_shift_change_requests INSERT policy (same-client SA / head SA / linked login).
// Spec: docs/superpowers/specs/2026-10-08-head-sa-design.md; the writer is requestShiftChange (duty-actions.ts), scoped by
// getManpowerEditableDetachmentIds (lib/dtr-scope.ts).
//
// The fixture is the PRE-migration world. The OLD policies and the head predicate are SLICED, byte for byte, out of the
// migrations that define them (a moved/renamed anchor fails loudly instead of the fixture drifting):
//   sa_or_admin_select / sa_or_admin_insert / admin_update .. 20261008063000_rls_active_user_gaps.sql
//   sa_head_client_ids() + its grants ........................ 20261008150000_sa_client_heads.sql
// FIDELITY / BITE: the `pre-fix` arms set `payload: ''`, so the migration is NOT applied and the OLD insert policy answers;
// the same-client, linked-login and head allow-arms must be DENIED there (expectError), while the same-detachment and
// admin arms still pass (the old arms are intact). That proves the fixture models the gap the migration closes.
import fs from 'node:fs'

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const I = {
  CA: id(1), CB: id(2),                                     // clients A, B
  D1: id(11), D2: id(12), D3: id(13), DB1: id(14), DN1: id(15), DN2: id(16),   // detachments (DN* have no client)
  ADMIN: id(101), SA1: id(102), SA_OD: id(103), LINKED_LOGIN: id(104), HEAD: id(105), SA_B: id(106),
  HEAD_B: id(107), INACTIVE: id(108), GUARD: id(109), SUPV: id(110), SA_NULL: id(111), HEAD_NOASSIGN: id(112),   // auth users
  E_SA1: id(201), E_OD: id(202), E_LINKED: id(203), E_HEAD: id(204), E_B: id(205), E_HEAD_B: id(206),
  E_INACTIVE: id(207), E_GUARD: id(208), E_SUPV: id(209), E_NULL: id(210),                                      // employees
}
const asUser = (uid) => `RESET ROLE; SET ROLE authenticated; SELECT set_config('request.jwt.claims', '{"sub":"${uid}"}', false);`
const asAnon = `RESET ROLE; SET ROLE anon; SELECT set_config('request.jwt.claims', '', false);`
const asPostgres = `RESET ROLE; SELECT set_config('request.jwt.claims', '', false);`

const OLD_RLS = 'supabase/migrations/20261008063000_rls_active_user_gaps.sql'
const HEADS = 'supabase/migrations/20261008150000_sa_client_heads.sql'
/** Slice [from .. to] (inclusive) out of a real migration; both anchors must exist and the start be unique. */
const slice = (file, from, to) => {
  const src = fs.readFileSync(file, 'utf8')
  const a = src.indexOf(from)
  if (a === -1 || src.indexOf(from, a + 1) !== -1) throw new Error(`slice: start anchor missing/ambiguous in ${file}: ${from}`)
  const b = src.indexOf(to, a)
  if (b === -1) throw new Error(`slice: end anchor not found in ${file}: ${to}`)
  return src.slice(a, b + to.length)
}
// select + insert + admin_update policies: one contiguous block in the old migration
const OLD_POLICIES = slice(OLD_RLS,
  'DROP POLICY IF EXISTS sa_or_admin_select ON public.detachment_shift_change_requests;',
  `WHERE profiles.id = (SELECT auth.uid()) AND 'admin' = ANY (profiles.roles)\n    )\n  );\n\n-- guard_movement_reports`).replace(/\n\n-- guard_movement_reports$/, '')
const HEAD_FN = slice(HEADS,
  'CREATE OR REPLACE FUNCTION public.sa_head_client_ids()',
  'GRANT EXECUTE ON FUNCTION public.sa_head_client_ids() TO authenticated, service_role;')

// PRE-migration world.
const fixture = `
ALTER ROLE service_role BYPASSRLS;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid $$;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;

CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[] NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'active');
CREATE TABLE public.clients (id uuid PRIMARY KEY, name text NOT NULL);
CREATE TABLE public.employees (id uuid PRIMARY KEY, full_name text, user_id uuid,
  linked_user_ids uuid[] NOT NULL DEFAULT '{}', employee_type text, status text);
CREATE TABLE public.detachments (id uuid PRIMARY KEY, name text NOT NULL, client_id uuid REFERENCES public.clients(id));
CREATE TABLE public.detachment_supervisors (detachment_id uuid NOT NULL REFERENCES public.detachments(id),
  employee_id uuid NOT NULL REFERENCES public.employees(id), position text, UNIQUE (detachment_id, employee_id));
CREATE TABLE public.sa_client_heads (employee_id uuid NOT NULL REFERENCES public.employees(id),
  client_id uuid NOT NULL REFERENCES public.clients(id), PRIMARY KEY (employee_id, client_id));
-- Same columns/constraints as 20260514004000 (the policies only touch detachment_id + requested_by).
CREATE TABLE public.detachment_shift_change_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id uuid NOT NULL REFERENCES public.detachments(id) ON DELETE CASCADE,
  shift text NOT NULL CHECK (shift IN ('ds','ns')),
  requested_start time, requested_end time, old_start time, old_end time,
  proof_url text NOT NULL,
  requested_by uuid NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  reviewed_by uuid, reviewed_at timestamptz, review_notes text);
ALTER TABLE public.detachment_shift_change_requests ENABLE ROW LEVEL SECURITY;
-- Reference tables carry no RLS here (the arms judge the shift-change policies and the head predicate, nothing else);
-- the request table is granted to authenticated only (anon revoked since 20260910100000), service_role bypasses.
GRANT SELECT ON public.profiles, public.clients, public.employees, public.detachments, public.detachment_supervisors,
  public.sa_client_heads TO authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.detachment_shift_change_requests TO authenticated;
GRANT ALL ON public.detachment_shift_change_requests TO service_role;

CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.profiles WHERE id = (SELECT auth.uid()) AND status = 'active') $$;
GRANT EXECUTE ON FUNCTION public.is_active_user() TO authenticated;

-- ===== verbatim from ${HEADS} =====
${HEAD_FN}

-- ===== OLD policies, sliced verbatim from ${OLD_RLS} =====
${OLD_POLICIES}

INSERT INTO auth.users (id) SELECT x FROM unnest(ARRAY[
  '${I.ADMIN}','${I.SA1}','${I.SA_OD}','${I.LINKED_LOGIN}','${I.HEAD}','${I.SA_B}','${I.HEAD_B}','${I.INACTIVE}','${I.GUARD}',
  '${I.SUPV}','${I.SA_NULL}','${I.HEAD_NOASSIGN}']::uuid[]) x;
INSERT INTO public.clients (id, name) VALUES ('${I.CA}', 'A'), ('${I.CB}', 'B');
INSERT INTO public.detachments (id, name, client_id) VALUES
  ('${I.D1}', 'D1', '${I.CA}'), ('${I.D2}', 'D2', '${I.CA}'), ('${I.D3}', 'D3', '${I.CA}'),
  ('${I.DB1}', 'DB1', '${I.CB}'), ('${I.DN1}', 'DN1', NULL), ('${I.DN2}', 'DN2', NULL);
INSERT INTO public.profiles (id, roles, status) VALUES
  ('${I.ADMIN}', '{admin}', 'active'), ('${I.SA1}', '{sa}', 'active'), ('${I.SA_OD}', '{sa}', 'active'),
  ('${I.LINKED_LOGIN}', '{sa}', 'active'), ('${I.HEAD}', '{sa}', 'active'), ('${I.SA_B}', '{sa}', 'active'),
  ('${I.HEAD_B}', '{sa}', 'active'), ('${I.INACTIVE}', '{sa}', 'inactive'), ('${I.GUARD}', '{guard}', 'active'),
  ('${I.SUPV}', '{supervisor}', 'active'), ('${I.SA_NULL}', '{sa}', 'active'), ('${I.HEAD_NOASSIGN}', '{sa}', 'active');
-- E_LINKED: the login only in linked_user_ids (user_id NULL). E_HEAD: head of client A, assigned nowhere.
INSERT INTO public.employees (id, full_name, user_id, linked_user_ids, employee_type, status) VALUES
  ('${I.E_SA1}', 'SA1', '${I.SA1}', '{}', 'sa', 'on_duty'),
  ('${I.E_OD}', 'SA other detachment', '${I.SA_OD}', '{}', 'sa', 'on_duty'),
  ('${I.E_LINKED}', 'SA linked login', NULL, ARRAY['${I.LINKED_LOGIN}']::uuid[], 'sa', 'on_duty'),
  ('${I.E_HEAD}', 'Head A', '${I.HEAD}', '{}', 'sa', 'on_duty'),
  ('${I.E_B}', 'SA client B', '${I.SA_B}', '{}', 'sa', 'on_duty'),
  ('${I.E_HEAD_B}', 'Head B', '${I.HEAD_B}', '{}', 'sa', 'on_duty'),
  ('${I.E_INACTIVE}', 'SA inactive', '${I.INACTIVE}', '{}', 'sa', 'on_duty'),
  ('${I.E_GUARD}', 'Guard', '${I.GUARD}', '{}', 'guard', 'on_duty'),
  ('${I.E_SUPV}', 'Supervisor', '${I.SUPV}', '{}', 'supervisor', 'on_duty'),
  ('${I.E_NULL}', 'SA client-less detachment', '${I.SA_NULL}', '{}', 'sa', 'on_duty');
INSERT INTO public.detachment_supervisors (detachment_id, employee_id, position) VALUES
  ('${I.D1}', '${I.E_SA1}', 'Security Assistant'), ('${I.D2}', '${I.E_OD}', 'Security Assistant'),
  ('${I.D2}', '${I.E_LINKED}', 'Security Assistant'), ('${I.DB1}', '${I.E_B}', 'Security Assistant'),
  ('${I.D1}', '${I.E_INACTIVE}', 'Security Assistant'), ('${I.D1}', '${I.E_SUPV}', 'Supervisor'),
  ('${I.DN1}', '${I.E_NULL}', 'Security Assistant');
INSERT INTO public.sa_client_heads (employee_id, client_id) VALUES ('${I.E_HEAD}', '${I.CA}'), ('${I.E_HEAD_B}', '${I.CB}');
`

// payload = the migration under test.
const payload = fs.readFileSync('supabase/migrations/20261009150100_shift_change_insert_head_client.sql', 'utf8')

/** One INSERT as the signed-in role: target detachment + requested_by (defaults to the caller). */
const insertAs = (uid, det, requestedBy = uid) => asUser(uid)
  + `INSERT INTO public.detachment_shift_change_requests (detachment_id, shift, proof_url, requested_by) VALUES ('${det}', 'ds', 'proof.png', '${requestedBy}');`
const RLS = 'new row violates row-level security policy'

const allow = (name, uid, det, extra = {}) => ({ name: `allow: ${name}`, check: insertAs(uid, det), expect: 'pass', ...extra })
const deny = (name, uid, det, requestedBy, err = RLS) => ({ name: `deny: ${name}`, check: insertAs(uid, det, requestedBy ?? uid), expectError: err })

export default {
  fixture,
  payload,
  arms: [
    // ── allow ──
    allow('admin (any detachment, no assignment)', I.ADMIN, I.D3),
    allow('SA assigned to THAT detachment', I.SA1, I.D1),
    allow('SA on ANOTHER detachment of the same client', I.SA_OD, I.D1),
    allow('SA via a linked_user_ids alias login (user_id NULL), other detachment of the same client', I.LINKED_LOGIN, I.D1),
    allow('head SA of the client with NO assignment there', I.HEAD, I.D3),
    // ── deny ──
    deny('SA of a DIFFERENT client', I.SA_B, I.D1),
    deny('head of a DIFFERENT client', I.HEAD_B, I.D1),
    deny('head of client A cannot file for client B\'s detachment', I.HEAD, I.DB1),
    deny('requested_by is not auth.uid() (same-client SA files as someone else)', I.SA_OD, I.D1, I.SA1),
    deny('requested_by is not auth.uid() (admin files as someone else)', I.ADMIN, I.D3, I.SA1),
    deny('inactive profile (is_active_user false) even though assigned on the detachment', I.INACTIVE, I.D1),
    deny('guard-only login (no Security Assistant assignment, not a head)', I.GUARD, I.D1),
    deny('a non-SA position (Supervisor) on the detachment', I.SUPV, I.D1),
    deny('client-less detachments never match each other (NULL = NULL is not true)', I.SA_NULL, I.DN2),
    { name: 'deny: anon (no table grant, no policy)', check: asAnon + `INSERT INTO public.detachment_shift_change_requests (detachment_id, shift, proof_url, requested_by) VALUES ('${I.D1}', 'ds', 'p', '${I.SA1}');`,
      expectError: 'permission denied for table detachment_shift_change_requests' },
    // ── untouched policies ──
    { name: 'SELECT and UPDATE policies are byte-identical to before; only the INSERT policy changed',
      setup: `CREATE TABLE public._snap AS SELECT policyname, cmd, md5(coalesce(qual,'') || '|' || coalesce(with_check,'') || '|' || roles::text) AS h
              FROM pg_policies WHERE schemaname = 'public' AND tablename = 'detachment_shift_change_requests';`,
      check: asPostgres + `DO $t$ DECLARE bad text; n int; BEGIN
        SELECT count(*) INTO n FROM pg_policies WHERE schemaname = 'public' AND tablename = 'detachment_shift_change_requests';
        IF n <> 3 THEN RAISE EXCEPTION 'expected exactly 3 policies, found %', n; END IF;
        SELECT string_agg(p.policyname, ',') INTO bad
          FROM pg_policies p JOIN public._snap s ON s.policyname = p.policyname
          WHERE p.tablename = 'detachment_shift_change_requests'
            AND ((p.policyname IN ('sa_or_admin_select', 'admin_update') AND md5(coalesce(p.qual,'') || '|' || coalesce(p.with_check,'') || '|' || p.roles::text) <> s.h)
              OR (p.policyname = 'sa_or_admin_insert' AND md5(coalesce(p.qual,'') || '|' || coalesce(p.with_check,'') || '|' || p.roles::text) = s.h));
        IF bad IS NOT NULL THEN RAISE EXCEPTION 'policy text drift: %', bad; END IF;
      END $t$;`, expect: 'pass' },
    { name: 'the insert policy is still TO authenticated and carries is_active_user(), requested_by and the head helper', check: asPostgres + `DO $t$ DECLARE w text; r text; BEGIN
        SELECT with_check, roles::text INTO w, r FROM pg_policies WHERE tablename = 'detachment_shift_change_requests' AND policyname = 'sa_or_admin_insert';
        IF r <> '{authenticated}' THEN RAISE EXCEPTION 'roles %', r; END IF;
        IF w NOT LIKE '%is_active_user()%' OR w NOT LIKE '%requested_by = ( SELECT auth.uid()%' OR w NOT LIKE '%sa_head_client_ids()%' THEN RAISE EXCEPTION 'with_check lost a clause: %', w; END IF;
      END $t$;`, expect: 'pass' },
    // ── PRE-FIX fidelity / bite: payload '' => the migration is NOT applied, the OLD policy answers ──
    { name: 'bite: pre-fix policy DENIES the same-client SA on another detachment', payload: '', check: insertAs(I.SA_OD, I.D1), expectError: RLS },
    { name: 'bite: pre-fix policy DENIES the linked_user_ids alias login', payload: '', check: insertAs(I.LINKED_LOGIN, I.D1), expectError: RLS },
    { name: 'bite: pre-fix policy DENIES the head SA with no assignment', payload: '', check: insertAs(I.HEAD, I.D3), expectError: RLS },
    { name: 'pre-fix control: admin and the SA assigned to that detachment already passed (only the widening is new)', payload: '',
      check: insertAs(I.ADMIN, I.D3) + insertAs(I.SA1, I.D1), expect: 'pass' },
  ],
}
