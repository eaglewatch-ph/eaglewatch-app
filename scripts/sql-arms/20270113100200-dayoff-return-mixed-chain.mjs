// scripts/sql-arms/20270113100200-dayoff-return-mixed-chain.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// The mixed-type chain of the day-off return (K2) and its real undo / cancel, migration 20270113100200_dayoff_return_mixed_type_chain.sql (issue #2648, cases 1 and 3a/3b). The
// pgTAP file supabase/tests/licence_guard_request_override.test.sql (section 9) proves every K2 predicate on its own inside ONE transaction, where a valid chain is always
// 'deferred'. This spec holds what needs SEPARATE committed transactions: the allow paths, the defer-then-return across two nights, and the real revert RPC.
//
// WORLD and PAYLOAD: those of 20270111100300-dayoff-return-bounded-locks.mjs (imported) plus the two functions of the migration under test (sliced from the file). The controls run
// the PR-A payload (the K2 stub answers NULL, the issuer of 20261227100100) or a mutated copy of the new bodies. Every transaction is its own dblink call.
//
//   K  the nightly return of a mixed-type B (swap then consecutive, consecutive then swap, and a same-type C borrowed on top of a mixed B), written in earlier transactions and run
//      in ENFORCE with an expired licence: returned, no hold, no notice, L superseded, P still superseded.   CONTROL: the PR-A payload leaves it held (hold + notice).
//   D  B approved late, materialized and due in ONE run: night 1 no return, no hold, no event, one same_txn retry row (also with a VALID licence: the owner-accepted delay); night 2 exactly one
//      auto_returned.   CONTROL: without the defer branch of K2 the chain is returned at once (a false ledger row).
//   U  the real gm_revert_request_restoring_guard as the editor: undo of a mixed B, cancel of another, undo of a same-type borrowed B, cancel of another: restored, movement deleted, posting gone.
//      CONTROL: the PR-A payload answers licence_unprovable.
//   X  denials with committed rows: an undo with an unnoted change between the steps; the cancel of an older borrowed B while a newer same-type C is active (the control, the cancel of C,
//      is restored); the direct call with another store than the chain's (P1-8).   CONTROL: without the store term the other store is granted.
import race from './20261108120000-gm-file-movement-race.mjs'
import { assert, slice } from './lib/kit.mjs'
import { ADMIN, D1, mutate } from './20270106110000-dayoff-return-locked-recheck.mjs'
import { NEW_BLOCK, assemble, armsWorld, TODAY, D2 } from './20270111100300-dayoff-return-bounded-locks.mjs'

const MIG = 'supabase/migrations/20270113100200_dayoff_return_mixed_type_chain.sql'
const K2 = slice(MIG, 'CREATE OR REPLACE FUNCTION public.licence_dayoff_chain_proof(', '$function$;')
const REQ = slice(MIG, 'CREATE OR REPLACE FUNCTION public.licence_grant_reversal_request(', '$$;')
const payload = assemble(`${NEW_BLOCK}\n${K2}\n${REQ}`)
const payloadA = assemble(NEW_BLOCK)                                                   // controls: the PR-A stub and the #2658 issuer
const payloadNoDefer = assemble(`${NEW_BLOCK}\n${mutate(K2, "CASE WHEN l.applied_txid = txid_current() THEN 'defer' ELSE 'ok' END", "'ok'")}\n${REQ}`)
const payloadAnyStore = assemble(`${NEW_BLOCK}\n${mutate(K2, '  AND    e.detachment_id IS NOT DISTINCT FROM p_new_det\n', '')}\n${REQ}`)

const CLAIMS = JSON.stringify({ sub: ADMIN, role: 'authenticated' })
const world = `${armsWorld}
CREATE OR REPLACE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT coalesce(auth.uid() = '${ADMIN}'::uuid, false) $$;
CREATE OR REPLACE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT auth.uid() IS NOT NULL $$;`
// guard g on duty with a valid licence; request n (approved, approval stamped) of guard g, type t, starting off days from today
const guard = (g) => `SELECT fx.mk(${g}, 'on_duty'); UPDATE public.employees SET license_expiry_date = '2099-01-01' WHERE id = fx.g(${g});`
const rq = (n, g, off, type) => `INSERT INTO public.guard_requests (id, request_type, subject_guard_id, detachment_id, start_date, end_date, reason, status, approved_by, approved_at, filing_supervisor_id)
  VALUES (fx.rq(${n}), '${type}', fx.g(${g}), '${D1}', ${TODAY} + (${off}), ${TODAY} + (${off}), 'mixed chain fixture', 'approved', '${ADMIN}', now(), '${ADMIN}');`
