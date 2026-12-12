// F5 — Planet Sports inspection SELECT / INSERT (+ inspection_share_tokens admin)
// policies require an ACTIVE signed-in user. Throwaway Postgres, LIVE policy text
// (prod pg_policies 2026-10-05), a faithful SECURITY DEFINER is_active_user()
// (profiles.status = 'active', EXECUTE revoked from PUBLIC and granted to
// authenticated, as on prod) and prod's grant state (anon holds nothing).
// Proves:
//   (1) pre-fix an INACTIVE session can still insert Planet Sports rows and read
//       its own rows (inactive SA), every row (inactive supervisor / admin), and
//       the share-token table (inactive admin) — the fixture reproduces the hole;
//   (2) post-fix: active SA inserts + reads its own PS det + sp rows (and rows
//       reached through sa_id); an inactive SA's INSERT is refused (RLS) and it
//       reads 0 rows, including the row reached through its employee row; an
//       inactive supervisor / admin reads 0 rows; an active supervisor / admin
//       still reads all; the share-token table works for an active admin and
//       refuses an inactive admin (0 rows, INSERT refused) and a non-admin;
//   (3) anon gets nothing — with prod's zero grants (permission denied) AND with
//       a belt-and-braces grant re-added (0 rows / INSERT refused);
//   (4) catalog arm: every policy on the two PS tables and on
//       inspection_share_tokens is `{authenticated}` and mentions is_active_user()
//       (with a floor on the policy count so the loop can never go vacuous).
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const ACTIVE_SA = 1, INACTIVE_SA = 2, OTHER_SA = 3, INACTIVE_SUP = 4, ADMIN = 5, INACTIVE_ADMIN = 6, ACTIVE_SUP = 7, LINKED_SA = 8
const EMP_ACTIVE = 101, EMP_INACTIVE = 102, EMP_OTHER = 103, EMP_LINKED = 108
const PS = ['sa_inspections_planet_sports_sp', 'sa_inspections_planet_sports_det']
const TOKENS = 'inspection_share_tokens'

const roles = `(SELECT profiles.roles FROM profiles WHERE profiles.id = (SELECT auth.uid()))`
const ownThreeArms = `((submitted_by = (SELECT auth.uid()))
  OR (sa_id IN (SELECT e.id FROM employees e WHERE ((e.user_id = (SELECT auth.uid())) OR ((SELECT auth.uid()) = ANY (e.linked_user_ids)))))
  OR (${roles} && ARRAY['admin'::text, 'supervisor'::text]))`
const adminOnly = `(${roles} @> ARRAY['admin'::text])`

// Verbatim shape of prod pg_policies, 2026-10-05 (before this migration).
const livePolicies = PS.map((t) => `
CREATE POLICY "${t}: sa insert" ON ${t} FOR INSERT TO public
  WITH CHECK ((submitted_by = (SELECT auth.uid())));
CREATE POLICY "${t}: read own or higher" ON ${t} FOR SELECT TO public
  USING (${ownThreeArms});
CREATE POLICY "${t}: admin update" ON ${t} FOR UPDATE TO authenticated
  USING ((SELECT is_active_user()) AND ${adminOnly})
  WITH CHECK ((SELECT is_active_user()) AND ${adminOnly});
CREATE POLICY "${t}: owner update" ON ${t} FOR UPDATE TO authenticated
  USING ((SELECT is_active_user()) AND (submitted_by = (SELECT auth.uid())) AND (deleted_at IS NULL))
  WITH CHECK ((SELECT is_active_user()) AND (submitted_by = (SELECT auth.uid())) AND (deleted_at IS NULL));
`).join('') + `
CREATE POLICY inspection_share_tokens_admin_all ON ${TOKENS} FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM profiles WHERE profiles.id = (SELECT auth.uid()) AND profiles.roles @> ARRAY['admin'::text]))
  WITH CHECK (EXISTS (SELECT 1 FROM profiles WHERE profiles.id = (SELECT auth.uid()) AND profiles.roles @> ARRAY['admin'::text]));
`

