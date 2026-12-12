// scripts/sql-arms/20261020100101-sa-soundoffs-revoke-session-writes.mjs
// SA sound-off guards, migration D-b (plan docs/superpowers/plans/2026-10-19-sa-soundoff-guards-plan.md rev 4, "Migration D-b"):
// REVOKE UPDATE, DELETE ON public.sa_soundoffs FROM authenticated (anon too); the UPDATE / DELETE policies stay (inert).
// The world is the D-a world (the writes spec's fixture + the whole migration D-a: freeze trigger, insert trigger, locked functions) with RLS
// ENABLED and the four live policies of sa_soundoffs (docs/rls/policies.snapshot.json), so the old session-client write is the real old path.
// Proves: (1) FIXTURE FAITHFUL - before D-b a session client UPDATEs / DELETEs its own row under the old policies (1 row), an admin any row,
// another SA none; (2) after D-b: authenticated UPDATE and DELETE are refused with 42501 "permission denied for table sa_soundoffs" for the
// SA, another SA, an admin-tier login, and anon, with nothing written; INSERT (own record) and SELECT (own rows only) still work;
// service_role keeps its grants and the D-a locked functions (edit, trash-own) still work; an RI cascade (employee delete) still removes the
// SA's rows; (3) ROLLBACK RECOVERY: GRANT UPDATE, DELETE back => the old behaviour returns exactly (own row 1 row, admin 1 row, another SA 0
// rows, i.e. the kept policies still govern); (4) CONTROLS: skipping the REVOKE, revoking only UPDATE, revoking only DELETE, or forgetting
// anon turns the named arm red; (5) catalog + the migration's postcondition bites (UPDATE / DELETE granted back, SELECT / INSERT lost, anon
// holding UPDATE, a policy dropped); (6) idempotent.
// NOT proved here: PostgREST; the rehearsal smokes under scripts/rehearsal run the same checks as real roles on a full-schema replay.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import writesSpec from './20261020100001-sa-soundoff-guards-writes.mjs'
import { kit } from './20261010100100-sa-soundoff-corrections-rpcs.mjs'
import { slice, id, asService, asAuth, asPostgres, assert } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20261020100101_sa_soundoffs_revoke_session_writes.sql'
const payload = slice(MIG, '-- BEGIN SA SOUNDOFFS REVOKE', '-- END SA SOUNDOFFS REVOKE')
const iPost = payload.indexOf('DO $post$')
if (iPost < 0 || !payload.includes('$post$;')) throw new Error('postcondition block not found in the payload')
const post = payload.slice(iPost, payload.lastIndexOf('-- END SA SOUNDOFFS REVOKE'))
const revokeOnly = payload.slice(0, iPost)   // the controls skip the postcondition so the ARM (not the postcondition) is what goes red

const REVOKE = 'REVOKE UPDATE, DELETE ON public.sa_soundoffs FROM authenticated, anon;'
if (!revokeOnly.includes(REVOKE)) throw new Error('REVOKE statement not found in the migration payload')
const mutate = (to, label) => {
  const out = revokeOnly.replace(REVOKE, to)
  if (out === revokeOnly) throw new Error(`control ${label} did not change the payload`)
  return out
}
const noRevoke = mutate('-- REVOKE skipped for the control arm', 'noRevoke')
const onlyUpdate = mutate('REVOKE UPDATE ON public.sa_soundoffs FROM authenticated, anon;', 'onlyUpdate')
const onlyDelete = mutate('REVOKE DELETE ON public.sa_soundoffs FROM authenticated, anon;', 'onlyDelete')
const noAnon = mutate('REVOKE UPDATE, DELETE ON public.sa_soundoffs FROM authenticated;', 'noAnon')

const { U, E, insSo } = kit
const TBL = 'public.sa_soundoffs'
const S = { OWN: 801, OWN2: 802, OTHER: 803, CASC: 804, FN: 805, FN2: 806 }
const EC = 190   // an employee used only for the RI cascade arm

