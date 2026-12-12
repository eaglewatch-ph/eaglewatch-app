// scripts/sql-arms/20261014140000-sa-soundoff-correction-requests.mjs
// SA payroll PR 4b, migration M-1 — the SA INSERT policy + INSERT grant on sa_soundoff_corrections and the serialised
// per-SA waiting-request cap trigger (enforce_sa_correction_request_cap).
// The world is migration A + migration B (this file reuses the rpcs arm file's fixture and B's payload through its `kit`
// export, exactly as the guarded-trash arm file does) plus a few extra people. The 4a arm files pin the CLOSED state this
// migration deliberately opens; they load only Migration A/B and are not touched.
// Proves: (1) the fixture is faithful (before M-1 an SA INSERT is `permission denied`); (2) the policy admits exactly one shape —
// the caller's own record, a live sound-off of that record, status requested, requested_by = the caller, requested_at = now(),
// every decision / apply / revert column NULL, an object snapshot — and nothing else (one deny arm per column, per caller kind),
// each next to a positive arm so a policy that denies everything is also caught; (3) grants by catalog (no UPDATE / DELETE /
// TRUNCATE, no anon) and a column-coverage guard that fails when a later column is added without a policy conjunct;
// (4) the cap (10 waiting SA-filed requests per SA, role-scoped, admin-started rows not counted) and its two-session race
// (+ a control without the advisory lock, + the linked-login variant), the lock-order probes against 4a's apply, and that the
// trigger never queues on ANOTHER SA's key; (5) a forged snapshot is harmless (apply answers conflict / target changed) and a
// clean SA request applies; (6) the migration's own postcondition (exactly two policies, grants, trigger, function ACL) bites;
// (7) idempotent.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import { kit } from './20261010100100-sa-soundoff-corrections-rpcs.mjs'
import { slice, LOCK_RE, inFn as inFnOf, id, asService, asAuth, asPostgres, assert } from './lib/kit.mjs'

const MIG_M1 = 'supabase/migrations/20261014140000_sa_soundoff_correction_requests.sql'
const payload = slice(MIG_M1, '-- BEGIN REQUESTS', '-- END REQUESTS')
const FN = 'enforce_sa_correction_request_cap'
const TBL = 'public.sa_soundoff_corrections'
const POL = 'sa_soundoff_corrections: sa requests own'

if (!LOCK_RE.test(payload)) throw new Error('race control: per-SA lock line not found in the migration payload')
const inFn = (from, to, label) => inFnOf(payload, FN, from, to, label)
const noLock = inFn(LOCK_RE, '-- lock removed for the control arm', 'noLock')
if (noLock === payload) throw new Error('race control: noLock did not change the payload')
const noOwnerOnly = inFn('IF NOT EXISTS (SELECT 1 FROM public.employees e', 'IF false AND NOT EXISTS (SELECT 1 FROM public.employees e', 'noOwnerOnly')
// The migration's final DO block, re-run after a perturbation (the "postcondition bites" arms).
const post = payload.slice(payload.indexOf('DO $post$'), payload.lastIndexOf('-- END REQUESTS'))
if (!post.startsWith('DO $post$') || !post.includes('END $post$;')) throw new Error('postcondition block not found in the payload')

const { U, E, S, C, stash, snap, unchanged, corr, run, expectStatus, waitForS2, s2Gate, raceS1, raceS2, outcome, applyCall, CONTROL } = kit

// ---- extra people and sound-offs ----------------------------------------------------------------
const X = { SUP: 21, NOEMP: 22, AMB: 23, INACT: 24 }         // auth users / profiles
const EX = { AMB1: 111, AMB2: 112, INACT: 113 }               // employees
const SO = { DELETED: 440, AMB1: 441, AMB2: 442, INACT: 443 } // sound-offs (410..439 are the SA's bulk rows)
const so = (i) => 410 + i                                     // the i-th bulk sound-off of E.SA (0..29)