// Five rows per PS table:
//   r1 submitted_by ACTIVE_SA   sa_id EMP_ACTIVE
//   r2 submitted_by INACTIVE_SA sa_id EMP_INACTIVE
//   r3 submitted_by OTHER_SA    sa_id EMP_OTHER
//   r4 submitted_by OTHER_SA    sa_id EMP_INACTIVE   (reached by the inactive SA only through sa_id)
//   r5 submitted_by OTHER_SA    sa_id EMP_LINKED     (reached by the active linked SA through sa_id)
const fixture = `
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid $$;
GRANT USAGE ON SCHEMA auth TO authenticated, anon;
CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[], status text NOT NULL DEFAULT 'active');
CREATE TABLE public.employees (id uuid PRIMARY KEY, user_id uuid, linked_user_ids uuid[]);
-- Faithful to 20260604140001: SECURITY DEFINER, pinned search_path, no PUBLIC/anon EXECUTE.
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
  AS $$ SELECT EXISTS (SELECT 1 FROM public.profiles WHERE id = (SELECT auth.uid()) AND status = 'active') $$;
REVOKE EXECUTE ON FUNCTION public.is_active_user() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_active_user() TO authenticated;
INSERT INTO public.profiles (id, roles, status) VALUES
  ('${id(ACTIVE_SA)}', ARRAY['sa'], 'active'),
  ('${id(INACTIVE_SA)}', ARRAY['sa'], 'inactive'),
  ('${id(OTHER_SA)}', ARRAY['sa'], 'active'),
  ('${id(INACTIVE_SUP)}', ARRAY['supervisor'], 'inactive'),
  ('${id(ADMIN)}', ARRAY['admin'], 'active'),
  ('${id(INACTIVE_ADMIN)}', ARRAY['admin'], 'inactive'),
  ('${id(ACTIVE_SUP)}', ARRAY['supervisor'], 'active'),
  ('${id(LINKED_SA)}', ARRAY['sa'], 'active');
INSERT INTO public.employees VALUES
  ('${id(EMP_ACTIVE)}', '${id(ACTIVE_SA)}', ARRAY[]::uuid[]),
  ('${id(EMP_INACTIVE)}', '${id(INACTIVE_SA)}', ARRAY[]::uuid[]),
  ('${id(EMP_OTHER)}', '${id(OTHER_SA)}', ARRAY[]::uuid[]),
  ('${id(EMP_LINKED)}', NULL, ARRAY['${id(LINKED_SA)}'::uuid]);
${PS.map((t, i) => `
CREATE TABLE public.${t} (id uuid PRIMARY KEY, sa_id uuid, submitted_by uuid, deleted_at timestamptz);
INSERT INTO public.${t} VALUES
  ('${id(1000 + i * 10 + 1)}', '${id(EMP_ACTIVE)}',   '${id(ACTIVE_SA)}',   NULL),
  ('${id(1000 + i * 10 + 2)}', '${id(EMP_INACTIVE)}', '${id(INACTIVE_SA)}', NULL),
  ('${id(1000 + i * 10 + 3)}', '${id(EMP_OTHER)}',    '${id(OTHER_SA)}',    NULL),
  ('${id(1000 + i * 10 + 4)}', '${id(EMP_INACTIVE)}', '${id(OTHER_SA)}',    NULL),
  ('${id(1000 + i * 10 + 5)}', '${id(EMP_LINKED)}',   '${id(OTHER_SA)}',    NULL);
ALTER TABLE public.${t} ENABLE ROW LEVEL SECURITY;`).join('')}
CREATE TABLE public.${TOKENS} (
  token text PRIMARY KEY, resource_kind text NOT NULL, resource_id uuid NOT NULL,
  expires_at timestamptz NOT NULL, created_by uuid);
INSERT INTO public.${TOKENS} VALUES
  ('tok-1', 'ps_sp', '${id(1001)}', now() + interval '1 day', '${id(ADMIN)}'),
  ('tok-2', 'ps_det', '${id(1011)}', now() + interval '1 day', '${id(ADMIN)}');
ALTER TABLE public.${TOKENS} ENABLE ROW LEVEL SECURITY;
${livePolicies}
GRANT SELECT ON public.profiles, public.employees TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON ${PS.map((t) => `public.${t}`).join(', ')}, public.${TOKENS} TO authenticated;
-- anon holds NOTHING on these relations on prod (20260910200000; REVOKE ALL FROM anon at creation for tokens).
`