const fixture = `${writesSpec.fixture}
${writesSpec.payload}
INSERT INTO public.employees VALUES ('${id(EC)}', NULL, ARRAY[]::uuid[]);
GRANT ALL ON ${TBL} TO service_role;
GRANT SELECT ON public.profiles TO authenticated;   -- the live profiles policies let a user read the rows the sa_soundoffs policies subquery
-- RLS as live (docs/rls/policies.snapshot.json): the four policies; the UPDATE / DELETE ones are the "submitter or admin" shapes.
ALTER TABLE ${TBL} ENABLE ROW LEVEL SECURITY;
CREATE POLICY "sa_soundoffs: read own or admin" ON ${TBL} FOR SELECT TO authenticated
  USING ((SELECT is_active_user()) AND (submitted_by = (SELECT auth.uid())
    OR sa_id IN (SELECT e.id FROM public.employees e WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
    OR (SELECT roles FROM public.profiles WHERE id = (SELECT auth.uid())) && ARRAY['admin', 'supervisor']));
CREATE POLICY "sa_soundoffs: sa insert" ON ${TBL} FOR INSERT TO authenticated
  WITH CHECK ((SELECT is_active_user()) AND submitted_by = (SELECT auth.uid())
    AND sa_id IN (SELECT e.id FROM public.employees e WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids)));
CREATE POLICY "sa_soundoffs: submitter or admin update" ON ${TBL} FOR UPDATE TO authenticated
  USING ((SELECT is_active_user()) AND (submitted_by = (SELECT auth.uid()) OR (SELECT roles FROM public.profiles WHERE id = (SELECT auth.uid())) @> ARRAY['admin']))
  WITH CHECK ((SELECT is_active_user()) AND (submitted_by = (SELECT auth.uid()) OR (SELECT roles FROM public.profiles WHERE id = (SELECT auth.uid())) @> ARRAY['admin']));
CREATE POLICY "sa_soundoffs: submitter or admin delete" ON ${TBL} FOR DELETE TO authenticated
  USING ((SELECT is_active_user()) AND (submitted_by = (SELECT auth.uid()) OR (SELECT roles FROM public.profiles WHERE id = (SELECT auth.uid())) @> ARRAY['admin']));
-- Unsettled rows (no DMC at all): two of the SA's, one of another SA, one on the cascade employee, two for the locked functions.
${insSo(S.OWN, E.SA, U.SA, 'start', '2026-05-20T00:00:00Z')}
${insSo(S.OWN2, E.SA, U.SA, 'day_off', '2026-05-22T00:00:00Z', null)}
${insSo(S.OTHER, E.OTHER, U.OTHER_SA, 'start', '2026-05-20T00:00:00Z')}
${insSo(S.CASC, EC, U.SA, 'start', '2026-05-20T00:00:00Z')}
${insSo(S.FN, E.SA, U.SA, 'start', '2026-05-24T00:00:00Z')}
`

// ---- SQL helpers -----------------------------------------------------------------------------------------------
const sess = (who) => (who === 'anon' ? `RESET ROLE; SET ROLE anon; SELECT set_config('request.jwt.claims', '{"role":"anon"}', false);` : asAuth(who))
const upd = (n) => `UPDATE ${TBL} SET cities = ARRAY['Makati'] WHERE id = '${id(n)}'`
const del = (n) => `DELETE FROM ${TBL} WHERE id = '${id(n)}'`
// the statement must affect exactly `want` rows (a silent 0-row result must not pass a "works" arm; 0 is the RLS-filtered result)
const rowsOf = (who, stmt, want, label) => `${sess(who)}
  DO $t$ DECLARE n int; BEGIN ${stmt}; GET DIAGNOSTICS n = ROW_COUNT; IF n <> ${want} THEN RAISE EXCEPTION '${label}: expected ${want} row(s), got %', n; END IF; END $t$;
  ${asPostgres}`