const SW = 'swap_day_off'
const CO = 'consecutive_day_off'
const expire = (g) => `UPDATE public.employees SET license_expiry_date = '2020-01-01' WHERE id = fx.g(${g});`
const enforce = `UPDATE public.licence_posting_settings SET mode = 'enforce';`
const as = (label, claims = null) => `SELECT fx.conn('${label}', ${claims === null ? 'NULL' : `'${claims}'`});`
const mat = (n) => `SELECT fx.call('s', fx.mat_sql(${n}));`
const retries = (reason, n) => `(SELECT count(*) FROM public.guard_request_cron_retries WHERE request_id = fx.rq(${n}) AND kind = 'return' AND reason = '${reason}')`
const anyRetry = (n) => `(SELECT count(*) FROM public.guard_request_cron_retries WHERE request_id = fx.rq(${n}))`
const live = (g) => `(SELECT count(*) FROM public.licence_applied_ops WHERE employee_id = fx.g(${g}) AND superseded_at IS NULL)`
const upd = { pending: '{"status":"pending","approved_at":null,"approved_by":null}', cancelled: `{"status":"cancelled","cancelled_at":"2026-01-01T00:00:00Z","cancelled_by":"${ADMIN}","cancelled_actor_role":"admin"}` }
const audit = `{"actor_id":"${ADMIN}","actor_role":"admin","reason":"arm"}`
// the real revert RPC as the signed-in editor, answer kept in the temp table t_<tag>
const revert = (tag, n, g, to) => `CREATE TEMP TABLE t_${tag} AS SELECT fx.call('adm', format('SELECT public.gm_revert_request_restoring_guard(%L, ''approved'', %L::jsonb, %L::jsonb, %L, %L, true, false)::text', fx.rq(${n}), '${upd[to]}', '${audit}', fx.g(${g}), '${D1}')) AS r;`
const reply = (tag) => `(SELECT r::jsonb FROM t_${tag})`
const restored = (tag, n, g, to, why) => assert(`${reply(tag)}->>'status' = 'restored' AND fx.status(${g}) = 'on_duty' AND (SELECT status FROM public.guard_requests WHERE id = fx.rq(${n})) = '${to}'
  AND fx.rq_link(${n}) IS NULL AND NOT EXISTS (SELECT 1 FROM public.guard_request_postings WHERE request_id = fx.rq(${n}))`, `${why}: the revert must be restored (movement deleted, posting gone, guard on duty)`)

// ---- K: the nightly return ---------------------------------------------------------------------------------------------------------------------
const checkK = (b) => `${as('s')}
${mat(1)}
${mat(2)}
${b === 3 ? mat(3) : ''}
${expire(1)}
${enforce}
CREATE TEMP TABLE run3 AS SELECT fx.call('s', fx.cron_sql()) AS r;
${assert(`(SELECT r FROM run3) LIKE '%auto_returned:' || fx.rq(${b}) || '%' AND fx.status(1) = 'on_duty'`, 'K: the mixed-type B must be auto_returned by the nightly run in enforce with an expired licence')}
${assert(`fx.holds(${b}) = 0 AND (SELECT r FROM run3) NOT LIKE '%blocked_licence_return%'`, 'K: no return hold and no notice')}
${assert(`${live(1)} = 0 AND (SELECT count(*) FROM public.licence_applied_ops WHERE employee_id = fx.g(1) AND superseded_at IS NOT NULL AND superseded_by IS NOT NULL) >= 1`, 'K: L is superseded by the return and P stays superseded by L')}`
const setupK = (aType, bType, bOff) => `${world}\n${guard(1)}\n${rq(1, 1, -9, aType)}\n${rq(2, 1, bOff, bType)}`
const setupK3 = `${world}\n${guard(1)}\n${rq(1, 1, -9, CO)}\n${rq(2, 1, -6, SW)}\n${rq(3, 1, -3, SW)}`