const as = (uid) =>
  `RESET ROLE; SET ROLE authenticated; SELECT set_config('request.jwt.claims', '{"sub":"${id(uid)}","role":"authenticated"}', false);`
const asAnon = `RESET ROLE; SET ROLE anon; SELECT set_config('request.jwt.claims', '{"role":"anon"}', false);`
const count = (sql, n, label) =>
  `DO $t$ DECLARE c int; BEGIN SELECT count(*) INTO c FROM (${sql}) q; IF c <> ${n} THEN RAISE EXCEPTION '${label}: expected ${n}, got %', c; END IF; END $t$;`
// Write arms assert the row count, so an RLS filter can never pass silently.
const rows = (sql, n, label) =>
  `DO $t$ DECLARE c int; BEGIN ${sql}; GET DIAGNOSTICS c = ROW_COUNT; IF c <> ${n} THEN RAISE EXCEPTION '${label}: expected ${n} row(s), got %', c; END IF; END $t$;`

const ins = (t, by, sa, n = 90) =>
  `INSERT INTO ${t} (id, sa_id, submitted_by) VALUES ('${id(2000 + n)}', '${id(sa)}', '${id(by)}')`
const seen = (t, n, label) => count(`SELECT 1 FROM ${t}`, n, `${label} ${t}`)
const RLS = 'new row violates row-level security policy'
const tokIns = (by) =>
  `INSERT INTO ${TOKENS} (token, resource_kind, resource_id, expires_at, created_by) VALUES ('tok-new', 'ps_sp', '${id(1001)}', now() + interval '1 day', '${id(by)}')`

const seenAll = (uid, expected, label) => as(uid) + PS.map((t) => seen(t, expected, label)).join('\n')