// REFUSED by the privilege check: 42501 "permission denied for table sa_soundoffs" (not an RLS error, not a silent 0 rows)
const WANT_DENIED = 'the write was not refused'
const denied = (who, stmt) => `${sess(who)}
  DO $x$ BEGIN ${stmt}; RAISE EXCEPTION '${WANT_DENIED}';
  EXCEPTION WHEN insufficient_privilege THEN IF SQLERRM <> 'permission denied for table sa_soundoffs' THEN RAISE; END IF; END $x$;
  ${asPostgres}`
const stillThere = (...ns) => assert(`(SELECT count(*) FROM ${TBL} WHERE id IN (${ns.map((n) => `'${id(n)}'`).join(', ')})) = ${ns.length}`, 'a row was deleted')
const citiesOf = (n) => `(SELECT cities FROM ${TBL} WHERE id = '${id(n)}')`
const untouched = (n) => assert(`${citiesOf(n)} = '{}'::text[]`, 'a row was updated')

const privs = (role) => `(SELECT coalesce(array_agg(x.privilege_type::text ORDER BY x.privilege_type::text), ARRAY[]::text[]) FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) x
                  WHERE c.oid = '${TBL}'::regclass AND x.grantee = '${role}'::regrole::oid)`

// locked-function calls (service_role), as in the D-a writes spec
const tsOf = (...ns) => `ARRAY(SELECT s.submitted_at FROM ${TBL} s WHERE s.id IN (${ns.map((n) => `'${id(n)}'`).join(', ')}))`
const fpOf = (sa, ...ns) => `public.sa_soundoff_fingerprint('${id(sa)}', ${tsOf(...ns)})`
const verOf = (n) => `(SELECT public.sa_soundoff_edit_version(s) FROM ${TBL} s WHERE s.id = '${id(n)}')`
const editCall = `public.edit_sa_soundoff_guarded('${id(U.SA)}', '${id(S.FN)}', ${verOf(S.FN)}, ${fpOf(E.SA, S.FN)}, ${tsOf(S.FN)}, 'on_duty', 'start', 'NS', ARRAY['Pasig']::text[])`
const trashCall = `public.trash_own_sa_soundoffs_guarded('${id(U.SA)}', '${id(E.SA)}', ARRAY['${id(S.FN)}']::uuid[], ${fpOf(E.SA, S.FN)}, ${tsOf(S.FN)})`
const viaService = (k, call) => `${asService} INSERT INTO public.arm_results SELECT '${k}', ${call}; ${asPostgres}`
const statusIs = (k, want) => assert(`(SELECT v->>'status' FROM public.arm_results WHERE k = '${k}') = '${want}'`, `${k}: expected status ${want}`)