// ---- D: defer, then return the next night ---------------------------------------------------------------------------------------------------
const checkD = (expired) => `${as('s')}
${mat(1)}
${expired ? expire(1) : ''}
${enforce}
CREATE TEMP TABLE n1 AS SELECT fx.call('s', fx.cron_sql()) AS r;
${assert(`(SELECT r FROM n1) NOT LIKE '%auto_returned%' AND (SELECT r FROM n1) NOT LIKE '%blocked_licence_return%' AND fx.status(1) <> 'on_duty' AND fx.holds(2) = 0 AND ${retries('same_txn', 2)} = 1`, 'D1: night 1 must not return the guard (a deferred chain), with no hold, no event and one same_txn retry row')}
SELECT fx.call('s', 'SELECT fx.next_night()');
CREATE TEMP TABLE n2 AS SELECT fx.call('s', fx.cron_sql()) AS r;
${assert(`(SELECT r FROM n2) LIKE '%auto_returned:' || fx.rq(2)::text || '%' AND fx.status(1) = 'on_duty' AND ${anyRetry(2)} = 0 AND fx.holds(2) = 0`, 'D2: night 2 must return him, exactly once, and the retry row is gone')}
${assert(`(SELECT count(*) FROM regexp_matches((SELECT r FROM n2), 'auto_returned', 'g')) = 1`, 'D2: exactly one auto_returned')}`
const setupD = (aType, bType) => `${world}\n${guard(1)}\n${rq(1, 1, -9, aType)}\n${rq(2, 1, -3, bType)}`

// ---- U: the real undo and cancel ---------------------------------------------------------------------------------------------------------------
const setupU = `${world}
${guard(1)}\n${rq(1, 1, -9, SW)}\n${rq(2, 1, -3, CO)}
${guard(2)}\n${rq(3, 2, -9, SW)}\n${rq(4, 2, -3, CO)}
${guard(3)}\n${rq(5, 3, -9, SW)}\n${rq(6, 3, -4, SW)}
${guard(4)}\n${rq(7, 4, -9, SW)}\n${rq(8, 4, -4, SW)}`
const checkU = `${as('s')}
${as('adm', CLAIMS)}
${[1, 2, 3, 4, 5, 6, 7, 8].map(mat).join('\n')}
${[1, 2, 3, 4].map(expire).join('\n')}
${enforce}
${revert('u1', 2, 1, 'pending')}
${revert('u2', 4, 2, 'cancelled')}
${revert('u3', 6, 3, 'pending')}
${revert('u4', 8, 4, 'cancelled')}
${restored('u1', 2, 1, 'pending', 'U1 undo of a mixed B')}
${restored('u2', 4, 2, 'cancelled', 'U2 cancel of a mixed B')}
${restored('u3', 6, 3, 'pending', 'U3 undo of a same-type borrowed B')}
${restored('u4', 8, 4, 'cancelled', 'U4 cancel of a same-type borrowed B')}`