export default {
  fixture,
  payloadFrom: {
    file: 'supabase/migrations/20261006090000_planet_sports_inspection_active_user.sql',
    from: '-- BEGIN POLICIES',
    to: '-- END VERIFY',
  },
  arms: [
    // ── Fixture faithfulness: the live policies reproduce the hole. ──
    ...PS.map((t) => ({
      name: `pre-fix: an INACTIVE SA can insert ${t}`, payload: 'SELECT 1;',
      check: as(INACTIVE_SA) + rows(ins(t, INACTIVE_SA, EMP_INACTIVE), 1, 'inactive insert'), expect: 'pass',
    })),
    { name: 'pre-fix: an INACTIVE SA reads its own rows (incl. via sa_id) on both PS tables', payload: 'SELECT 1;',
      check: seenAll(INACTIVE_SA, 2, 'inactive SA'), expect: 'pass' },
    { name: 'pre-fix: an INACTIVE supervisor reads every row', payload: 'SELECT 1;',
      check: seenAll(INACTIVE_SUP, 5, 'inactive sup'), expect: 'pass' },
    { name: 'pre-fix: an INACTIVE admin reads every row and every share token', payload: 'SELECT 1;',
      check: seenAll(INACTIVE_ADMIN, 5, 'inactive admin') + count(`SELECT 1 FROM ${TOKENS}`, 2, 'inactive admin tokens'), expect: 'pass' },
    { name: 'pre-fix: policies on the two PS tables are TO public (catalog)', payload: 'SELECT 1;',
      check: count(`SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = ANY (ARRAY['${PS.join("','")}']) AND policyname LIKE '%: sa insert' AND roles::text = '{public}'`, 2, 'pre-fix catalog'),
      expect: 'pass' },

    // ── Active SA: unchanged behaviour. ──
    ...PS.map((t) => ({
      name: `active SA inserts and reads its own ${t} row`,
      check: as(ACTIVE_SA) + rows(ins(t, ACTIVE_SA, EMP_ACTIVE), 1, 'active insert')
        + count(`SELECT 1 FROM ${t} WHERE id = '${id(2090)}'`, 1, 'active reads inserted') + seen(t, 2, 'active SA'),
      expect: 'pass',
    })),
    { name: 'active SA sees only its own rows', check: seenAll(ACTIVE_SA, 1, 'active SA'), expect: 'pass' },
    { name: 'active SA cannot insert a row for someone else', check: as(ACTIVE_SA) + ins(PS[0], OTHER_SA, EMP_OTHER), expectError: RLS },
    { name: 'active linked login reads the row reached through sa_id', check: seenAll(LINKED_SA, 1, 'linked'), expect: 'pass' },
    { name: "active other SA sees its own and its employee's rows (3)", check: seenAll(OTHER_SA, 3, 'other SA'), expect: 'pass' },

    // ── Inactive SA: refused / blind. ──
    ...PS.map((t) => ({
      name: `inactive SA INSERT on ${t} is refused`,
      check: as(INACTIVE_SA) + ins(t, INACTIVE_SA, EMP_INACTIVE), expectError: RLS,
    })),
    ...PS.map((t) => ({
      name: `inactive SA reads 0 rows of ${t} (own row AND the sa_id-reached row)`,
      check: as(INACTIVE_SA) + seen(t, 0, 'inactive SA'), expect: 'pass',
    })),

    // ── Elevated accounts. ──
    { name: 'inactive supervisor reads 0 rows', check: seenAll(INACTIVE_SUP, 0, 'inactive sup'), expect: 'pass' },
    { name: 'inactive admin reads 0 rows', check: seenAll(INACTIVE_ADMIN, 0, 'inactive admin'), expect: 'pass' },
    { name: 'active supervisor still reads every row', check: seenAll(ACTIVE_SUP, 5, 'active sup'), expect: 'pass' },
    { name: 'active admin still reads every row', check: seenAll(ADMIN, 5, 'active admin'), expect: 'pass' },
    { name: 'inactive admin INSERT is refused', check: as(INACTIVE_ADMIN) + ins(PS[1], INACTIVE_ADMIN, EMP_INACTIVE), expectError: RLS },

    // ── Existing UPDATE policies are untouched (still active-only). ──
    { name: 'active owner can still update its own row (owner update untouched)',
      check: as(ACTIVE_SA) + rows(`UPDATE ${PS[0]} SET sa_id = sa_id WHERE id = '${id(1001)}'`, 1, 'owner update'), expect: 'pass' },
    { name: 'inactive owner still cannot update (0 rows)',
      check: as(INACTIVE_SA) + rows(`UPDATE ${PS[0]} SET sa_id = sa_id WHERE id = '${id(1002)}'`, 0, 'inactive update'), expect: 'pass' },

    // ── inspection_share_tokens. ──
    { name: 'active admin reads, inserts, updates and deletes share tokens',
      check: as(ADMIN) + count(`SELECT 1 FROM ${TOKENS}`, 2, 'admin tokens')
        + rows(tokIns(ADMIN), 1, 'admin token insert')
        + rows(`UPDATE ${TOKENS} SET resource_kind = resource_kind WHERE token = 'tok-new'`, 1, 'admin token update')
        + rows(`DELETE FROM ${TOKENS} WHERE token = 'tok-new'`, 1, 'admin token delete'),
      expect: 'pass' },
    { name: 'inactive admin reads 0 share tokens', check: as(INACTIVE_ADMIN) + count(`SELECT 1 FROM ${TOKENS}`, 0, 'inactive admin tokens'), expect: 'pass' },
    { name: 'inactive admin share-token INSERT is refused', check: as(INACTIVE_ADMIN) + tokIns(INACTIVE_ADMIN), expectError: RLS },
    { name: 'inactive admin cannot update or delete share tokens (0 rows)',
      check: as(INACTIVE_ADMIN) + rows(`UPDATE ${TOKENS} SET resource_kind = resource_kind`, 0, 'inactive token update')
        + rows(`DELETE FROM ${TOKENS}`, 0, 'inactive token delete'), expect: 'pass' },
    { name: 'a non-admin active user reads 0 share tokens', check: as(ACTIVE_SUP) + count(`SELECT 1 FROM ${TOKENS}`, 0, 'supervisor tokens'), expect: 'pass' },

    // ── anon: nothing. ──
    { name: 'anon: permission denied on a PS table (prod grants — anon holds nothing)',
      check: asAnon + seen(PS[0], 0, 'anon'), expectError: 'permission denied for table' },
    { name: 'anon: permission denied on share tokens (prod grants)',
      check: asAnon + count(`SELECT 1 FROM ${TOKENS}`, 0, 'anon tokens'), expectError: 'permission denied for table' },
    { name: 'anon with a grant re-added still reads 0 rows and cannot insert',
      inject: `GRANT SELECT, INSERT ON ${PS.map((t) => `public.${t}`).join(', ')}, public.${TOKENS} TO anon;`,
      check: asAnon + PS.map((t) => seen(t, 0, 'anon')).join('\n') + count(`SELECT 1 FROM ${TOKENS}`, 0, 'anon tokens'), expect: 'pass' },
    { name: 'anon with a grant re-added: INSERT is refused',
      inject: `GRANT SELECT, INSERT ON ${PS.map((t) => `public.${t}`).join(', ')} TO anon;`,
      check: asAnon + ins(PS[0], ACTIVE_SA, EMP_ACTIVE), expectError: RLS },

    // ── Catalog: roles + is_active_user on every policy of the three tables. ──
    { name: 'catalog: every PS / share-token policy is {authenticated} and mentions is_active_user()',
      check: `DO $t$ DECLARE bad text; n int; BEGIN
        SELECT count(*) INTO n FROM pg_policies WHERE schemaname = 'public'
          AND tablename = ANY (ARRAY['${PS.join("','")}', '${TOKENS}']);
        IF n < 9 THEN RAISE EXCEPTION 'catalog floor: expected >= 9 policies, found %', n; END IF;
        SELECT string_agg(tablename || ' / ' || policyname || ' [' || roles::text || ']', E'\\n  - ') INTO bad
        FROM pg_policies WHERE schemaname = 'public'
          AND tablename = ANY (ARRAY['${PS.join("','")}', '${TOKENS}'])
          AND (roles::text <> '{authenticated}'
               OR (coalesce(qual, '') NOT LIKE '%is_active_user%' AND coalesce(with_check, '') NOT LIKE '%is_active_user%'));
        IF bad IS NOT NULL THEN RAISE EXCEPTION E'catalog: policies not authenticated-only + is_active_user:\\n  - %', bad; END IF;
      END $t$;`,
      expect: 'pass' },
    { name: 'catalog: the two PS "sa insert" policies are FOR INSERT with a WITH CHECK that mentions is_active_user()',
      check: count(`SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = ANY (ARRAY['${PS.join("','")}'])
        AND policyname LIKE '%: sa insert' AND cmd = 'INSERT' AND roles::text = '{authenticated}' AND with_check LIKE '%is_active_user%'`, 2, 'sa insert catalog'),
      expect: 'pass' },
    { name: 'catalog: share-token policy has is_active_user() in BOTH USING and WITH CHECK',
      check: count(`SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = '${TOKENS}'
        AND cmd = 'ALL' AND qual LIKE '%is_active_user%' AND with_check LIKE '%is_active_user%'`, 1, 'token catalog'),
      expect: 'pass' },

    // ── The migration's own postcondition has teeth (setup runs BEFORE the payload). ──
    { name: 'postcondition: a stray TO public policy on a PS table fails the apply',
      setup: `CREATE POLICY "stray" ON ${PS[1]} FOR DELETE TO public USING ((SELECT is_active_user()));`,
      expectError: '1 postcondition(s) failed' },
    { name: 'postcondition: a stray authenticated policy without is_active_user() fails the apply',
      setup: `CREATE POLICY "stray" ON ${TOKENS} FOR DELETE TO authenticated USING (true);`,
      expectError: '1 postcondition(s) failed' },
    { name: 'postcondition: revoking EXECUTE on is_active_user() from authenticated fails the apply',
      setup: 'REVOKE EXECUTE ON FUNCTION public.is_active_user() FROM authenticated;',
      expectError: 'cannot EXECUTE public.is_active_user()' },
  ],
}