export default {
  fixture,
  payload,
  arms: [
    // ===== fixture faithful =======================================================================================
    {
      name: 'fixture faithful: BEFORE D-b the session client writes under the old policies - own UPDATE / DELETE affect 1 row, an admin 1 row, another SA 0 rows - and authenticated holds UPDATE + DELETE',
      payload: '',
      check: `${assert(`has_table_privilege('authenticated', '${TBL}', 'UPDATE') AND has_table_privilege('authenticated', '${TBL}', 'DELETE')`, 'the fixture lacks the old grants')}
        ${rowsOf(U.SA, upd(S.OWN), 1, 'own UPDATE')} ${rowsOf(U.OTHER_SA, upd(S.OWN2), 0, 'other-SA UPDATE')} ${rowsOf(U.ADMIN, upd(S.OTHER), 1, 'admin UPDATE')}
        ${rowsOf(U.SA, del(S.OWN2), 1, 'own DELETE')} ${rowsOf(U.OTHER_SA, del(S.OWN), 0, 'other-SA DELETE')} ${rowsOf(U.ADMIN, del(S.OTHER), 1, 'admin DELETE')}`,
      expect: 'pass',
    },

    // ===== after D-b: session UPDATE / DELETE refused ===========================================================
    { name: 'authenticated (the SA, its OWN row) UPDATE -> 42501 permission denied, nothing written', check: `${denied(U.SA, upd(S.OWN))} ${untouched(S.OWN)}`, expect: 'pass' },
    { name: 'authenticated (the SA, its OWN row) DELETE -> 42501 permission denied, the row is still there', check: `${denied(U.SA, del(S.OWN2))} ${stillThere(S.OWN2)}`, expect: 'pass' },
    { name: 'authenticated (another SA) UPDATE and DELETE -> 42501 (the privilege, not a silent RLS 0 rows)', check: `${denied(U.OTHER_SA, upd(S.OWN))} ${denied(U.OTHER_SA, del(S.OWN))} ${untouched(S.OWN)} ${stillThere(S.OWN)}`, expect: 'pass' },
    { name: 'authenticated (an admin-tier login, whose old policy admitted any row) UPDATE and DELETE -> 42501', check: `${denied(U.ADMIN, upd(S.OTHER))} ${denied(U.ADMIN, del(S.OTHER))} ${untouched(S.OTHER)} ${stillThere(S.OTHER)}`, expect: 'pass' },
    {
      name: 'the retag shape (UPDATE of type / shift / submitted_at, the columns the freeze trigger watches) and a soft-delete UPDATE are refused too',
      check: `${denied(U.SA, `UPDATE ${TBL} SET type = 'end' WHERE id = '${id(S.OWN)}'`)} ${denied(U.SA, `UPDATE ${TBL} SET deleted_at = now(), deleted_by = '${id(U.SA)}' WHERE id = '${id(S.OWN)}'`)}
        ${assert(`(SELECT type = 'start' AND deleted_at IS NULL FROM ${TBL} WHERE id = '${id(S.OWN)}')`, 'the row changed')}`,
      expect: 'pass',
    },
    {
      name: 'anon cannot UPDATE or DELETE (even when the fixture first GRANTs it, as an unclean database might)',
      setup: `GRANT SELECT, UPDATE, DELETE ON ${TBL} TO anon;`,
      check: `${denied('anon', upd(S.OWN))} ${denied('anon', del(S.OWN))} ${stillThere(S.OWN)}`,
      expect: 'pass',
    },

    // ===== INSERT / SELECT / service_role untouched ===============================================================
    {
      name: 'INSERT (own record) still works for the SA; SELECT still returns the SA\'s own rows (the live read policy also admits the supervisor role, so no hidden-rows claim)',
      check: `${sess(U.SA)}
        DO $t$ DECLARE n int; n0 int; BEGIN
          SELECT count(*) INTO n0 FROM ${TBL} WHERE sa_id = '${id(E.SA)}';
          INSERT INTO ${TBL} (sa_id, submitted_by, status, type, shift, submitted_at) VALUES ('${id(E.SA)}', '${id(U.SA)}', 'on_duty', 'end', 'DS', timestamptz '2026-05-20T10:00:00Z');
          GET DIAGNOSTICS n = ROW_COUNT; IF n <> 1 THEN RAISE EXCEPTION 'insert: expected 1 row, got %', n; END IF;
          SELECT count(*) INTO n FROM ${TBL} WHERE sa_id = '${id(E.SA)}'; IF n <> n0 + 1 OR n0 < 1 THEN RAISE EXCEPTION 'select own: expected % rows, got %', n0 + 1, n; END IF;
        END $t$; ${asPostgres}`,
      expect: 'pass',
    },
    {
      name: 'INSERT into ANOTHER SA\'s record is still refused by the unchanged insert policy (row-level security, not the privilege)',
      check: `${sess(U.SA)}
        DO $x$ BEGIN
          INSERT INTO ${TBL} (sa_id, submitted_by, status, type, shift, submitted_at) VALUES ('${id(E.OTHER)}', '${id(U.SA)}', 'on_duty', 'start', 'DS', timestamptz '2026-05-25T00:00:00Z');
          RAISE EXCEPTION 'the insert was not refused';
        EXCEPTION WHEN insufficient_privilege THEN IF SQLERRM NOT LIKE '%new row violates row-level security policy%' THEN RAISE; END IF; END $x$; ${asPostgres}`,
      expect: 'pass',
    },
    {
      name: 'service_role keeps its grants and writes directly (cities-only UPDATE: 1 row); the D-a locked functions still work as service_role (edit -> edited, trash-own -> trashed)',
      check: `${assert(`${privs('service_role')} @> ARRAY['DELETE', 'INSERT', 'SELECT', 'UPDATE']`, 'service_role lost a grant')}
        ${asService} DO $t$ DECLARE n int; BEGIN ${upd(S.OWN)}; GET DIAGNOSTICS n = ROW_COUNT; IF n <> 1 THEN RAISE EXCEPTION 'service_role update: got %', n; END IF; END $t$; ${asPostgres}
        ${assert(`${citiesOf(S.OWN)} = ARRAY['Makati']`, 'the service_role UPDATE was not stored')}
        ${viaService('e', editCall)} ${statusIs('e', 'edited')}
        ${assert(`(SELECT shift = 'NS' AND cities = ARRAY['Pasig'] FROM ${TBL} WHERE id = '${id(S.FN)}')`, 'the locked edit was not stored')}
        ${viaService('t', trashCall)} ${statusIs('t', 'trashed')}
        ${assert(`(SELECT deleted_at IS NOT NULL FROM ${TBL} WHERE id = '${id(S.FN)}')`, 'the locked Trash was not stored')}`,
      expect: 'pass',
    },
    {
      name: 'an RI cascade still works: deleting an employee removes its sound-offs (the cascade runs as the table owner, not as a session role)',
      check: `DELETE FROM public.employees WHERE id = '${id(EC)}';
        ${assert(`(SELECT count(*) FROM ${TBL} WHERE sa_id = '${id(EC)}') = 0`, 'the cascade left the employee sound-offs behind')}`,
      expect: 'pass',
    },

    // ===== rollback recovery: the owner-run GRANT restores the old behaviour exactly ================================
    {
      name: 'ROLLBACK RECOVERY: GRANT UPDATE, DELETE back to authenticated => the old behaviour returns (own UPDATE / DELETE 1 row, admin 1 row, another SA 0 rows: the kept policies govern again)',
      inject: `GRANT UPDATE, DELETE ON ${TBL} TO authenticated;`,
      check: `${rowsOf(U.SA, upd(S.OWN), 1, 'own UPDATE')} ${rowsOf(U.OTHER_SA, upd(S.OWN2), 0, 'other-SA UPDATE')} ${rowsOf(U.ADMIN, upd(S.OTHER), 1, 'admin UPDATE')}
        ${rowsOf(U.SA, del(S.OWN2), 1, 'own DELETE')} ${rowsOf(U.OTHER_SA, del(S.OWN), 0, 'other-SA DELETE')} ${rowsOf(U.ADMIN, del(S.OTHER), 1, 'admin DELETE')}
        ${assert(`${privs('authenticated')} = ARRAY['DELETE', 'INSERT', 'SELECT', 'UPDATE']`, 'the grant-back did not restore the pre-D-b privilege set')}`,
      expect: 'pass',
    },

    // ===== controls: each deny arm must be able to go red ========================================================
    { name: 'CONTROL: the REVOKE skipped -> the UPDATE deny arm goes red', payload: noRevoke, check: denied(U.SA, upd(S.OWN)), expectError: WANT_DENIED },
    { name: 'CONTROL: the REVOKE skipped -> the DELETE deny arm goes red', payload: noRevoke, check: denied(U.SA, del(S.OWN2)), expectError: WANT_DENIED },
    { name: 'CONTROL: only UPDATE revoked -> the DELETE deny arm goes red', payload: onlyUpdate, check: denied(U.SA, del(S.OWN2)), expectError: WANT_DENIED },
    { name: 'CONTROL: only DELETE revoked -> the UPDATE deny arm goes red', payload: onlyDelete, check: denied(U.SA, upd(S.OWN)), expectError: WANT_DENIED },
    {
      name: 'CONTROL: anon forgotten in the REVOKE (anon holds UPDATE, DELETE) -> the anon deny arm goes red',
      payload: noAnon,
      setup: `GRANT SELECT, UPDATE, DELETE ON ${TBL} TO anon;`,
      check: denied('anon', upd(S.OWN)),
      expectError: WANT_DENIED,
    },

    // ===== catalog ==============================================================================================
    {
      name: 'catalog: authenticated holds exactly SELECT + INSERT, anon nothing, service_role everything it had; all four policies are kept (UPDATE and DELETE inert)',
      check: `${assert(`${privs('authenticated')} = ARRAY['INSERT', 'SELECT']`, 'authenticated privileges wrong')}
        ${assert(`${privs('anon')} = ARRAY[]::text[]`, 'anon holds a privilege')}
        ${assert(`(SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sa_soundoffs') = 4`, 'policy count changed')}
        ${assert(`EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'sa_soundoffs' AND policyname = 'sa_soundoffs: submitter or admin update' AND cmd = 'UPDATE')
          AND EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'sa_soundoffs' AND policyname = 'sa_soundoffs: submitter or admin delete' AND cmd = 'DELETE')`, 'an UPDATE / DELETE policy is gone')}`,
      expect: 'pass',
    },
    ...[
      ['UPDATE was granted back to authenticated', `GRANT UPDATE ON ${TBL} TO authenticated;`, 'sa_soundoffs: authenticated still holds UPDATE'],
      ['DELETE was granted back to authenticated', `GRANT DELETE ON ${TBL} TO authenticated;`, 'sa_soundoffs: authenticated still holds DELETE'],
      ['SELECT was lost', `REVOKE SELECT ON ${TBL} FROM authenticated;`, 'sa_soundoffs: authenticated lost SELECT'],
      ['INSERT was lost', `REVOKE INSERT ON ${TBL} FROM authenticated;`, 'sa_soundoffs: authenticated lost INSERT'],
      ['anon holds UPDATE', `GRANT UPDATE ON ${TBL} TO anon;`, 'sa_soundoffs: anon holds UPDATE or DELETE'],
      ['anon holds DELETE', `GRANT DELETE ON ${TBL} TO anon;`, 'sa_soundoffs: anon holds UPDATE or DELETE'],
      ['the UPDATE policy is dropped', `DROP POLICY "sa_soundoffs: submitter or admin update" ON ${TBL};`, 'expected the UPDATE and DELETE policies to be kept'],
      ['the DELETE policy is dropped', `DROP POLICY "sa_soundoffs: submitter or admin delete" ON ${TBL};`, 'expected the UPDATE and DELETE policies to be kept'],
    ].map(([what, perturb, want]) => ({
      name: `postcondition bites: ${what} -> re-running the migration's final DO block fails`,
      inject: perturb,
      check: post,
      expectError: want,
    })),
    { name: 'the migration\'s postcondition passes on the shipped state', check: post, expect: 'pass' },

    // ===== idempotent ===========================================================================================
    {
      name: 'idempotent: the payload run twice leaves the same privileges and the refusal still works',
      payload: `${payload}\n${payload}`,
      check: `${assert(`${privs('authenticated')} = ARRAY['INSERT', 'SELECT']`, 'privileges changed by the second run')} ${denied(U.SA, upd(S.OWN))} ${denied(U.SA, del(S.OWN2))}`,
      expect: 'pass',
    },
  ],
}