// ---- X: denials with committed rows ---------------------------------------------------------------------------------------------------------------
const setupX = `${world}
${guard(1)}\n${rq(1, 1, -9, SW)}\n${rq(2, 1, -3, CO)}
${guard(2)}\n${rq(3, 2, -9, SW)}\n${rq(4, 2, -6, SW)}\n${rq(5, 2, -2, SW)}
${guard(3)}\n${rq(6, 3, -9, SW)}\n${rq(7, 3, -6, SW)}\n${rq(8, 3, -2, SW)}
${guard(4)}\n${rq(9, 4, -9, SW)}\n${rq(10, 4, -3, CO)}`
const checkX = `${as('s')}
${as('adm', CLAIMS)}
${[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(mat).join('\n')}
${[1, 2, 3, 4].map(expire).join('\n')}
-- (1) an unnoted change between the steps: P was not replaced by L
UPDATE public.licence_applied_ops SET superseded_by = NULL WHERE id = (SELECT ledger_op_id FROM public.guard_request_postings WHERE request_id = fx.rq(1));
${enforce}
${revert('x1', 2, 1, 'pending')}
${revert('x2', 4, 2, 'cancelled')}
${revert('x3', 5, 2, 'cancelled')}
CREATE TEMP TABLE x4 AS SELECT fx.call('adm', format('SELECT public.licence_grant_reversal_request(%L, %L, %L, true, false, NULL, ''x'')', fx.rq(10), fx.g(4), '${D2}')) AS r;
${assert(`${reply('x1')}->>'reason' = 'licence_unprovable' AND (SELECT status FROM public.guard_requests WHERE id = fx.rq(2)) = 'approved' AND fx.status(1) = 'consecutive_day_off' AND fx.rq_link(2) IS NOT NULL`, 'X1: an undo with an unnoted change between the steps must be licence_unprovable and write nothing')}
${assert(`${reply('x2')}->>'reason' = 'licence_unprovable' AND (SELECT status FROM public.guard_requests WHERE id = fx.rq(4)) = 'approved' AND EXISTS (SELECT 1 FROM public.guard_request_postings WHERE request_id = fx.rq(4))`, 'X2: the cancel of an older borrowed B while a newer same-type C is active must be licence_unprovable (OWN) and write nothing')}
${assert(`${reply('x3')}->>'status' = 'restored' AND fx.status(2) = 'on_duty'`, 'X2 control: the cancel of the newest C must be restored (the denial above is not a broken fixture)')}
${assert(`(SELECT r FROM x4) = 'refused' AND (SELECT count(*) FROM public.licence_posting_grants WHERE employee_id = fx.g(4) AND kind = 'reversal') = 0`, 'X3: the direct call with another store than the chain store must be refused and issue no reversal grant (P1-8)')}`

export default {
  fixture: race.fixture,
  template: race.template,
  payload,
  arms: [
    { name: 'K swap then consecutive. a mixed-type B, written in earlier transactions, is returned by the nightly run in enforce with an expired licence; L superseded, P still superseded',
      setup: setupK(SW, CO, -3), check: checkK(2), expect: 'pass' },
    { name: 'K control: with the PR-A stub the same chain is held (the arm bites)',
      setup: setupK(SW, CO, -3), payload: payloadA, check: checkK(2), expectError: 'must be auto_returned' },
    { name: 'K consecutive then swap. the reverse mixed chain is returned the same way',
      setup: setupK(CO, SW, -3), check: checkK(2), expect: 'pass' },
    { name: 'K borrowed on top. a same-type C posted onto a mixed B (its own transaction) is returned through the lender',
      setup: setupK3, check: checkK(3), expect: 'pass' },
    { name: 'D expired. B approved late, materialized and due in ONE run waits a night (no return, no hold, no event, a same_txn row), then returns on night 2',
      setup: `${setupD(SW, CO)}\nUPDATE public.guard_requests SET materialized_movement_id = NULL WHERE id = fx.rq(2);`, check: checkD(true), expect: 'pass' },
    { name: 'D valid licence (owner decision D1). the same chain with a VALID licence also waits one night, with no notice or hold, then returns',
      setup: setupD(CO, SW), check: checkD(false), expect: 'pass' },
    { name: 'D control: without the defer branch the chain is returned in the same transaction (the arm bites)',
      setup: setupD(SW, CO), payload: payloadNoDefer, check: checkD(true), expectError: 'must not return the guard' },
    { name: 'U. the real undo and cancel of a mixed B and of a same-type borrowed B, as the editor in enforce with an expired licence, are restored',
      setup: setupU, check: checkU, expect: 'pass' },
    { name: 'U control: with the PR-A payload the mixed undo answers licence_unprovable (the arm bites)',
      setup: setupU, payload: payloadA, check: checkU, expectError: 'must be restored' },
    { name: 'X. an unnoted change, an older borrowed B under a newer C, and another store than the chain\'s are all refused with nothing written; the cancel of C is restored',
      setup: setupX, check: checkX, expect: 'pass' },
    { name: 'X control: without the store term of K2 another store is granted (the arm bites)',
      setup: setupX, payload: payloadAnyStore, check: checkX, expectError: 'must be refused' },
  ],
}