const fixture = `${kit.fixture}
${kit.payload}

-- Extra people. The admin-tier profiles carry the REAL role arrays: the legacy 'admin' bit is injected next to the RBAC role
-- (mergeAdminRoles), so is_admin() is TRUE for all three and the arms prove the tier gets no INSERT through it.
UPDATE public.profiles SET roles = ARRAY['super_admin','admin'] WHERE id = '${id(U.SUPER)}';
UPDATE public.profiles SET roles = ARRAY['department_manager','admin'] WHERE id = '${id(U.DEPT)}';
INSERT INTO auth.users VALUES ('${id(X.SUP)}'), ('${id(X.NOEMP)}'), ('${id(X.AMB)}'), ('${id(X.INACT)}');
INSERT INTO public.profiles (id, roles, status) VALUES
  ('${id(X.SUP)}',   ARRAY['guard','supervisor'], 'active'),
  ('${id(X.NOEMP)}', ARRAY['guard'],              'active'),
  ('${id(X.AMB)}',   ARRAY['guard','supervisor','sa'], 'active'),
  ('${id(X.INACT)}', ARRAY['guard','supervisor','sa'], 'inactive');
INSERT INTO public.employees VALUES
  ('${id(EX.AMB1)}',  '${id(X.AMB)}',   ARRAY[]::uuid[]),            -- primary
  ('${id(EX.AMB2)}',  NULL,             ARRAY['${id(X.AMB)}'::uuid]), -- alias (the pickEmployeeId ambiguous case)
  ('${id(EX.INACT)}', '${id(X.INACT)}', ARRAY[]::uuid[]);
-- 30 bulk sound-offs for E.SA (the cap needs 11+ distinct targets), one soft-deleted, one each for the extra records.
INSERT INTO public.sa_soundoffs (id, sa_id, submitted_by, status, shift, type, submitted_at)
SELECT ('00000000-0000-0000-0000-' || lpad((410 + g)::text, 12, '0'))::uuid, '${id(E.SA)}', '${id(U.SA)}', 'on_duty', 'DS', 'start',
       timestamptz '2026-03-01T00:00:00Z' + g * interval '1 day'
FROM generate_series(0, 29) g;
INSERT INTO public.sa_soundoffs (id, sa_id, submitted_by, status, shift, type, submitted_at, deleted_at) VALUES
  ('${id(SO.DELETED)}', '${id(E.SA)}', '${id(U.SA)}', 'on_duty', 'DS', 'start', timestamptz '2026-03-31T00:00:00Z', now());
INSERT INTO public.sa_soundoffs (id, sa_id, submitted_by, status, shift, type, submitted_at) VALUES
  ('${id(SO.AMB1)}',  '${id(EX.AMB1)}',  '${id(X.AMB)}',   'on_duty', 'DS', 'start', timestamptz '2026-03-02T00:00:00Z'),
  ('${id(SO.AMB2)}',  '${id(EX.AMB2)}',  '${id(X.AMB)}',   'on_duty', 'DS', 'start', timestamptz '2026-03-02T00:00:00Z'),
  ('${id(SO.INACT)}', '${id(EX.INACT)}', '${id(X.INACT)}', 'on_duty', 'DS', 'start', timestamptz '2026-03-02T00:00:00Z');
-- Test plumbing the SA's own session may read (the true-snapshot arm stashes the image as postgres, then inserts as the SA).
GRANT SELECT ON public.arm_kv, public.race_results TO authenticated;
`

// ---- SQL helpers ---------------------------------------------------------------------------------
// One INSERT with every column the policy reads. `cols` overrides or adds columns (SQL text); `tail` is appended (ON CONFLICT ...).
const insReq = (sa, soundoff, o = {}) => {
  const cols = { sa_id: `'${id(sa)}'`, soundoff_id: `'${id(soundoff)}'`, kind: `'trash'`, reason: `'because'`, requested_by: 'auth.uid()', target_snapshot: `'{"k":1}'::jsonb`, ...(o.cols ?? {}) }
  const keys = Object.keys(cols)
  return `INSERT INTO ${TBL} (${keys.join(', ')}) VALUES (${keys.map((k) => cols[k]).join(', ')})${o.tail ?? ''};`
}
const asInsert = (who, sa, soundoff, o) => `${asAuth(who)} ${insReq(sa, soundoff, o)} ${asPostgres}`
// Seed rows as postgres (the trigger sees no JWT role and the superuser skips RLS): `count` bulk sound-offs from index `from`.
const seed = (from, count, o = {}) => `INSERT INTO ${TBL} (sa_id, soundoff_id, kind, reason, status, requested_by, target_snapshot)
  SELECT '${id(o.sa ?? E.SA)}', s.id, 'trash', 'seed', '${o.status ?? 'requested'}', '${id(o.by ?? U.SA)}', '{"k":1}'::jsonb
  FROM public.sa_soundoffs s WHERE s.id IN (${Array.from({ length: count }, (_, i) => `'${id(so(from + i))}'`).join(', ')});`
const rows = (where) => `(SELECT count(*) FROM ${TBL} WHERE ${where})`
const RLS = 'new row violates row-level security policy'
const DENIED = `permission denied for table sa_soundoff_corrections`
const waitingOf = (sa) => `sa_id = '${id(sa)}' AND status = 'requested'`

// A second session must start only once s1 has INSERTED (it then owns a transaction id, taken after the BEFORE trigger ran), whichever
// lock the payload takes: the control payload takes none, so the generic s2Gate (waits for an advisory lock) would abort there.
const s1Inserted = `DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'transactionid' AND granted AND pid <> pg_backend_pid()) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never inserted';
END $g$;`
// s1 as an SA: insert, hold the transaction open until s2 is seen blocked ON AN ADVISORY LOCK, commit.
const saS1 = (who, sa, soundoff) => `BEGIN; ${asAuth(who)} ${insReq(sa, soundoff)} ${waitForS2(true)} COMMIT;`
const saS2 = (who, sa, soundoff, gate = s1Inserted) => `${gate} ${asAuth(who)} ${insReq(sa, soundoff)}`

// ---- arms ----------------------------------------------------------------------------------------
const denyColumns = [
  ['status = applied', { status: `'applied'` }],
  ['requested_by = another user', { requested_by: `'${id(U.ADMIN)}'` }],
  ['requested_at = now() - 1 hour', { requested_at: `now() - interval '1 hour'` }],
  ['requested_at = now() + 1 hour', { requested_at: `now() + interval '1 hour'` }],
  ['decided_by set', { decided_by: `'${id(U.ADMIN)}'` }],
  ['decided_at set', { decided_at: 'now()' }],
  ['decision_note set', { decision_note: `'approved'` }],
  ['before set', { before: `'[]'::jsonb` }],
  ['after set', { after: `'[]'::jsonb` }],
  ['created_soundoff_id set', { created_soundoff_id: `'${id(S.A)}'` }],
  ['reverted_by set', { reverted_by: `'${id(U.ADMIN)}'` }],
  ['reverted_at set', { reverted_at: 'now()' }],
  ['revert_reason set', { revert_reason: `'undo'` }],
  ['target_snapshot is not an object (a string)', { target_snapshot: `'"x"'::jsonb` }],
  ['target_snapshot is not an object (an array)', { target_snapshot: `'[]'::jsonb` }],
].map(([what, cols]) => ({
  name: `Review Focus: SA inserts with ${what} -> RLS violation`,
  check: asInsert(U.SA, E.SA, so(0), { cols }),
  expectError: RLS,
}))

const callerKinds = [
  ['ADMIN (admin tier, is_admin() true; not the SA)', U.ADMIN],
  ['SUPER (super_admin + admin bit; not the SA)', U.SUPER],
  ['department_manager (+ admin bit; not the SA)', U.DEPT],
  ['SUPERVISOR_ONLY (role supervisor, not the SA: the role the live sa_soundoffs SELECT policy over-admits)', X.SUP],
  ['NO_EMPLOYEE (active, no employees row)', X.NOEMP],
  ['OTHER_SA for the first SA\'s record', U.OTHER_SA],
].map(([what, who]) => ({
  name: `${what} inserts for an SA's sound-off -> RLS violation`,
  check: asInsert(who, E.SA, S.A),
  expectError: RLS,
}))

const postcondition = [
  ['the INSERT policy is dropped', `DROP POLICY "${POL}" ON ${TBL};`, 'the SA INSERT policy is missing or not scoped to authenticated'],
  ['the INSERT policy is dropped (count too)', `DROP POLICY "${POL}" ON ${TBL};`, 'expected exactly 2 policies on sa_soundoff_corrections, found 1'],
  ['the read policy is dropped', `DROP POLICY "sa_soundoff_corrections: read own or admin" ON ${TBL};`, 'the SA read policy is missing or not scoped to authenticated'],
  ['a third (dummy) policy exists', `CREATE POLICY dummy ON ${TBL} FOR UPDATE TO authenticated USING (true);`, 'expected exactly 2 policies on sa_soundoff_corrections, found 3'],
  ['a second INSERT policy exists', `CREATE POLICY dummy_ins ON ${TBL} FOR INSERT TO authenticated WITH CHECK (true);`, 'expected exactly 2 policies on sa_soundoff_corrections, found 3'],
  ['the cap trigger is dropped', `DROP TRIGGER trg_sa_correction_request_cap ON ${TBL};`, 'cap trigger missing or disabled'],
  ['the cap trigger is disabled', `ALTER TABLE ${TBL} DISABLE TRIGGER trg_sa_correction_request_cap;`, 'cap trigger missing or disabled'],
  ['authenticated also holds UPDATE', `GRANT UPDATE ON ${TBL} TO authenticated;`, 'authenticated holds extra verbs on corrections: UPDATE'],
  ['authenticated lost INSERT', `REVOKE INSERT ON ${TBL} FROM authenticated;`, 'authenticated lacks INSERT on corrections'],
  ['anon holds INSERT', `GRANT INSERT ON ${TBL} TO anon;`, 'anon holds a privilege on corrections'],
  ['authenticated also holds TRUNCATE', `GRANT TRUNCATE ON ${TBL} TO authenticated;`, 'authenticated holds extra verbs on corrections: TRUNCATE'],
  ['authenticated also holds MAINTAIN (PG17)', `GRANT MAINTAIN ON ${TBL} TO authenticated;`, 'authenticated holds extra verbs on corrections: MAINTAIN'],
  ['authenticated holds a COLUMN-level UPDATE', `GRANT UPDATE (reason) ON ${TBL} TO authenticated;`, 'column-level privileges on corrections: reason (UPDATE)'],
  ['anon holds a COLUMN-level SELECT', `GRANT SELECT (id) ON ${TBL} TO anon;`, 'column-level privileges on corrections: id (SELECT)'],
  ['PUBLIC holds TRUNCATE', `GRANT TRUNCATE ON ${TBL} TO PUBLIC;`, 'anon holds a privilege on corrections'],
  ['the cap function is executable by authenticated', `GRANT EXECUTE ON FUNCTION public.${FN}() TO authenticated;`, 'cap trigger function is executable by a session role'],
].map(([what, perturb, want]) => ({
  name: `postcondition bites: ${what} -> re-running the migration's final DO block fails`,
  inject: perturb,
  check: post,
  expectError: want,
}))

const columnGuard = `DO $c$ DECLARE v_check text; v_missing text; BEGIN
          SELECT with_check INTO v_check FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sa_soundoff_corrections' AND policyname = '${POL}';
          IF v_check IS NULL THEN RAISE EXCEPTION 'column-coverage: the SA INSERT policy has no with_check'; END IF;
          SELECT string_agg(c.column_name, ', ') INTO v_missing FROM information_schema.columns c
           WHERE c.table_schema = 'public' AND c.table_name = 'sa_soundoff_corrections'
             AND c.column_name <> ALL (ARRAY['id','sa_id','soundoff_id','kind','proposed_at','reason','status','requested_by','requested_at','target_snapshot'])
             AND v_check !~ ('(^|[^.\\w])' || c.column_name || '\\M');   -- unqualified occurrences only: e.user_id / s.deleted_at must not count
          IF v_missing IS NOT NULL THEN RAISE EXCEPTION 'column-coverage: SA-writable column(s) with no policy conjunct: %', v_missing; END IF;
        END $c$;`

export default {
  fixture,
  payload,
  arms: [
    // ===== fixture faithful =============================================================================
    {
      name: 'fixture faithful: before M-1 an SA session INSERT is permission denied (4a\'s closed state)',
      payload: '',
      check: asInsert(U.SA, E.SA, so(0)),
      expectError: DENIED,
    },
    {
      name: 'fixture faithful: the same INSERT passes once M-1 is applied (the deny arm above is about the missing grant, not the row)',
      check: `${asInsert(U.SA, E.SA, so(0))} ${assert(`${rows(`soundoff_id = '${id(so(0))}'`)} = 1`, 'the request row was not written')}`,
      expect: 'pass',
    },

    // ===== positive arms ================================================================================
    {
      name: 'SA (user_id) inserts a clean requested row for their own live sound-off',
      check: `${asInsert(U.SA, E.SA, so(0))}
        ${assert(`(SELECT status = 'requested' AND requested_by = '${id(U.SA)}' AND decided_by IS NULL AND target_snapshot = '{"k":1}'::jsonb
                   FROM ${TBL} WHERE soundoff_id = '${id(so(0))}')`, 'the row is not the clean request that was inserted')}`,
      expect: 'pass',
    },
    {
      name: 'linked login inserts for the same SA record',
      check: `${asInsert(U.SA_LINKED, E.SA, so(0))} ${assert(`${rows(`soundoff_id = '${id(so(0))}' AND requested_by = '${id(U.SA_LINKED)}'`)} = 1`, 'linked login row missing')}`,
      expect: 'pass',
    },
    {
      name: 'linked login reads it back (SELECT policy); the other SA cannot see it',
      check: `${asInsert(U.SA, E.SA, so(0))}
        ${asAuth(U.SA_LINKED)} ${assert(`${rows(`soundoff_id = '${id(so(0))}'`)} = 1`, 'linked login cannot read the request back')}
        ${asAuth(U.OTHER_SA)} ${assert(`${rows(`soundoff_id = '${id(so(0))}'`)} = 0`, 'another SA can read the request')}`,
      expect: 'pass',
    },
    {
      name: 'AMBIGUOUS (uid on two employee rows) inserts for BOTH of their records',
      check: `${asInsert(X.AMB, EX.AMB1, SO.AMB1)} ${asInsert(X.AMB, EX.AMB2, SO.AMB2)}
        ${assert(`${rows(`soundoff_id IN ('${id(SO.AMB1)}', '${id(SO.AMB2)}')`)} = 2`, 'one of the two rows is missing')}`,
      expect: 'pass',
    },
    {
      name: 'ADMIN_SA (an admin who IS the SA) inserts for their own record (requesting is allowed; deciding is not, see apply own_record)',
      check: `${asInsert(U.ADMIN_SA, E.ADM, S.ADM)} ${assert(`${rows(`soundoff_id = '${id(S.ADM)}'`)} = 1`, 'admin-SA row missing')}`,
      expect: 'pass',
    },

    // ===== other SA / ownership / state denials ==========================================================
    {
      name: 'Review Focus 1: SA inserts for ANOTHER SA\'s sound-off (sound-off of OTHER_SA, sa_id = OTHER_SA) -> RLS violation',
      check: asInsert(U.SA, E.OTHER, S.X1),
      expectError: RLS,
    },
    {
      name: 'SA inserts with own sa_id but a sound-off belonging to OTHER_SA -> RLS violation',
      check: asInsert(U.SA, E.SA, S.X1),
      expectError: RLS,
    },
    {
      name: 'SA inserts with sa_id = OTHER_SA for own sound-off -> RLS violation',
      check: asInsert(U.SA, E.OTHER, so(0)),
      expectError: RLS,
    },
    {
      name: 'SA inserts for a soft-deleted sound-off -> RLS violation',
      check: asInsert(U.SA, E.SA, SO.DELETED),
      expectError: RLS,
    },
    {
      name: 'inactive user (is_active_user() false) inserts for their own record -> RLS violation',
      check: asInsert(X.INACT, EX.INACT, SO.INACT),
      expectError: RLS,
    },
    ...callerKinds,
    ...denyColumns,

    // ===== roles that have no INSERT, upsert, duplicates ==================================================
    {
      name: 'anon INSERT -> permission denied',
      check: `RESET ROLE; SET ROLE anon; ${insReq(E.SA, so(0))}`,
      expectError: DENIED,
    },
    {
      name: 'SA upsert: INSERT ... ON CONFLICT (soundoff_id) WHERE status = requested DO UPDATE -> permission denied (no UPDATE privilege)',
      check: asInsert(U.SA, E.SA, so(0), { tail: ` ON CONFLICT (soundoff_id) WHERE status = 'requested' DO UPDATE SET reason = 'changed'` }),
      expectError: DENIED,
    },
    {
      name: 'SA ON CONFLICT DO NOTHING on a sound-off that already has a waiting request (admin-started) returns no row, writes nothing and reveals nothing',
      inject: `${corr(C.c1, 'trash', S.D)} ${snap('before')}`,
      check: `${asAuth(U.SA)}
        DO $x$ DECLARE r uuid; BEGIN
          ${insReq(E.SA, S.D, { tail: ' ON CONFLICT DO NOTHING RETURNING id INTO r' })}
          IF r IS NOT NULL THEN RAISE EXCEPTION 'upsert returned a row for a duplicate'; END IF;
        END $x$;
        ${asPostgres}
        ${unchanged('before', 'the ON CONFLICT DO NOTHING insert changed something')}`,
      expect: 'pass',
    },
    {
      name: 'duplicate waiting request for the same sound-off -> sa_soundoff_corrections_one_requested',
      check: `${asInsert(U.SA, E.SA, so(0))} ${asInsert(U.SA, E.SA, so(0))}`,
      expectError: 'sa_soundoff_corrections_one_requested',
    },
    {
      name: 'a waiting admin-started request on the sound-off also blocks the SA\'s own (unique index) -> sa_soundoff_corrections_one_requested',
      inject: corr(C.c1, 'trash', S.D),
      check: asInsert(U.SA, E.SA, S.D),
      expectError: 'sa_soundoff_corrections_one_requested',
    },

    // ===== CHECK constraints still hold under the policy ================================================
    ...[
      ['reason blank', { reason: `'   '` }],
      ['reason 501 chars', { reason: `repeat('x', 501)` }],
      ['add_end without proposed_at', { kind: `'add_end'` }],
      ['trash with proposed_at', { proposed_at: `timestamptz '2026-03-01T01:00:00Z'` }],
    ].map(([what, cols]) => ({
      name: `CHECK constraint still holds under the policy: ${what} -> check violation (not RLS)`,
      check: asInsert(U.SA, E.SA, so(0), { cols }),
      expectError: 'violates check constraint',
    })),

    // ===== closed verbs unchanged ========================================================================
    ...[
      ['UPDATE', `UPDATE ${TBL} SET reason = 'x';`],
      ['DELETE', `DELETE FROM ${TBL};`],
      ['TRUNCATE', `TRUNCATE ${TBL};`],
    ].map(([verb, sql]) => ({
      name: `authenticated ${verb} on the table -> permission denied (4a's closed verbs unchanged)`,
      inject: corr(C.c1, 'trash', S.D),
      check: `${asAuth(U.SA)} ${sql}`,
      expectError: DENIED,
    })),

    // ===== catalog =======================================================================================
    {
      name: 'catalog: every privilege authenticated holds is in {SELECT, INSERT}; anon holds nothing; service_role DML; the INSERT policy is INSERT / {authenticated}',
      check: `${assert(`NOT EXISTS (SELECT 1 FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) x WHERE c.oid = '${TBL}'::regclass
                  AND x.grantee = 'authenticated'::regrole::oid AND x.privilege_type NOT IN ('SELECT', 'INSERT'))`, 'authenticated holds a verb other than SELECT / INSERT')}
        ${assert(`(SELECT array_agg(DISTINCT x.privilege_type::text ORDER BY x.privilege_type::text) FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) x
                   WHERE c.oid = '${TBL}'::regclass AND x.grantee = 'authenticated'::regrole::oid) = ARRAY['INSERT', 'SELECT']`, 'authenticated does not hold exactly SELECT and INSERT')}
        ${assert(`NOT EXISTS (SELECT 1 FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) x WHERE c.oid = '${TBL}'::regclass
                  AND x.grantee IN ('anon'::regrole::oid, 0))`, 'anon / PUBLIC hold a privilege')}
        ${assert(`NOT EXISTS (SELECT 1 FROM pg_attribute t, aclexplode(t.attacl) x WHERE t.attrelid = '${TBL}'::regclass AND t.attnum > 0 AND t.attacl IS NOT NULL
                  AND x.grantee IN ('authenticated'::regrole::oid, 'anon'::regrole::oid, 0))`, 'a column-level privilege exists')}
        ${['SELECT', 'INSERT', 'UPDATE', 'DELETE'].map((v) => assert(`has_table_privilege('service_role', '${TBL}', '${v}')`, `service_role lacks ${v}`)).join('\n')}
        ${assert(`EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sa_soundoff_corrections' AND policyname = '${POL}'
                  AND cmd = 'INSERT' AND roles = '{authenticated}')`, 'the SA INSERT policy is missing or not INSERT / authenticated')}
        ${assert(`(SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sa_soundoff_corrections') = 2`, 'the table must carry exactly two policies')}`,
      expect: 'pass',
    },
    {
      name: 'cap function and trigger: trigger present + enabled; authenticated / anon / PUBLIC cannot EXECUTE the function; search_path pinned; SECURITY INVOKER',
      check: `${assert(`EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_sa_correction_request_cap' AND tgrelid = '${TBL}'::regclass AND tgenabled = 'O'
                  AND tgtype & 1 = 1 AND tgtype & 2 = 2 AND tgtype & 4 = 4)`, 'trigger missing, disabled, or not BEFORE INSERT FOR EACH ROW')}
        ${assert(`NOT has_function_privilege('authenticated', 'public.${FN}()', 'EXECUTE')`, 'authenticated can EXECUTE the cap function')}
        ${assert(`NOT has_function_privilege('anon', 'public.${FN}()', 'EXECUTE')`, 'anon can EXECUTE the cap function')}
        ${assert(`NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE p.oid = 'public.${FN}()'::regprocedure AND a.grantee = 0 AND a.privilege_type = 'EXECUTE')`, 'PUBLIC can EXECUTE the cap function')}
        ${assert(`(SELECT proconfig FROM pg_proc WHERE oid = 'public.${FN}()'::regprocedure) @> ARRAY['search_path=public, pg_temp']`, 'search_path not pinned')}
        ${assert(`(SELECT NOT prosecdef FROM pg_proc WHERE oid = 'public.${FN}()'::regprocedure)`, 'the cap function is SECURITY DEFINER')}`,
      expect: 'pass',
    },
    {
      name: 'column-coverage guard: every column is SA-writable by allowlist or named (unqualified) in the policy\'s with_check (a column added later without a conjunct would be SA-writable through the table-wide GRANT INSERT)',
      check: columnGuard,
      expect: 'pass',
    },
    ...['reviewed_by', 'user_id', 'deleted_at', 'linked_user_ids'].map((col) => ({
      name: `column-coverage guard RED CONTROL: a column added later (${col}) without a policy conjunct fails the guard (${col === 'reviewed_by' ? 'plain name' : 'its name appears only alias-qualified in the policy text'})`,
      inject: `ALTER TABLE ${TBL} ADD COLUMN ${col} ${col === 'deleted_at' ? 'timestamptz' : col === 'linked_user_ids' ? 'uuid[]' : 'uuid'};`,
      check: columnGuard,
      expectError: `column-coverage: SA-writable column(s) with no policy conjunct: ${col}`,
    })),

    // M-2: one multi-row INSERT statement (PostgREST array body) that takes the SA from 9 to 11 waiting.
    {
      name: 'cap: ONE multi-row INSERT taking the SA from 9 to 11 waiting -> sa_correction_cap, nothing of the statement is written (9 rows remain)',
      check: `${seed(0, 9)}
        ${asAuth(U.SA)}
        DO $x$ BEGIN
          INSERT INTO ${TBL} (sa_id, soundoff_id, kind, reason, requested_by, target_snapshot)
          SELECT s.sa_id, s.id, 'trash', 'bulk', auth.uid(), '{"k":1}'::jsonb FROM public.sa_soundoffs s WHERE s.id IN ('${id(so(9))}', '${id(so(10))}');
          RAISE EXCEPTION 'bulk: the multi-row insert was not refused';
        EXCEPTION WHEN OTHERS THEN IF SQLERRM <> 'sa_correction_cap' THEN RAISE; END IF;
        END $x$;
        ${asPostgres}
        ${assert(`${rows(waitingOf(E.SA))} = 9`, 'bulk: nine rows must remain')}`,
      expect: 'pass',
    },

    // ===== the cap ===========================================================================================
    {
      name: 'cap: an SA inserts 10 waiting requests on 10 distinct sound-offs -> all pass',
      check: `${Array.from({ length: 10 }, (_, i) => asInsert(U.SA, E.SA, so(i))).join('\n')}
        ${assert(`${rows(waitingOf(E.SA))} = 10`, 'expected 10 waiting rows')}`,
      expect: 'pass',
    },
    {
      name: 'cap (exact): the 11th waiting request -> sa_correction_cap',
      check: `${Array.from({ length: 10 }, (_, i) => asInsert(U.SA, E.SA, so(i))).join('\n')}
        ${asInsert(U.SA, E.SA, so(10))}`,
      expectError: 'sa_correction_cap',
    },
    {
      name: 'cap (exact): the 11th request is refused with nothing written, and cancelling one (service role) lets a new insert pass again',
      check: `${seed(0, 10)}
        ${asService} UPDATE ${TBL} SET status = 'cancelled' WHERE soundoff_id = '${id(so(0))}'; ${asPostgres}
        ${asInsert(U.SA, E.SA, so(10))}
        ${assert(`${rows(waitingOf(E.SA))} = 10`, 'after a cancel and a new insert there must be exactly 10 waiting rows')}`,
      expect: 'pass',
    },
    {
      name: 'cap: rejected / applied / cancelled rows do NOT count toward the cap (10 SA-filed rows of each status are seeded)',
      check: `${seed(0, 10, { status: 'rejected' })} ${seed(10, 10, { status: 'applied' })} ${seed(20, 10, { status: 'cancelled' })}
        ${asInsert(U.SA, E.SA, so(0))}
        ${assert(`${rows(waitingOf(E.SA))} = 1`, 'only the new request may be waiting')}`,
      expect: 'pass',
    },
    {
      name: 'cap: an ADMIN-started requested row (service-role insert, requested_by = the admin) does NOT count toward the SA\'s cap (10 admin-started rows seeded)',
      check: `${seed(0, 10, { by: U.ADMIN })}
        ${asInsert(U.SA, E.SA, so(10))}
        ${assert(`${rows(`requested_by = '${id(U.SA)}' AND status = 'requested'`)} = 1`, 'the SA request is missing')}`,
      expect: 'pass',
    },
    {
      name: 'cap: a request filed by a LINKED login counts toward the same SA\'s cap (9 by the user + 1 by the linked login -> the 11th by the user is refused)',
      check: `${seed(0, 9)} ${asInsert(U.SA_LINKED, E.SA, so(9))}
        ${asInsert(U.SA, E.SA, so(10))}`,
      expectError: 'sa_correction_cap',
    },
    {
      name: 'cap: another SA\'s waiting requests do not count (10 waiting for OTHER_SA, E.SA inserts its first)',
      // OTHER_SA's rows are seeded on bulk sound-offs 10..19 as postgres (the cap counts by sa_id; nothing ties the seed's sound-off to its SA).
      check: `${seed(10, 10, { sa: E.OTHER, by: U.OTHER_SA })}
        ${asInsert(U.SA, E.SA, so(0))}`,
      expect: 'pass',
    },
    {
      name: 'cap is role-scoped: with 10 SA-filed rows waiting, a SERVICE-ROLE insert of an 11th (4a\'s direct fix) passes',
      check: `${seed(0, 10)}
        ${asService} ${insReq(E.SA, so(10), { cols: { requested_by: `'${id(U.ADMIN)}'` } })} ${asPostgres}
        ${assert(`${rows(waitingOf(E.SA))} = 11`, 'the service-role insert must not be capped')}`,
      expect: 'pass',
    },

    {
      // Without the sub the owner-only early return would let a service-role session through anyway; with the SA's sub only the role check can.
      name: 'cap is role-scoped on the JWT role alone: a service_role session whose claims carry the SA\'s sub also passes an 11th insert',
      check: `${seed(0, 10)}
        RESET ROLE; SET ROLE service_role; SELECT set_config('request.jwt.claims', '{"sub":"${id(U.SA)}","role":"service_role"}', false);
        ${insReq(E.SA, so(10), { cols: { requested_by: `'${id(U.ADMIN)}'` } })} ${asPostgres}
        ${assert(`${rows(waitingOf(E.SA))} = 11`, 'the service-role insert must not be capped')}`,
      expect: 'pass',
    },

    // ===== the cap race ===================================================================================
    {
      name: 'cap race (two sessions): 9 waiting; s1 inserts the 10th and holds its transaction; s2 (same SA, another sound-off) BLOCKS on the advisory lock, then fails sa_correction_cap; exactly 10 rows exist',
      inject: seed(0, 9),
      race: { s1: saS1(U.SA, E.SA, so(9)), s2: saS2(U.SA, E.SA, so(10)) },
      check: `${assert(`${rows(waitingOf(E.SA))} = 10`, 'race: exactly 10 waiting rows expected')}
        ${assert(`${rows(`soundoff_id = '${id(so(9))}'`)} = 1`, 'race: the 10th request (s1) must exist')}
        ${assert(`${rows(`soundoff_id = '${id(so(10))}'`)} = 0`, 'race: the 11th request (s2) must not exist')}`,
      expectError: 'sa_correction_cap',
    },
    {
      name: 'cap race CONTROL: the same arm with the pg_advisory_xact_lock line removed -> s2 is never blocked -> race did not happen (without it the race arm could not fail)',
      payload: noLock,
      inject: seed(0, 9),
      race: { s1: saS1(U.SA, E.SA, so(9)), s2: saS2(U.SA, E.SA, so(10)) },
      check: `${assert(`${rows(`soundoff_id = '${id(so(9))}'`)} = 1`, 'race: the 10th request (s1) must exist')}
        ${assert(`${rows(`soundoff_id = '${id(so(10))}'`)} = 0`, 'race: the 11th request (s2) must not exist')}`,
      ...CONTROL,
    },
    {
      name: 'cap race, linked logins: s1 = SA_USER (10th), s2 = SA_LINKED (11th, same SA record) -> s2 blocks, then sa_correction_cap',
      inject: seed(0, 9),
      race: { s1: saS1(U.SA, E.SA, so(9)), s2: saS2(U.SA_LINKED, E.SA, so(10)) },
      check: `${assert(`${rows(waitingOf(E.SA))} = 10`, 'race: exactly 10 waiting rows expected')}
        ${assert(`${rows(`soundoff_id = '${id(so(10))}'`)} = 0`, 'race: the 11th request (s2) must not exist')}`,
      expectError: 'sa_correction_cap',
    },

    // ===== lock order against 4a's apply ======================================================================
    {
      name: 'cap trigger vs 4a apply (deadlock probe, apply holds): an SA insert on a sound-off INSIDE the same window blocks on the SA advisory lock only and completes after apply commits',
      inject: corr(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z'),
      race: { s1: raceS1(applyCall(C.c1), true), s2: `${s2Gate} ${asAuth(U.SA)} ${insReq(E.SA, S.D)}` },
      check: `${outcome('s1', 'applied')}
        ${assert(`${rows(`soundoff_id = '${id(S.D)}' AND requested_by = '${id(U.SA)}'`)} = 1`, 'race: the SA request must exist after apply committed')}`,
      expect: 'pass',
    },
    {
      name: 'cap trigger vs 4a apply (deadlock probe, reverse order: the SA insert holds): apply blocks on the SA advisory lock only and completes after the insert commits',
      inject: corr(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z'),
      race: { s1: `BEGIN; ${asAuth(U.SA)} ${insReq(E.SA, S.D)} ${waitForS2(true)} COMMIT;`, s2: raceS2(applyCall(C.c1), s1Inserted) },
      check: `${outcome('s2', 'applied')}
        ${assert(`${rows(`soundoff_id = '${id(S.D)}' AND requested_by = '${id(U.SA)}'`)} = 1`, 'race: the SA request must exist')}`,
      expect: 'pass',
    },
    {
      name: 'cap trigger does not lock another SA\'s key: an SA inserting a row with sa_id = OTHER_SA is rejected by the policy without queueing on OTHER_SA\'s advisory lock (held by s1 until s2 has finished)',
      race: {
        s1: `BEGIN; RESET ROLE; SELECT pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || '${id(E.OTHER)}'::text));
          DO $w$ DECLARE i int; BEGIN
            FOR i IN 1..100 LOOP
              IF EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2') THEN RETURN; END IF;
              PERFORM pg_sleep(0.1);
            END LOOP;
            RAISE EXCEPTION 'race: s2 never finished (it queued on the other SA''s advisory lock)';
          END $w$;
          COMMIT;`,
        s2: `${s2Gate} ${asAuth(U.SA)}
          DO $x$ BEGIN ${insReq(E.OTHER, S.X1)} PERFORM set_config('arm.err', 'NO ERROR', false);
          EXCEPTION WHEN OTHERS THEN PERFORM set_config('arm.err', SQLERRM, false); END $x$;
          RESET ROLE; INSERT INTO public.race_results SELECT 's2', current_setting('arm.err');`,
      },
      check: `${outcome('s2', `${RLS} for table "sa_soundoff_corrections"`)}
        ${assert(`${rows(`sa_id = '${id(E.OTHER)}'`)} = 0`, 'race: nothing may be written for OTHER_SA')}`,
      expect: 'pass',
    },
    {
      name: 'cap trigger does not lock another SA\'s key CONTROL: without the owner-only early return s2 queues on the foreign lock -> the holder reports it',
      payload: noOwnerOnly,
      race: {
        s1: `BEGIN; RESET ROLE; SELECT pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || '${id(E.OTHER)}'::text));
          DO $w$ DECLARE i int; BEGIN
            FOR i IN 1..100 LOOP
              IF EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2') THEN RETURN; END IF;
              PERFORM pg_sleep(0.1);
            END LOOP;
            RAISE EXCEPTION 'race: s2 never finished (it queued on the other SA''s advisory lock)';
          END $w$;
          COMMIT;`,
        s2: `${s2Gate} ${asAuth(U.SA)}
          DO $x$ BEGIN ${insReq(E.OTHER, S.X1)} PERFORM set_config('arm.err', 'NO ERROR', false);
          EXCEPTION WHEN OTHERS THEN PERFORM set_config('arm.err', SQLERRM, false); END $x$;
          RESET ROLE; INSERT INTO public.race_results SELECT 's2', current_setting('arm.err');`,
      },
      check: `${outcome('s2', `${RLS} for table "sa_soundoff_corrections"`)}`,
      expectError: 'race: s2 never finished',
    },

    // ===== forged snapshot / the 4a RPC ========================================================================
    {
      name: 'forged snapshot is harmless: an SA request with target_snapshot {} -> apply as ADMIN with the TRUE fingerprint answers conflict / target changed and writes nothing',
      check: `${asInsert(U.SA, E.SA, S.A, { cols: { id: `'${id(C.c1)}'`, kind: `'add_end'`, proposed_at: `timestamptz '2026-05-06T09:00:00Z'`, target_snapshot: `'{}'::jsonb` } })}
        ${snap('before')}
        ${run('r', C.c1)}
        ${expectStatus('r', 'conflict', 'target changed')}
        ${unchanged('before', 'the forged request was applied or changed something')}
        ${assert(`(SELECT status FROM ${TBL} WHERE id = '${id(C.c1)}') = 'requested'`, 'the forged request must stay requested')}`,
      expect: 'pass',
    },
    {
      name: 'a request inserted by the SA can be applied by an admin through the 4a RPC (TRUE snapshot from sa_soundoff_image_ms) -> applied, decided_by = the admin',
      check: `${stash('snapA', `(SELECT public.sa_soundoff_image_ms(s)::text FROM public.sa_soundoffs s WHERE s.id = '${id(S.A)}')`)}
        ${asInsert(U.SA, E.SA, S.A, { cols: { id: `'${id(C.c1)}'`, kind: `'add_end'`, proposed_at: `timestamptz '2026-05-06T09:00:00Z'`, target_snapshot: `(SELECT v::jsonb FROM public.arm_kv WHERE k = 'snapA')` } })}
        ${run('r', C.c1)}
        ${expectStatus('r', 'applied')}
        ${assert(`(SELECT status = 'applied' AND decided_by = '${id(U.ADMIN)}' AND requested_by = '${id(U.SA)}' FROM ${TBL} WHERE id = '${id(C.c1)}')`, 'the correction is not applied by the admin')}`,
      expect: 'pass',
    },

    // ===== postcondition, idempotent ==========================================================================
    ...postcondition,
    {
      name: 'postcondition bites inside the migration itself: a stray third policy present BEFORE the payload runs makes the payload refuse',
      setup: `CREATE POLICY dummy ON ${TBL} FOR UPDATE TO authenticated USING (true);`,
      expectError: 'sa_soundoff_correction_requests postcondition failed',
    },
    {
      name: 'idempotent: the payload run twice leaves one policy pair, one trigger, and the insert still works',
      payload: `${payload}\n${payload}`,
      check: `${assert(`(SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sa_soundoff_corrections') = 2`, 'two policies expected after two runs')}
        ${assert(`(SELECT count(*) FROM pg_trigger WHERE tgname = 'trg_sa_correction_request_cap' AND tgrelid = '${TBL}'::regclass) = 1`, 'one trigger expected after two runs')}
        ${asInsert(U.SA, E.SA, so(0))}`,
      expect: 'pass',
    },
  ],
}
