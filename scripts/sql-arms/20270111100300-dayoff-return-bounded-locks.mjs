// scripts/sql-arms/20270111100300-dayoff-return-bounded-locks.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// Bounded lock waits of the nightly day-off run, migration 20270111100300_dayoff_return_bounded_locks_later_movement.sql (issues #2571, #2663). The functional proof
// (the #2663 skip and its allow table, the dispatcher, the wrapper, the privileges, the pins, the FK coverage) is supabase/tests/licence_guard_request_override.test.sql
// and licence_posting_foundation.test.sql; this spec holds what ONE transaction cannot show: overlapping sessions, each with the control that must FAIL.
//
// WORLD: the one of 20270106110000-dayoff-return-locked-recheck.mjs (imported), plus auth.users. PAYLOAD: the REAL bodies sliced from the migration under test (the retry
// table and helpers, the wrapper, the dispatcher, the cron); the controls swap in the #2658 cron body or a mutated copy of the new one. The session that is blocked runs under
// statement_timeout 3000 (the caller's real budget is 8 s: the control's 57014 fires first, as on production).
//
//   R  a due return whose REQUEST row another session holds (FOR NO KEY UPDATE) between two others: the run ends normally, the other two guards are returned and committed,
//      the held one stays and gets ONE ('return','busy') retry row.   CONTROL R1: the #2658 body waits out the statement timeout (57014) and nothing is committed.
//   L  the run lock: a second cron call while the first is open returns nothing at once and writes no retry row.   CONTROL L1: without the run lock the second call waits on the
//      first one's guard row (its 1 s bound) and writes a retry row.
//   B  the blocked pass: two permanently-out requests, one held FOR UPDATE (the audit insert's foreign key would wait on it): the free one's breadcrumb and event commit, the held
//      one gets a ('materialize','busy') retry row without waiting, and the next run writes exactly one breadcrumb + one event for it.   CONTROL B1: the #2658 batch statement waits (57014).
import fs from 'node:fs'
import race from './20261108120000-gm-file-movement-race.mjs'
import { assert, slice } from './lib/kit.mjs'
import { world, licence, POSTINGS, MAT_NEW, RESTORE, REVERT, ADMIN, D1, mutate } from './20270106110000-dayoff-return-locked-recheck.mjs'

const MIG = 'supabase/migrations/20270111100300_dayoff_return_bounded_locks_later_movement.sql'
const MIG_2658 = 'supabase/migrations/20270106110000_dayoff_return_posting_provenance.sql'

const NEW_BLOCK = slice(MIG, 'CREATE TABLE IF NOT EXISTS public.guard_request_cron_retries', '-- 5. grants and comments')
const CRON_2658 = slice(MIG_2658, 'CREATE OR REPLACE FUNCTION public.cron_materialize_due_requests(', '$function$;')
const assemble = (cronBlock) => `${licence}\n${POSTINGS}\n${MAT_NEW}\n${cronBlock}\n${RESTORE}\n${REVERT}`
const payload = assemble(NEW_BLOCK)
const payloadOld = assemble(CRON_2658)                                   // controls R1, B1: the #2658 cron, no retry table
const payloadNoRunLock = assemble(mutate(NEW_BLOCK, "IF NOT pg_try_advisory_xact_lock(hashtext('cron_materialize_due_requests')) THEN", 'IF false THEN'))   // control L1

// MIDNIGHT. The product under test reads its own clock (cron_materialize_due_requests: v_today := (now() AT TIME ZONE 'Asia/Manila')::date, and the 3-day catch-up
// window is cut from it), while the fixtures date their rows from TODAY when the arm's setup runs. An arm that spans Manila midnight therefore judges rows dated
// the day before against a window of the day after (#3403: "MR allow" failed at 00:01 PHT and the arms after it timed out). The product clock cannot be pinned (its
// functions are the real migration bodies), so an arm never starts in the last MIDNIGHT_GUARD_S seconds of a Manila day: it waits out the midnight first (the longest
// arm needs about 10 s; the wait is at most MIDNIGHT_GUARD_S + 1 s, inside the 60 s session cap). midnightWait takes the clock so the arm below can test it without waiting.
const MIDNIGHT_GUARD_S = 30
const midnightWait = (clock) => `(SELECT CASE WHEN s < ${MIDNIGHT_GUARD_S} THEN s + 1 ELSE 0 END FROM (SELECT extract(epoch FROM date_trunc('day', ${clock} AT TIME ZONE 'Asia/Manila') + interval '1 day' - (${clock} AT TIME ZONE 'Asia/Manila')) AS s) w)`
const armsWorld = `SELECT pg_sleep(${midnightWait('clock_timestamp()')});
${world}
CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY);
INSERT INTO auth.users (id) VALUES ('${ADMIN}') ON CONFLICT DO NOTHING;
-- the next night: its own committed transaction, as the owner, under session_replication_role = replica (no trigger fires; the setting ends with the transaction, so the
-- triggers are back for the cron). Everything the run reads moves back one day, in the same relative order, including the retry rows' start date.
CREATE FUNCTION fx.next_night() RETURNS text LANGUAGE plpgsql AS $f$
BEGIN
  SET LOCAL session_replication_role = replica;
  UPDATE public.guard_requests SET start_date = start_date - 1, end_date = end_date - 1;
  UPDATE public.guard_movement_reports SET effective_date = effective_date - 1, expected_return = expected_return - 1;
  UPDATE public.guard_request_postings SET start_date = start_date - 1;
  UPDATE public.guard_request_cron_retries SET start_date = start_date - 1;
  RETURN 'night';
END $f$;
CREATE FUNCTION fx.is_blocked(p_label text) RETURNS boolean LANGUAGE sql AS $f$
  SELECT EXISTS (SELECT 1 FROM pg_stat_activity w WHERE w.application_name = 'gfm_' || p_label AND cardinality(pg_blocking_pids(w.pid)) > 0) $f$;
CREATE FUNCTION fx.cron_sql_emit() RETURNS text LANGUAGE sql AS $f$
  SELECT 'SELECT coalesce(string_agg(out_event || '':'' || out_request_id::text, '','' ORDER BY out_event, out_request_id), '''')::text FROM public.cron_materialize_due_requests(true)' $f$;`
// the approved request of guard n: a swap day-off that started yesterday (due for its return once materialized), with the approval stamp the retry binding reads
const seed = (n) => `SELECT fx.mk(${n}, 'on_duty');
UPDATE public.employees SET license_expiry_date = '${'2099-01-01'}' WHERE id = fx.g(${n});
SELECT fx.rq_mk(${n}, ${n}, -1);
UPDATE public.guard_requests SET approved_at = now() WHERE id = fx.rq(${n});`
// a permanently-out guard with a request starting today (never materialized: the blocked pass breadcrumbs it)
const seedOut = (n) => `SELECT fx.mk(${n}, 'resigned');
SELECT fx.rq_mk(${n}, ${n}, 0);
UPDATE public.guard_requests SET approved_at = now() WHERE id = fx.rq(${n});`
const fkAudit = `ALTER TABLE public.guard_request_audit ADD CONSTRAINT guard_request_audit_request_id_fkey FOREIGN KEY (request_id) REFERENCES public.guard_requests (id);`

const out = (step) => `(SELECT outcome FROM fx.out WHERE step = '${step}')`
const detail = (step) => `coalesce((SELECT detail FROM fx.out WHERE step = '${step}'), '')`
const ms = (step) => `(SELECT ms FROM fx.out WHERE step = '${step}')`
const as = (label) => `SELECT fx.conn('${label}', NULL);`
const retries = (kind, reason, n) => `(SELECT count(*) FROM public.guard_request_cron_retries WHERE request_id = fx.rq(${n}) AND kind = '${kind}' AND reason = '${reason}')`
const holdRequest = (label, lock, n) => `SELECT fx.call('${label}', format('SELECT id::text FROM public.guard_requests WHERE id = %L FOR ${lock}', fx.rq(${n})));`

// ---- R: one locked request must not roll back the night --------------------------------------------------------------------------------
const checkR = `
${as('s')}
${as('s1')}
${as('s2')}
SELECT fx.call('s', fx.mat_sql(1));
SELECT fx.call('s', fx.mat_sql(2));
SELECT fx.call('s', fx.mat_sql(3));
SELECT fx.exec('s2', 'SET statement_timeout = 3000');
SELECT fx.exec('s1', 'BEGIN');
${holdRequest('s1', 'NO KEY UPDATE', 2)}
SELECT fx.send('s2', 'w', fx.cron_sql());
SELECT fx.wait_blocked('s2', 's1');
SELECT fx.finish('s2', 'w');
SELECT fx.exec('s1', 'ROLLBACK');
${assert(`${out('w')} = 'ok'`, 'R: the nightly run must end normally when one due return is held by another session (the #2658 body hits the statement timeout and rolls the whole night back)')}
${assert(`fx.status(1) = 'on_duty' AND fx.status(3) = 'on_duty'`, 'R: the free guards before and after the held one must be returned and committed')}
${assert(`fx.status(2) = 'swap_day_off' AND ${detail('w')} NOT LIKE '%' || fx.rq(2)::text || '%'`, 'R: the held one stays on leave and is not reported')}
${assert(`${retries('return', 'busy', 2)} = 1`, 'R: the held return gets exactly one silent busy retry row (it stays selectable past its window)')}
${assert(`${ms('w')} < 2500`, 'R: the run waited one 1 s bound, not the statement timeout')}`

// ---- L: the run lock -----------------------------------------------------------------------------------------------------------------------
const checkL = `
${as('s')}
${as('s1')}
${as('s2')}
SELECT fx.call('s', fx.mat_sql(1));
SELECT fx.exec('s2', 'SET statement_timeout = 3000');
SELECT fx.exec('s1', 'BEGIN');
SELECT fx.call('s1', fx.cron_sql());
SELECT fx.send('s2', 'x', fx.cron_sql());
SELECT fx.finish('s2', 'x');
SELECT fx.exec('s1', 'COMMIT');
${assert(`${out('x')} = 'ok' AND ${detail('x')} = ''`, 'L: a second call while the first run is open must return no rows')}
${assert(`${ms('x')} < 800 AND ${retries('return', 'busy', 1)} = 0`, 'L: the second call must return at once (no wait on the rows of the first run) and write no retry row')}
${assert(`fx.status(1) = 'on_duty'`, 'L: the first run committed the return')}`

// ---- B: the per-item blocked pass --------------------------------------------------------------------------------------------------------------
const checkB = `
${as('s')}
${as('s1')}
${as('s2')}
SELECT fx.exec('s2', 'SET statement_timeout = 3000');
SELECT fx.exec('s1', 'BEGIN');
${holdRequest('s1', 'UPDATE', 2)}
SELECT fx.send('s2', 'w', fx.cron_sql());
SELECT fx.finish('s2', 'w');
SELECT fx.exec('s1', 'ROLLBACK');
${assert(`${out('w')} = 'ok'`, 'B: the run must end normally when one blocked request is held FOR UPDATE (the #2658 batch statement waits for it: 57014, nothing committed)')}
${assert(`${detail('w')} = 'blocked:' || fx.rq(1)::text`, 'B: the event of the free request is reported and the held one is not')}
${assert(`${retries('materialize', 'busy', 2)} = 1 AND ${ms('w')} < 1500`, 'B: the held request gets a busy retry row and the run never waited for it')}
CREATE TEMP TABLE run2 AS SELECT fx.call('s', fx.cron_sql()) AS r;
${assert(`(SELECT r FROM run2) = 'blocked:' || fx.rq(2)::text`, 'B: the next run reports the held request exactly once')}
${assert(`(SELECT count(*) FROM public.guard_request_audit WHERE request_id = fx.rq(2) AND reason LIKE 'materialization blocked: guard record%') = 1 AND ${retries('materialize', 'busy', 2)} = 0`, 'B: one breadcrumb for it, and its retry row is gone')}`

// ---- group 1: retry rows across nights (next_night shifts every date, the retry rows' start date included) ------------------------------------------------
const TODAY = `(now() AT TIME ZONE 'Asia/Manila')::date`
const D2 = 'd8d8d8d8-0000-4000-8000-000000000002'
const mutateRe = (text, re, to) => {
  if (!re.test(text)) throw new Error(`the control mutation target is gone from the migration: ${re}`)
  return text.replace(re, () => to)
}
const mutatedPayload = (...pairs) => assemble(pairs.reduce((acc, [from, to]) => (from instanceof RegExp ? mutateRe(acc, from, to) : mutate(acc, from, to)), NEW_BLOCK))
// a standalone, applied day-off movement of guard n, effective p_off days from today
const mvIns = (n, off, type = 'swap_day_off', applied = true, review = 'acknowledged') => `INSERT INTO public.guard_movement_reports (guard_id, detachment_id, movement_type, effective_date, expected_return, review_status, submitted_by, applied_to_status, notes)
  VALUES (fx.g(${n}), '${D1}', '${type}', ${TODAY} + ${off}, ${TODAY} + ${off}, '${review}', '${ADMIN}', ${applied}, 'arm standalone');`
const seedAt = (n, off, type = 'swap_day_off') => `${seed(n)}
UPDATE public.guard_requests SET start_date = ${TODAY} + ${off}, end_date = ${TODAY} + ${off}, request_type = '${type}' WHERE id = fx.rq(${n});`
const anyRetry = (n) => `(SELECT count(*) FROM public.guard_request_cron_retries WHERE request_id = fx.rq(${n}))`

const M_GUARD = ['rt.guard_id = gr.subject_guard_id AND ', '']
const M_START = [' AND rt.start_date = gr.start_date', '']
const M_MOVE = ['rt.movement_id IS NOT NULL AND rt.movement_id = gr.materialized_movement_id', 'true']
const M_AUDIT = ['AND NOT EXISTS (SELECT 1 FROM public.employees_status_audit a WHERE a.employee_id = rt.guard_id AND a.id > rt.status_seen)', '']
const M_APPROVED = ['ELSE rt.approved_at IS NOT DISTINCT FROM gr.approved_at AND gr.materialized_movement_id IS NULL', 'ELSE gr.materialized_movement_id IS NULL']
const M_NO_RETRY_WRITE = ["PERFORM public.guard_request_cron_retry_write(tg.request_id, 'return', 'later_movement', tg.subject_guard_id, v_rtype, v_rstart, v_rmv, v_seen);", 'NULL;']
const M_SWAP_WINDOW = ['mv.effective_date > CASE v_rtype WHEN \'swap_day_off\' THEN v_yesterday ELSE v_two_days_ago END', 'mv.effective_date > v_yesterday']
const M_NO_DEFER = ["IF v_res = 'defer' THEN", 'IF false THEN']
const M_NO_UNION = [/\n\s+UNION ALL\n\s+SELECT t0\.request_id FROM public\.guard_request_cron_retries t0 WHERE t0\.kind = 'materialize' AND public\.guard_request_cron_retry_ok\(t0\.request_id, 'materialize'\)\) df/g, ') df']
const M_NO_EXPIRE = ["WHERE  rt.kind = 'materialize'\n      AND    gr.status = 'approved'", "WHERE  rt.kind = 'materialize' AND false\n      AND    gr.status = 'approved'"]

// night 1 skips the return for a later running movement (a retry row), `mutation` changes the leave between the nights, night 2 is judged by `after`
const bindCheck = (mutation, after) => `
${as('s')}
SELECT fx.call('s', fx.mat_sql(1));
${mvIns(1, 0)}
CREATE TEMP TABLE r1 AS SELECT fx.call('s', fx.cron_sql()) AS r;
${assert(`(SELECT r FROM r1) NOT LIKE '%auto_returned%' AND fx.status(1) = 'swap_day_off' AND ${retries('return', 'later_movement', 1)} = 1`, 'N1: night 1 must skip the return silently and leave exactly one retry row')}
${mutation}
SELECT fx.call('s', 'SELECT fx.next_night()');
CREATE TEMP TABLE r2 AS SELECT fx.call('s', fx.cron_sql()) AS r;
${after}`
const returnedAfter = `${assert(`(SELECT r FROM r2) LIKE '%auto_returned:' || fx.rq(1)::text || '%' AND fx.status(1) = 'on_duty' AND ${anyRetry(1)} = 0`, 'N2: the guard must be returned on night 2 by the retry row, which is then gone')}`
const heldAfter = (g) => `${assert(`(SELECT r FROM r2) NOT LIKE '%auto_returned%' AND fx.status(${g}) = 'swap_day_off' AND ${anyRetry(1)} = 0`, 'N2: a changed leave must NOT be returned from the old retry row, and the row must be gone')}`
const away = `SELECT fx.exec('s', $q$UPDATE public.employees SET status = 'on_duty' WHERE id = fx.g(1); UPDATE public.employees SET status = 'swap_day_off' WHERE id = fx.g(1)$q$);`
const reapprove = `SELECT fx.exec('s', $q$UPDATE public.guard_requests SET status = 'pending', materialized_movement_id = NULL WHERE id = fx.rq(1); UPDATE public.guard_requests SET status = 'approved', approved_at = now() WHERE id = fx.rq(1)$q$);
SELECT fx.call('s', fx.mat_sql(1));`
const reassign = `SELECT fx.exec('s', $q$UPDATE public.guard_requests SET subject_guard_id = fx.g(2) WHERE id = fx.rq(1)$q$);`
const redate = `SELECT fx.exec('s', $q$UPDATE public.guard_requests SET start_date = start_date - 5, end_date = end_date - 5 WHERE id = fx.rq(1)$q$);`
const setup1 = `${armsWorld}\n${seedAt(1, -4)}`
const setup1g2 = `${setup1}\nSELECT fx.mk(2, 'swap_day_off'); UPDATE public.employees SET license_expiry_date = '2099-01-01' WHERE id = fx.g(2);`

// the consecutive leave: night 1 and 2 skipped (the movement still runs: the 2-day window), night 3 returned
const checkConsec = `
${as('s')}
SELECT fx.call('s', fx.mat_sql(1));
${mvIns(1, 0, 'consecutive_day_off')}
CREATE TEMP TABLE c1 AS SELECT fx.call('s', fx.cron_sql()) AS r;
${assert(`(SELECT r FROM c1) NOT LIKE '%auto_returned%' AND fx.status(1) = 'consecutive_day_off' AND ${retries('return', 'later_movement', 1)} = 1`, 'C1: night 1 must skip (retry row, count 1)')}
SELECT fx.call('s', 'SELECT fx.next_night()');
CREATE TEMP TABLE c2 AS SELECT fx.call('s', fx.cron_sql()) AS r;
${assert(`(SELECT r FROM c2) NOT LIKE '%auto_returned%' AND fx.status(1) = 'consecutive_day_off' AND (SELECT retry_count FROM public.guard_request_cron_retries WHERE request_id = fx.rq(1) AND kind = 'return') = 2`, 'C2: night 2 must still skip (the consecutive movement runs 2 days), retry count 2')}
SELECT fx.call('s', 'SELECT fx.next_night()');
CREATE TEMP TABLE c3 AS SELECT fx.call('s', fx.cron_sql()) AS r;
${assert(`(SELECT r FROM c3) LIKE '%auto_returned:' || fx.rq(1)::text || '%' AND fx.status(1) = 'on_duty' AND ${anyRetry(1)} = 0`, 'C3: night 3 must return him, exactly once, and the retry row is gone')}`

// K2 asks to wait one night (an arm-only chain_proof: the real one arrives with the chain migration): not returned on night 1 although the licence is valid, returned on night 2
const deferInject = `CREATE TABLE fx.defer_flag (f boolean);
INSERT INTO fx.defer_flag VALUES (true);
CREATE OR REPLACE FUNCTION public.licence_dayoff_chain_proof(p_request_id uuid, p_employee_id uuid, p_new_det uuid, p_undo boolean) RETURNS text LANGUAGE sql STABLE
  AS $$ SELECT CASE WHEN EXISTS (SELECT 1 FROM fx.defer_flag) THEN 'defer' END $$;`
const checkDefer = `
${as('s')}
CREATE TEMP TABLE d1 AS SELECT fx.call('s', fx.cron_sql()) AS r;
${assert(`(SELECT r FROM d1) NOT LIKE '%auto_returned%' AND fx.status(1) = 'swap_day_off' AND ${retries('return', 'same_txn', 1)} = 1 AND fx.holds(1) = 0`, 'D1: a deferred return must keep the guard on leave for the night, with a same_txn retry row and no hold (valid licence)')}
SELECT fx.exec('s', 'DELETE FROM fx.defer_flag');
SELECT fx.call('s', 'SELECT fx.next_night()');
CREATE TEMP TABLE d2 AS SELECT fx.call('s', fx.cron_sql()) AS r;
${assert(`(SELECT r FROM d2) LIKE '%auto_returned:' || fx.rq(1)::text || '%' AND fx.status(1) = 'on_duty' AND ${anyRetry(1)} = 0`, 'D2: the deferred return must happen on night 2')}`
const setupDefer = `${armsWorld}
SELECT fx.mk(1, 'swap_day_off'); UPDATE public.employees SET license_expiry_date = '2099-01-01' WHERE id = fx.g(1);
SELECT fx.rq_mk(1, 1, -2); UPDATE public.guard_requests SET approved_at = now() WHERE id = fx.rq(1);
${mvIns(1, -2)}
UPDATE public.guard_requests SET materialized_movement_id = (SELECT id FROM public.guard_movement_reports WHERE guard_id = fx.g(1)) WHERE id = fx.rq(1);`

// ---- group 2: the 'materialize' retry rows -------------------------------------------------------------------------------------------------------
// night 1: another session holds the due request FOR UPDATE (a plain app UPDATE would be admitted, this is not): the deferral write cannot get past it, a retry row is written
const matNight1 = `
${as('s')}
${as('s1')}
${as('s2')}
SELECT fx.exec('s2', 'SET statement_timeout = 3000');
SELECT fx.exec('s1', 'BEGIN');
${holdRequest('s1', 'UPDATE', 1)}
SELECT fx.send('s2', 'w', fx.cron_sql());
SELECT fx.finish('s2', 'w');
SELECT fx.exec('s1', 'ROLLBACK');
${assert(`${out('w')} = 'ok' AND ${retries('materialize', 'busy', 1)} = 1 AND fx.status(1) = 'on_duty'`, 'MR1: a request held FOR UPDATE must get a busy materialize retry row and stay unmaterialized')}`
const checkMatAllow = `${matNight1}
SELECT fx.call('s', 'SELECT fx.next_night()');
CREATE TEMP TABLE m2 AS SELECT fx.call('s', fx.cron_sql()) AS r;
${assert(`(SELECT r FROM m2) LIKE '%materialized:' || fx.rq(1)::text || '%' AND fx.movements(1) = 1 AND ${anyRetry(1)} = 0`, 'MR2: past the 3-day catch-up the request must be materialized through the retry row')}`
const checkMatDeny = `${matNight1}
SELECT fx.exec('s', $q$UPDATE public.guard_requests SET status = 'pending' WHERE id = fx.rq(1); UPDATE public.guard_requests SET status = 'approved', approved_at = now() + interval '1 minute' WHERE id = fx.rq(1)$q$);
SELECT fx.call('s', 'SELECT fx.next_night()');
CREATE TEMP TABLE m2 AS SELECT fx.call('s', fx.cron_sql()) AS r;
${assert(`(SELECT r FROM m2) NOT LIKE '%materialized%' AND fx.status(1) = 'on_duty' AND ${anyRetry(1)} = 0`, 'MR3: a re-approved request (new approval stamp) must NOT be materialized past the catch-up from the old retry row, and the row must be gone')}`
const checkMatExpireSwap = `
${as('s')}
SELECT public.guard_request_cron_retry_write(fx.rq(1), 'materialize', 'busy', fx.g(1), 'swap_day_off', ${TODAY} - 5, NULL, 0, (SELECT approved_at FROM public.guard_requests WHERE id = fx.rq(1)));
${assert(`${retries('materialize', 'busy', 1)} = 1`, 'MX0: the retry row must be written for the fixture')}
CREATE TEMP TABLE x1 AS SELECT fx.call('s', fx.cron_sql()) AS r;
${assert(`(SELECT r FROM x1) NOT LIKE '%materialized%' AND fx.status(1) = 'on_duty' AND ${anyRetry(1)} = 0 AND (SELECT count(*) FROM public.guard_request_audit WHERE request_id = fx.rq(1) AND reason LIKE 'materialization expired:%') = 1`, 'MX1: a swap retry row past its floor must expire: one crumb, row gone, not materialized')}`
const checkMatExpireTransfer = `
${as('s')}
SELECT public.guard_request_cron_retry_write(fx.rq(1), 'materialize', 'busy', fx.g(1), 'transfer', ${TODAY} - 10, NULL, 0, (SELECT approved_at FROM public.guard_requests WHERE id = fx.rq(1)));
${assert(`${retries('materialize', 'busy', 1)} = 1`, 'MX0: the retry row must be written for the fixture')}
UPDATE public.guard_requests SET approved_at = now() + interval '1 minute' WHERE id = fx.rq(1);
CREATE TEMP TABLE x1 AS SELECT fx.call('s', fx.cron_sql()) AS r;
${assert(`(SELECT r FROM x1) NOT LIKE '%materialized%' AND fx.movements(1) = 0 AND ${anyRetry(1)} = 0`, 'MX2: a stale transfer retry row (re-approved) must be deleted and the transfer, which never expires, must NOT be materialized')}`
const setupTransfer = `${armsWorld}\n${fkAudit}\n${seedAt(1, -10)}\nUPDATE public.guard_requests SET request_type = 'transfer', admin_assigned_detachment_id = '${D2}' WHERE id = fx.rq(1);`

// ---- group 3: the wait arms ----------------------------------------------------------------------------------------------------------------------------
const REAL_HELPER = slice('supabase/migrations/20261111210000_gm_closed_store_conflict.sql', 'CREATE OR REPLACE FUNCTION public.gm_closed_store_conflict(', '$$;')
const dropStubHelper = 'DROP FUNCTION public.gm_closed_store_conflict(text, uuid, text, uuid, boolean);'
const injectRealHelper = `${dropStubHelper}\n${REAL_HELPER}`
const TIMEOUT57014 = 'canceling statement due to statement timeout'
const M_NO_NOWAIT = ['FOR KEY SHARE NOWAIT;\n          -- (R1-B4)', 'FOR KEY SHARE;\n          -- (R1-B4)']
const M_NO_USER_MEMO = ['OR (r.uid IS NOT NULL AND r.uid = ANY (v_busy_users))', '']
const M_NO_GUARD_MEMO = ['r.gid = ANY (v_busy_guards) OR ', '']
const M_NO_CAP = ["interval '6 s'", "interval '600 s'"]
const M_NO_LATER = ['AND    mv.effective_date <= v_today', 'AND    false AND mv.effective_date <= v_today']
const M_NO_PRIV = ['WHEN insufficient_privilege THEN', 'WHEN no_data_found THEN']
const deferrals = (cond = 'true') => `(SELECT count(*) FROM public.guard_request_materialize_deferrals WHERE ${cond})`
const crumbs = (n, like) => `(SELECT count(*) FROM public.guard_request_audit WHERE request_id = fx.rq(${n}) AND reason LIKE '${like}')`
const holdSql = (label, sql) => `SELECT fx.call('${label}', $q$${sql}$q$);`
const threeSessions = `${as('s')}\n${as('s1')}\n${as('s2')}`

const setupM = `${armsWorld}\n${fkAudit}\n${seedAt(1, -1)}\n${seedAt(2, 0)}`
const checkM1 = `${threeSessions}
SELECT fx.exec('s2', 'SET statement_timeout = 3000');
SELECT fx.exec('s1', 'BEGIN');
${holdRequest('s1', 'NO KEY UPDATE', 1)}
SELECT fx.send('s2', 'w', fx.cron_sql());
SELECT fx.wait_blocked('s2', 's1');
SELECT fx.finish('s2', 'w');
SELECT fx.exec('s1', 'ROLLBACK');
${assert(`${out('w')} = 'ok'`, 'M1: the run must end normally when a due request is held FOR NO KEY UPDATE (the #2658 body waits out the statement timeout)')}
${assert(`${deferrals(`request_id = fx.rq(1)`)} = 1 AND ${crumbs(1, 'materialization deferred:%')} = 1 AND ${retries('materialize', 'busy', 1)} = 0 AND fx.movements(2) = 1`, 'M1: a plain-UPDATE holder admits the key share: deferral row and breadcrumb written, no retry row, the other request materialized')}`
const checkM2 = `${threeSessions}
SELECT fx.exec('s2', 'SET statement_timeout = 3000');
SELECT fx.exec('s1', 'BEGIN');
${holdRequest('s1', 'UPDATE', 1)}
SELECT fx.send('s2', 'w', fx.cron_sql());
SELECT fx.wait_blocked('s2', 's1');
SELECT pg_sleep(1.4);
${assert(`NOT fx.is_blocked('s2')`, 'M2: after its 1 s pre-lock bound the run must not wait again for the held request (KEY SHARE NOWAIT)')}
SELECT fx.finish('s2', 'w');
SELECT fx.exec('s1', 'ROLLBACK');
${assert(`${out('w')} = 'ok' AND ${deferrals(`request_id = fx.rq(1)`)} = 0 AND ${crumbs(1, 'materialization deferred:%')} = 0 AND ${retries('materialize', 'busy', 1)} = 1 AND fx.movements(2) = 1`, 'M2: a FOR UPDATE holder fails the NOWAIT at once: no deferral row, no breadcrumb, one busy retry row, the other request materialized')}`

const setupSub = `${armsWorld}\n${fkAudit}\n${Array.from({ length: 10 }, (_, i) => seedAt(i + 1, 0)).join('\n')}\n${seed(11)}`
const checkSub = `${threeSessions}
SELECT fx.call('s', fx.mat_sql(11));
SELECT fx.exec('s2', 'SET statement_timeout = 3000');
SELECT fx.exec('s1', 'BEGIN');
${holdSql('s1', `SELECT id::text FROM auth.users WHERE id = '${ADMIN}' FOR UPDATE`)}
SELECT fx.send('s2', 'w', fx.cron_sql());
SELECT fx.finish('s2', 'w');
SELECT fx.exec('s1', 'ROLLBACK');
${assert(`${out('w')} = 'ok'`, 'SUB: the run must end normally when the submitter row is locked (ten requests, one submitter: one wait, not ten)')}
${assert(`${deferrals()} = 10 AND fx.status(11) = 'on_duty' AND ${ms('w')} < 2500`, 'SUB: all ten deferred after one 1 s wait, and the unrelated return is committed (seen from another session)')}`

const capHolders = Array.from({ length: 9 }, (_, i) => i + 1)
const setupCap = `${armsWorld}\n${fkAudit}\n${capHolders.map((i) => seedAt(i, 0)).join('\n')}\n${seed(10)}`
const checkCap = `${as('s')}\n${as('s2')}\n${capHolders.map((i) => as(`h${i}`)).join('\n')}
SELECT fx.call('s', fx.mat_sql(10));
${capHolders.map((i) => `SELECT fx.exec('h${i}', 'BEGIN');\nSELECT fx.call('h${i}', format('SELECT id::text FROM public.employees WHERE id = %L FOR UPDATE', fx.g(${i})));`).join('\n')}
SELECT fx.exec('s2', 'SET statement_timeout = 8000');
SELECT fx.send('s2', 'w', fx.cron_sql());
SELECT fx.finish('s2', 'w');
${capHolders.map((i) => `SELECT fx.exec('h${i}', 'ROLLBACK');`).join('\n')}
${assert(`${out('w')} = 'ok'`, 'CAP: nine contended guards must not roll the night back (without the 6 s cap nine 1 s waits exceed the 8 s budget)')}
${assert(`${deferrals()} = 9 AND fx.status(10) = 'on_duty' AND ${ms('w')} > 5000 AND ${ms('w')} < 7900`, 'CAP: all nine deferred (the waits stop at the cap), the unrelated return committed, inside the budget')}`

const setupG = `${armsWorld}\n${fkAudit}\n${seedAt(1, -1)}\nSELECT fx.rq_mk(2, 1, 0); SELECT fx.rq_mk(3, 1, 0);\nUPDATE public.guard_requests SET approved_at = now();`
const checkG = `${threeSessions}
SELECT fx.exec('s2', 'SET statement_timeout = 2500');
SELECT fx.exec('s1', 'BEGIN');
${holdSql('s1', `SELECT id::text FROM public.employees WHERE id = fx.g(1) FOR UPDATE`)}
SELECT fx.send('s2', 'w', fx.cron_sql());
SELECT fx.wait_blocked('s2', 's1');
SELECT fx.finish('s2', 'w');
SELECT fx.exec('s1', 'ROLLBACK');
${assert(`${out('w')} = 'ok' AND ${deferrals()} = 3 AND ${ms('w')} < 2300`, 'G: three due requests of one locked guard must wait ONCE (memo): completes in about 1 s with all three deferred; without the memo 3 x 1 s exceeds the 2.5 s timeout')}`

const setupS = `${armsWorld}\n${fkAudit}\n${seedAt(1, 0, 'transfer')}\n${seedAt(2, 0, 'transfer')}\nUPDATE public.guard_requests SET admin_assigned_detachment_id = '${D2}' WHERE request_type = 'transfer';`
const checkS = `${threeSessions}
SELECT fx.exec('s2', 'SET statement_timeout = 3000');
SELECT fx.exec('s1', 'BEGIN');
${holdSql('s1', `SELECT id::text FROM public.detachments WHERE id = '${D2}' FOR UPDATE`)}
SELECT fx.send('s2', 'w', fx.cron_sql());
SELECT fx.wait_blocked('s2', 's1');
SELECT fx.finish('s2', 'w');
SELECT fx.exec('s1', 'ROLLBACK');
${assert(`${out('w')} = 'ok'`, 'S: two transfers onto a locked store must not roll the night back (the closed-store helper waits 5 s per request under the #2658 body)')}
${assert(`${deferrals()} = 2 AND fx.movements(1) = 0 AND fx.movements(2) = 0 AND ${ms('w')} < 2500`, 'S: both deferred after one wait of at most 1 s (the store memo)')}`

const setupCleanup = `${armsWorld}\n${seedAt(1, -1)}
UPDATE public.guard_requests SET status = 'cancelled' WHERE id = fx.rq(1);   -- a real cancel keeps approved_at (history): its unstamped deferral row is the stale row of the cleanup, and the apply guard (unstamped row of an APPROVED, unmaterialized request) must pass it
INSERT INTO public.guard_request_materialize_deferrals (request_id, last_sqlstate) VALUES (fx.rq(1), '55P03');
INSERT INTO public.guard_request_licence_holds (request_id, kind) VALUES (fx.rq(1), 'materialize');`
const checkCleanup = `${threeSessions}
SELECT fx.exec('s2', 'SET statement_timeout = 1500');
SELECT fx.exec('s1', 'BEGIN');
${holdSql('s1', `SELECT request_id::text FROM public.guard_request_materialize_deferrals FOR UPDATE`)}
${holdSql('s1', `SELECT request_id::text FROM public.guard_request_licence_holds FOR UPDATE`)}
SELECT fx.send('s2', 'w', fx.cron_sql());
SELECT fx.finish('s2', 'w');
${assert(`${out('w')} = 'ok' AND ${ms('w')} < 1000 AND ${deferrals()} = 1 AND fx.holds(1) = 1`, 'CL: the stale-row cleanups must skip rows another session holds (no wait); the rows stay for the next run')}
SELECT fx.exec('s1', 'ROLLBACK');
CREATE TEMP TABLE cl2 AS SELECT fx.call('s', fx.cron_sql()) AS r;
${assert(`${deferrals()} = 0 AND fx.holds(1) = 0`, 'CL: the next run must clean both rows')}`

const setupEnd = `${armsWorld}\n${seed(1)}`
const checkEnd = `${threeSessions}
SELECT fx.call('s', fx.mat_sql(1));
INSERT INTO public.guard_request_licence_holds (request_id, kind) VALUES (fx.rq(1), 'return');
SELECT fx.exec('s2', 'SET statement_timeout = 1500');
SELECT fx.exec('s1', 'BEGIN');
${holdSql('s1', `SELECT request_id::text FROM public.guard_request_licence_holds FOR UPDATE`)}
SELECT fx.send('s2', 'w', fx.cron_sql());
SELECT fx.finish('s2', 'w');
${assert(`${out('w')} = 'ok' AND ${detail('w')} LIKE '%auto_returned:' || fx.rq(1)::text || '%' AND fx.status(1) = 'on_duty' AND ${ms('w')} < 1000`, 'EH: the end-of-run hold cleanup must skip a hold another session holds: the run commits and the return is kept')}
SELECT fx.exec('s1', 'ROLLBACK');
CREATE TEMP TABLE eh2 AS SELECT fx.call('s', fx.cron_sql()) AS r;
${assert(`fx.holds(1) = 0`, 'EH: the next run must drop the leftover return hold')}`

// EWT02: a due transfer onto a store that closed after the discovery (an arm-only helper reports it only when the caller locks); the handler's audit insert then fails with a lock error
const ewt02Inject = `${dropStubHelper}
CREATE FUNCTION public.gm_closed_store_conflict(p_cur_status text, p_cur_det uuid, p_new_status text, p_new_det uuid, p_lock boolean DEFAULT true) RETURNS jsonb LANGUAGE sql
  AS $$ SELECT CASE WHEN p_lock THEN jsonb_build_object('detachment_id', p_new_det, 'detachment_name', 'closed store', 'end_date', '2020-01-01') END $$;
CREATE FUNCTION fx.audit_trap() RETURNS trigger LANGUAGE plpgsql AS $f$
BEGIN
  IF NEW.reason LIKE 'materialization blocked: target store closed%' THEN
    RAISE EXCEPTION USING ERRCODE = '55P03', MESSAGE = 'arm: simulated lock failure on the handler audit insert';
  END IF;
  RETURN NEW;
END $f$;
CREATE TRIGGER audit_trap BEFORE INSERT ON public.guard_request_audit FOR EACH ROW EXECUTE FUNCTION fx.audit_trap();`
const setupEwt = `${armsWorld}\n${fkAudit}\n${seedAt(1, 0, 'transfer')}\nUPDATE public.guard_requests SET admin_assigned_detachment_id = '${D2}' WHERE id = fx.rq(1);\n${seedAt(2, 0)}`
const checkEwt = `${as('s')}
CREATE TEMP TABLE e1 AS SELECT fx.call('s', fx.cron_sql_emit()) AS r;
${assert(`(SELECT r FROM e1) NOT LIKE '%blocked_store_closed%' AND ${retries('materialize', 'busy', 1)} = 1 AND fx.movements(2) = 1 AND ${crumbs(1, 'materialization blocked: target store closed%')} = 0`, 'EW: a lock failure inside the EWT02 handler must be caught (no event, no breadcrumb, one busy retry row) and the other request materialized')}`

// ---- group 4: the privilege fallback --------------------------------------------------------------------------------------------------------------------
const privInject = `DO $r$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'arm_cron') THEN CREATE ROLE arm_cron NOLOGIN; END IF; END $r$;
GRANT USAGE ON SCHEMA public, auth TO arm_cron;
GRANT CREATE ON SCHEMA public TO arm_cron;
GRANT ALL ON ALL TABLES IN SCHEMA public TO arm_cron;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO arm_cron;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO arm_cron;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA auth TO arm_cron;
GRANT SELECT ON auth.users TO arm_cron;
GRANT TEMP ON DATABASE arm TO arm_cron;
ALTER FUNCTION public.cron_materialize_due_requests(boolean) OWNER TO arm_cron;`
const setupPriv = `${armsWorld}\n${fkAudit}\n${seedAt(1, 0)}\n${seedAt(2, 0)}\n${seedAt(3, 0)}`
const checkPriv = `${as('s')}
CREATE TEMP TABLE p1 AS SELECT fx.call('s', fx.cron_sql()) AS r;
${assert(`fx.movements(1) = 1 AND fx.movements(2) = 1 AND fx.movements(3) = 1 AND (SELECT proowner::regrole::text FROM pg_proc WHERE proname = 'cron_materialize_due_requests') = 'arm_cron'`, 'PRIV: an owner without UPDATE on auth.users must still materialize all three requests (no submitter pre-lock; the movement foreign key takes the lock)')}`

// ---- group 5: the blocked pass re-validated under its locks, overlapping runs ---------------------------------------------------------------------------
const midPassInject = (change) => `CREATE FUNCTION fx.mid_pass() RETURNS trigger LANGUAGE plpgsql AS $f$
BEGIN
  IF NEW.request_id = fx.rq(1) AND NEW.reason LIKE 'materialization blocked: guard record%' THEN ${change} END IF;
  RETURN NULL;
END $f$;
CREATE TRIGGER mid_pass AFTER INSERT ON public.guard_request_audit FOR EACH ROW EXECUTE FUNCTION fx.mid_pass();`
const setupOut2 = `${armsWorld}\n${fkAudit}\n${seedOut(1)}\n${seedOut(2)}`
const checkMid = `${as('s')}
CREATE TEMP TABLE v1 AS SELECT fx.call('s', fx.cron_sql()) AS r;
${assert(`(SELECT r FROM v1) LIKE '%blocked:' || fx.rq(1)::text || '%' AND (SELECT r FROM v1) NOT LIKE '%blocked:' || fx.rq(2)::text || '%' AND ${crumbs(2, 'materialization blocked:%')} = 0`, 'V: a candidate that changed after the discovery must emit nothing (the pass re-reads under its locks; a stale event reaches the supervisor)')}`
const checkOverlap = `${threeSessions}
SELECT fx.exec('s2', 'SET statement_timeout = 3000');
SELECT fx.exec('s1', 'BEGIN');
CREATE TEMP TABLE o1 AS SELECT fx.call('s1', fx.cron_sql()) AS r;
SELECT fx.send('s2', 'x', fx.cron_sql());
SELECT fx.finish('s2', 'x');
${assert(`${out('x')} = 'ok' AND ${detail('x')} = '' AND (SELECT count(*) FROM public.guard_request_cron_retries) = 0`, 'OV: a second run while the first is open must do nothing: no rows, and no retry row for a request the first run is breadcrumbing')}
SELECT fx.exec('s1', 'COMMIT');
CREATE TEMP TABLE o3 AS SELECT fx.call('s', fx.cron_sql()) AS r;
${assert(`(SELECT r FROM o1) = 'blocked:' || fx.rq(1)::text || ',blocked:' || fx.rq(2)::text AND (SELECT r FROM o3) = '' AND ${crumbs(1, 'materialization blocked:%')} = 1 AND ${crumbs(2, 'materialization blocked:%')} = 1`, 'OV: exactly one breadcrumb and one event per request over the two runs')}`

// ---- group 6: the W race and the closed-store pass --------------------------------------------------------------------------------------------------
// gm_file_movement itself cannot be loaded into this synthetic world; the arm reproduces its shape (migration 20270104110000:127-129: the guard locked FOR UPDATE, THEN the movement inserted, one
// transaction), and the pgTAP section 8 files the real RPC as the editor.
const checkW = `${as('s')}\n${as('s1')}\n${as('s2')}
SELECT fx.call('s', fx.mat_sql(1));
SELECT fx.exec('s1', 'BEGIN');
${holdSql('s1', `SELECT id::text FROM public.employees WHERE id = fx.g(1) FOR UPDATE`)}
SELECT fx.exec('s1', $q$${mvIns(1, 0).replace(/\n\s*/g, ' ')}$q$);
SELECT fx.exec('s2', 'SET statement_timeout = 3000');
SELECT fx.send('s2', 'w', fx.cron_sql());
SELECT fx.wait_blocked('s2', 's1');
SELECT fx.exec('s1', 'COMMIT');
SELECT fx.finish('s2', 'w');
${assert(`${out('w')} = 'ok' AND fx.status(1) = 'swap_day_off' AND ${detail('w')} NOT LIKE '%auto_returned%' AND ${retries('return', 'later_movement', 1)} = 1`, 'W: a standalone day-off filed (and committed) while the run waits for the guard lock must keep the older request from returning him')}`
const setupClosed = `${armsWorld}\n${fkAudit}\n${seedAt(1, 0, 'transfer')}\n${seedAt(2, 0, 'transfer')}
UPDATE public.guard_requests SET admin_assigned_detachment_id = '${D2}' WHERE request_type = 'transfer';
UPDATE public.detachments SET status = 'terminated', end_date = '2020-01-01' WHERE id = '${D2}';`
const checkClosed = `${threeSessions}
SELECT fx.exec('s2', 'SET statement_timeout = 3000');
SELECT fx.exec('s1', 'BEGIN');
${holdRequest('s1', 'UPDATE', 2)}
SELECT fx.send('s2', 'w', fx.cron_sql_emit());
SELECT fx.finish('s2', 'w');
SELECT fx.exec('s1', 'ROLLBACK');
${assert(`${out('w')} = 'ok'`, 'CS: the closed-store pass must end normally when one request is held FOR UPDATE (the #2658 batch statement waits for it)')}
${assert(`${detail('w')} = 'blocked_store_closed:' || fx.rq(1)::text AND ${crumbs(1, 'materialization blocked: target store closed%')} = 1 AND ${retries('materialize', 'busy', 2)} = 1`, 'CS: the free request breadcrumb and event are committed, the held one gets a retry row')}
CREATE TEMP TABLE cs2 AS SELECT fx.call('s', fx.cron_sql_emit()) AS r;
${assert(`(SELECT r FROM cs2) = 'blocked_store_closed:' || fx.rq(2)::text AND ${crumbs(2, 'materialization blocked: target store closed%')} = 1 AND ${retries('materialize', 'busy', 2)} = 0`, 'CS: the next run reports the held request exactly once and drops its retry row')}`

// ---- group 7: review round 1 (R1-B1 .. R1-B7) -----------------------------------------------------------------------------------------------------------
const retryRow = (n) => `INSERT INTO public.guard_request_cron_retries (request_id, kind, reason, guard_id, request_type, start_date, movement_id, approved_at, status_seen)
  SELECT id, 'materialize', 'busy', subject_guard_id, request_type, start_date, NULL, approved_at, 0 FROM public.guard_requests WHERE id = fx.rq(${n});`
const reapproveSql = (n) => `SELECT fx.exec('s', $q$UPDATE public.guard_requests SET status = 'pending' WHERE id = fx.rq(${n}); UPDATE public.guard_requests SET status = 'approved', approved_at = now() + interval '1 minute' WHERE id = fx.rq(${n})$q$);`
const toD2 = `UPDATE public.guard_requests SET admin_assigned_detachment_id = '${D2}' WHERE request_type = 'transfer';`
const M_NO_REREAD = ['IF NOT FOUND THEN\n        CONTINUE;\n      END IF;\n      PERFORM public.materialize_one_request(r.rid);', 'PERFORM public.materialize_one_request(r.rid);']
const M_CAP_4S = ["interval '6 s'", "interval '4 s'"]
// the per-wait bound raised from 1 s to 4 s, in every set_config line and in the cron's header (the CAPI / CAPR payload: the scripted holder waits then have seconds of room)
const M_WAIT_4S = [[/least\(1000, /g, 'least(4000, '], [" SET lock_timeout TO '1s'", " SET lock_timeout TO '4s'"]]
// drops the "what is left of the cap" set_config lines (either bound), so only the header's flat bound is left
const M_NO_REMAINING = [/^ *PERFORM set_config\('lock_timeout', greatest\(1, least\([14]000, [^\n]*\n/gm, '']
const M_SHARE_MEMO = ["ELSIF v_stage = 'store' AND r.rtype = 'transfer' THEN v_busy_stores_sh := array_append(v_busy_stores_sh, r.sid);", "ELSIF v_stage = 'store' AND r.rtype = 'transfer' THEN v_busy_stores := array_append(v_busy_stores, r.sid);"]
const M_NO_HOLD_LEAVE = [/\b(a|ha)\.changed_at > hg?\.last_blocked_at/g, 'false']
const M_NO_DEFER_STAMP_READ = [/WHERE d0\.approved_at IS NOT DISTINCT FROM gr\.approved_at/g, 'WHERE true']
const M_NO_DEFER_STAMP_CLEAN = [' OR df.approved_at IS DISTINCT FROM gr.approved_at', '']
const M_NO_WRITE_STAMP = [' AND gr.approved_at IS NOT DISTINCT FROM p_approved_at))', ' AND gr.approved_at IS NOT NULL))']
const M_NO_EWL_MAT_RETRY = ["licence hold not written, retry row instead (SQLSTATE %)', r.rid, SQLSTATE;\n            PERFORM public.guard_request_cron_retry_write(r.rid, 'materialize', 'busy', r.gid, r.rtype, r.rstart, NULL, r.seen, r.appr);", "licence hold not written, retry row instead (SQLSTATE %)', r.rid, SQLSTATE;"]
const M_NO_EWL_RET_RETRY = ["licence return hold not written, retry row instead (SQLSTATE %)', tg.request_id, SQLSTATE;\n            PERFORM public.guard_request_cron_retry_write(tg.request_id, 'return', 'busy', tg.subject_guard_id, tg.request_type, tg.start_date, tg.movement_id, tg.status_seen);", "licence return hold not written, retry row instead (SQLSTATE %)', tg.request_id, SQLSTATE;"]

// R1-B1: a cancel and an admin materialization that commit while the run waits for the request lock
const checkRe = `${threeSessions}
SELECT fx.exec('s2', 'SET statement_timeout = 3000');
SELECT fx.exec('s1', 'BEGIN');
SELECT fx.exec('s1', format('UPDATE public.guard_requests SET status = %L WHERE id = %L', 'cancelled', fx.rq(1)));
SELECT fx.call('s1', fx.mat_sql(2));
SELECT fx.send('s2', 'w', fx.cron_sql());
SELECT fx.wait_blocked('s2', 's1');
SELECT fx.exec('s1', 'COMMIT');
SELECT fx.finish('s2', 'w');
${assert(`${out('w')} = 'ok'`, 'RE: the run must end normally when a request is cancelled while its pre-lock waits (the helper raises an uncoded P0001 and the whole night rolls back)')}
${assert(`${detail('w')} = '' AND fx.movements(1) = 0 AND fx.status(1) = 'on_duty' AND fx.movements(2) = 1`, 'RE: no second materialized event for the request an admin materialized during the wait, and nothing for the cancelled one')}`

// R1-B2: an item that starts before the cap must not add several full waits (the real 6 s cap, each wait bound raised to 4 s, statement timeout 7.2 s; the request lock is
// held for 2.2 s, the store for another 2.2 s, the submitter's row to the end: the third wait is cut to what is left of the cap and the run ends at about 6 s, while a flat 4 s
// bound ends at about 8.4 s). Each holder is timed from the moment the run is seen waiting on it, and both sides keep about 1.2 s: sub-second margins went red on a slow CI
// machine (issue #836). The statement timeout is the budget proof, so no elapsed time is asserted on top of it
const setupCapItem = `${armsWorld}\n${fkAudit}\n${seedAt(1, 0)}`
const checkCapItem = `${as('s2')}\n${as('h1')}\n${as('h2')}\n${as('h3')}
SELECT fx.exec('s2', 'SET statement_timeout = 7200');
SELECT fx.exec('h1', 'BEGIN');
${holdRequest('h1', 'NO KEY UPDATE', 1)}
SELECT fx.exec('h2', 'BEGIN');
${holdSql('h2', `SELECT id::text FROM public.detachments WHERE id = '${D1}' FOR UPDATE`)}
SELECT fx.exec('h3', 'BEGIN');
${holdSql('h3', `SELECT id::text FROM auth.users WHERE id = '${ADMIN}' FOR UPDATE`)}
SELECT fx.send('s2', 'w', fx.cron_sql());
SELECT fx.wait_blocked('s2', 'h1');
SELECT pg_sleep(2.2);
SELECT fx.exec('h1', 'ROLLBACK');
SELECT fx.wait_blocked('s2', 'h2');
SELECT pg_sleep(2.2);
SELECT fx.exec('h2', 'ROLLBACK');
SELECT fx.wait_blocked('s2', 'h3');
SELECT fx.finish('s2', 'w');
SELECT fx.exec('h3', 'ROLLBACK');
${assert(`${out('w')} = 'ok'`, 'CAPI: three successive pre-lock waits of one item must not run past the statement timeout (each wait is bounded by what is left of the run cap)')}
${assert(`${deferrals()} = 1 AND fx.movements(1) = 0`, 'CAPI: the item is deferred when the cap is spent during its third wait, inside the budget')}`

// the same in the return loop: cap 4 s, statement timeout 5.2 s; the guard lock is held for 2.4 s, the request lock to the end (about 4 s with the cap, about 6.4 s with a flat
// 4 s bound: about 1.2 s either side, issue #836)
const checkCapReturn = `${as('s')}\n${as('s2')}\n${as('h1')}\n${as('h2')}
SELECT fx.call('s', fx.mat_sql(1));
SELECT fx.exec('s2', 'SET statement_timeout = 5200');
SELECT fx.exec('h1', 'BEGIN');
${holdSql('h1', `SELECT id::text FROM public.employees WHERE id = fx.g(1) FOR UPDATE`)}
SELECT fx.exec('h2', 'BEGIN');
${holdRequest('h2', 'NO KEY UPDATE', 1)}
SELECT fx.send('s2', 'w', fx.cron_sql());
SELECT fx.wait_blocked('s2', 'h1');
SELECT pg_sleep(2.4);
SELECT fx.exec('h1', 'ROLLBACK');
SELECT fx.wait_blocked('s2', 'h2');
SELECT fx.finish('s2', 'w');
SELECT fx.exec('h2', 'ROLLBACK');
${assert(`${out('w')} = 'ok'`, 'CAPR: two successive pre-lock waits of one return must not run past the statement timeout (each wait is bounded by what is left of the run cap)')}
${assert(`fx.status(1) = 'swap_day_off' AND ${retries('return', 'busy', 1)} = 1`, 'CAPR: the return waits for the next night with a busy retry row, inside the budget')}`

// R1-B7: a transfer's FOR SHARE on a store held FOR NO KEY UPDATE times out; a day-off at the same store (FOR KEY SHARE, compatible) must still go through
const setupSm = `${armsWorld}\n${fkAudit}\n${seedAt(1, -1, 'transfer')}\n${seedAt(2, 0)}
${toD2}
UPDATE public.guard_requests SET detachment_id = '${D2}' WHERE id = fx.rq(2);`
const checkSm = `${threeSessions}
SELECT fx.exec('s2', 'SET statement_timeout = 3000');
SELECT fx.exec('s1', 'BEGIN');
${holdSql('s1', `SELECT id::text FROM public.detachments WHERE id = '${D2}' FOR NO KEY UPDATE`)}
SELECT fx.send('s2', 'w', fx.cron_sql());
SELECT fx.finish('s2', 'w');
SELECT fx.exec('s1', 'ROLLBACK');
${assert(`${out('w')} = 'ok' AND ${deferrals(`request_id = fx.rq(1)`)} = 1 AND fx.movements(1) = 0`, 'SM: the transfer onto the store held FOR NO KEY UPDATE must be deferred after its FOR SHARE timed out')}
${assert(`fx.movements(2) = 1`, 'SM: the day-off at the same store must still be materialized (its FOR KEY SHARE is compatible); a failed FOR SHARE must not mark the store busy for it')}`

// R1-B3: a return hold of a leave that ended (away and back to the same day-off) must not return him again
const setupHold = `${armsWorld}\n${seedAt(1, -6)}`
const checkHold = `${as('s')}
SELECT fx.call('s', fx.mat_sql(1));
INSERT INTO public.guard_request_licence_holds (request_id, kind, first_blocked_at, last_blocked_at) VALUES (fx.rq(1), 'return', now() - interval '2 days', now() - interval '1 day');
SELECT fx.exec('s', $q$UPDATE public.employees SET status = 'on_duty' WHERE id = fx.g(1); UPDATE public.employees SET status = 'swap_day_off' WHERE id = fx.g(1)$q$);
CREATE TEMP TABLE h1 AS SELECT fx.call('s', fx.cron_sql()) AS r;
${assert(`(SELECT r FROM h1) NOT LIKE '%auto_returned%' AND fx.status(1) = 'swap_day_off'`, 'HOLD: the old request must not return him from a different leave through its leftover return hold')}
${assert(`fx.holds(1) = 0`, 'HOLD: the stale return hold must be cleaned')}`

// R1-B4: the deferral of a request admitted only through its bound retry row belongs to that approval
const setupDef = `${armsWorld}\n${fkAudit}\n${seedAt(1, -4, 'transfer')}\n${toD2}`
const checkDef = `${threeSessions}
${retryRow(1)}
SELECT fx.exec('s2', 'SET statement_timeout = 3000');
SELECT fx.exec('s1', 'BEGIN');
${holdSql('s1', `SELECT id::text FROM public.employees WHERE id = fx.g(1) FOR UPDATE`)}
SELECT fx.send('s2', 'w', fx.cron_sql());
SELECT fx.finish('s2', 'w');
SELECT fx.exec('s1', 'ROLLBACK');
${assert(`${out('w')} = 'ok' AND ${deferrals(`request_id = fx.rq(1)`)} = 1`, 'DEF: a transfer admitted through its retry row, whose guard is locked, gets a deferral row')}
${reapproveSql(1)}
CREATE TEMP TABLE d3 AS SELECT fx.call('s', fx.cron_sql()) AS r;
${assert(`(SELECT r FROM d3) NOT LIKE '%materialized%' AND fx.movements(1) = 0 AND ${deferrals()} = 0`, 'DEF: the re-approved transfer must NOT be materialized past the catch-up through the deferral row of the old approval, and the row must be gone')}`

// R1-B5: the retry written for an item that lost its locks carries the approval it was selected with
const setupStamp = `${armsWorld}\n${fkAudit}\n${seedAt(1, -6, 'transfer')}\n${seedAt(2, -4, 'transfer')}\n${toD2}`
const checkStamp = `${threeSessions}
${as('s3')}
${retryRow(1)}
${retryRow(2)}
SELECT fx.exec('s2', 'SET statement_timeout = 5000');
SELECT fx.exec('s1', 'BEGIN');
${holdSql('s1', `SELECT id::text FROM public.employees WHERE id = fx.g(1) FOR UPDATE`)}
SELECT fx.send('s2', 'w', fx.cron_sql());
SELECT fx.wait_blocked('s2', 's1');
${reapproveSql(2)}
SELECT fx.exec('s3', 'BEGIN');
${holdRequest('s3', 'UPDATE', 2)}
SELECT fx.finish('s2', 'w');
SELECT fx.exec('s1', 'ROLLBACK');
SELECT fx.exec('s3', 'ROLLBACK');
${assert(`${out('w')} = 'ok'`, 'STAMP: the run must end normally')}
CREATE TEMP TABLE b5 AS SELECT fx.call('s', fx.cron_sql()) AS r;
${assert(`(SELECT r FROM b5) NOT LIKE '%materialized:' || fx.rq(2)::text || '%' AND fx.movements(2) = 0 AND ${anyRetry(2)} = 0`, 'STAMP: a request re-approved while the run waited, and locked at its turn, must NOT inherit a retry row written for the old approval')}`

// R1-B6: both EWL01 handlers keep the item selectable when the hold insert loses its lock (an expired licence in enforce, the request locked FOR UPDATE by a waiter
// that gets it when the refused item's sub-transaction releases its locks)
const ewlSleep = (name, args) => `CREATE OR REPLACE FUNCTION public.${name}(${args}) RETURNS text LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(1.2); RETURN NULL; END $$;`
const ewlReturnInject = `${ewlSleep('licence_dayoff_chain_proof', 'p_request_id uuid, p_employee_id uuid, p_new_det uuid, p_undo boolean')}`
// the hold insert loses its lock (an arm-only trigger raises 55P03: whether a waiter wakes before the handler's key share is a race, the handler's answer is what is judged)
const ewlMaterializeInject = `CREATE FUNCTION fx.hold_trap() RETURNS trigger LANGUAGE plpgsql AS $f$
BEGIN
  IF NEW.kind = 'materialize' THEN
    RAISE EXCEPTION USING ERRCODE = '55P03', MESSAGE = 'arm: simulated lock failure on the hold insert';
  END IF;
  RETURN NEW;
END $f$;
CREATE TRIGGER hold_trap BEFORE INSERT ON public.guard_request_licence_holds FOR EACH ROW EXECUTE FUNCTION fx.hold_trap();`
const ewlQueue = `SELECT fx.exec('s2', 'SET statement_timeout = 6000');
SELECT fx.send('s2', 'w', fx.cron_sql());
SELECT pg_sleep(0.4);
SELECT fx.exec('s1', 'BEGIN');
SELECT fx.send('s1', 'q', format('SELECT id::text FROM public.guard_requests WHERE id = %L FOR UPDATE', fx.rq(1)));
SELECT fx.wait_blocked('s1', 's2');
SELECT fx.finish('s2', 'w');
SELECT fx.finish('s1', 'q');
SELECT fx.exec('s1', 'ROLLBACK');`
const checkEwlReturn = `${threeSessions}
SELECT fx.call('s', fx.mat_sql(1));
UPDATE public.licence_applied_ops SET superseded_at = now() WHERE employee_id = fx.g(1);
UPDATE public.employees SET license_expiry_date = '2020-01-01' WHERE id = fx.g(1);
UPDATE public.licence_posting_settings SET mode = 'enforce';
-- the handler's first statement deletes the refused return from the run's temp table: a pre-made one with a slow delete trigger gives the waiter time to get the lock the
-- refused item released (otherwise the handler's NOWAIT races the waiter's wake-up and sometimes wins)
CREATE FUNCTION fx.slow_delete() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN PERFORM pg_sleep(0.3); RETURN OLD; END $f$;
SELECT fx.exec('s2', $q$CREATE TEMP TABLE tmp_returned_guards (subject_guard_id uuid, request_id uuid, request_type text, start_date date, movement_id uuid, status_seen bigint)$q$);
SELECT fx.exec('s2', $q$CREATE TRIGGER slow BEFORE DELETE ON tmp_returned_guards FOR EACH ROW EXECUTE FUNCTION fx.slow_delete()$q$);
${ewlQueue}
${assert(`${out('w')} = 'ok' AND ${detail('w')} NOT LIKE '%auto_returned%' AND fx.status(1) = 'swap_day_off'`, 'EWR: the refused return must not abort the run or return him')}
${assert(`${retries('return', 'busy', 1)} = 1`, 'EWR: a return hold that lost its lock must leave a busy retry row (the return is otherwise never selected again once its window is over)')}`
const setupEwlMat = `${armsWorld}\n${fkAudit}\n${seedAt(1, 0, 'transfer')}\n${toD2}`
const checkEwlMat = `${as('s')}\n${as('s2')}
UPDATE public.employees SET license_expiry_date = '2020-01-01' WHERE id = fx.g(1);
UPDATE public.licence_posting_settings SET mode = 'enforce';
SELECT fx.exec('s2', 'SET statement_timeout = 6000');
SELECT fx.send('s2', 'w', fx.cron_sql());
SELECT fx.finish('s2', 'w');
${assert(`${out('w')} = 'ok' AND ${detail('w')} NOT LIKE '%materialized%' AND fx.movements(1) = 0`, 'EWM: the refused transfer must not abort the run')}
${assert(`${retries('materialize', 'busy', 1)} = 1`, 'EWM: a materialize hold that lost its lock must leave a busy retry row (the request is otherwise never selected again once its window is over)')}`

// R3-B1 (was R2-B1): no backfill; the migration refuses to apply while an unstamped deferral of an approved request exists
const M_NO_STAMP_GUARD = ['IF v_n > 0 THEN', 'IF false THEN']
const M_GUARD_ANY_STATUS = ["\n  AND    gr.status = 'approved' AND gr.materialized_movement_id IS NULL;", ';']   // R4-B1
const setupUnstamped = `${armsWorld}\n${fkAudit}\n${seedAt(1, -4, 'transfer')}
INSERT INTO public.guard_request_materialize_deferrals (request_id, last_sqlstate) VALUES (fx.rq(1), 'EWT04');`
// allowed: only rows whose request has a NULL approved_at (the legacy state; the new code writes them NULL-stamped), applied twice (the re-run after deploy)
const setupNullDeferral = `${armsWorld}\n${fkAudit}\n${seedAt(1, -4, 'transfer')}
UPDATE public.guard_requests SET approved_at = NULL WHERE id = fx.rq(1);
INSERT INTO public.guard_request_materialize_deferrals (request_id, last_sqlstate) VALUES (fx.rq(1), 'EWT04');`
const checkAppliedAnyway = `${assert(`${deferrals()} = 1`, 'UD: the control applies the migration over the unstamped row')}`
const checkNullDeferral = `${assert(`${deferrals('approved_at IS NULL')} = 1`, 'ND: the NULL-stamped deferral of the NULL-approved request must be left as it is (no backfill)')}`

// R2-B2: an approved request with a NULL approved_at (legacy) is judged as on the base: it materializes
const M_NULL_EQ = ['AND gr.request_type = r.rtype AND gr.approved_at IS NOT DISTINCT FROM r.appr', 'AND gr.request_type = r.rtype AND gr.approved_at = r.appr']
const setupNullStamp = `${armsWorld}\n${seedAt(1, 0)}\nUPDATE public.guard_requests SET approved_at = NULL;`
const checkNullStamp = `${as('s')}
CREATE TEMP TABLE ns AS SELECT fx.call('s', fx.cron_sql()) AS r;
${assert(`(SELECT r FROM ns) LIKE '%materialized:' || fx.rq(1)::text || '%' AND fx.movements(1) = 1`, 'NS: an approved request with a NULL approved_at must still be materialized (the stamp comparison is null-safe)')}`

// R2-B3: a return hold is told apart from a later leave by the guard's status-audit position, not by a transaction-start timestamp
const M_NO_HOLD_ID = [/\b(h|ha|hg)\.status_seen IS NOT NULL/g, 'false']
const checkHoldId = `${as('s')}
SELECT fx.call('s', fx.mat_sql(1));
INSERT INTO public.guard_request_licence_holds (request_id, kind, first_blocked_at, last_blocked_at, status_seen)
  VALUES (fx.rq(1), 'return', now() - interval '2 days', now() + interval '1 hour', (SELECT COALESCE(max(id), 0) FROM public.employees_status_audit WHERE employee_id = fx.g(1)));
SELECT fx.exec('s', $q$UPDATE public.employees SET status = 'on_duty' WHERE id = fx.g(1); UPDATE public.employees SET status = 'swap_day_off' WHERE id = fx.g(1)$q$);
CREATE TEMP TABLE hi AS SELECT fx.call('s', fx.cron_sql()) AS r;
${assert(`(SELECT r FROM hi) NOT LIKE '%auto_returned%' AND fx.status(1) = 'swap_day_off'`, 'HOLDID: a status change recorded with a timestamp older than the hold (an HR transaction opened before the cron) must still end the hold')}
${assert(`fx.holds(1) = 0`, 'HOLDID: the stale return hold must be cleaned')}`

const mgAt = (iso) => midnightWait(`'${iso}'::timestamptz`)
const checkMidnightGuard = `
${assert(`${mgAt('2026-12-09T23:59:29+08')} = 0 AND ${mgAt('2026-12-09T12:00:00+08')} = 0 AND ${mgAt('2026-12-10T00:00:00+08')} = 0 AND ${mgAt('2026-12-10T00:00:30+08')} = 0`, 'MG0: no wait at 23:59:29 (31 s left), at noon, or just after midnight')}
${assert(`round(${mgAt('2026-12-09T23:59:30.5+08')}, 1) = 30.5 AND round(${mgAt('2026-12-09T23:59:59+08')}, 1) = 2.0`, 'MG1: from 30 s before midnight the wait ends 1 s after it (also across a month end)')}
${assert(`round(${mgAt('2026-12-31T23:59:50+08')}, 1) = 11.0`, 'MG2: the last night of a year waits too')}`

export default {
  fixture: race.fixture,
  template: race.template,
  payload,
  arms: [
    { name: 'R. a due return whose request is held by another session: the run ends normally, the other returns commit, one busy retry row',
      setup: `${armsWorld}\n${seed(1)}\n${seed(2)}\n${seed(3)}`, check: checkR, expect: 'pass' },
    { name: 'R control: the #2658 body waits out the statement timeout and rolls the whole night back (the arm bites)',
      setup: `${armsWorld}\n${seed(1)}\n${seed(2)}\n${seed(3)}`, payload: payloadOld, check: checkR, expectError: 'canceling statement due to statement timeout', alsoExpect: 'must end normally' },
    { name: 'L. the run lock: an overlapping call returns nothing at once and writes nothing',
      setup: `${armsWorld}\n${seed(1)}`, check: checkL, expect: 'pass' },
    { name: 'L control: without the run lock the second call waits on the first one\'s guard row and writes a retry row (the arm bites)',
      setup: `${armsWorld}\n${seed(1)}`, payload: payloadNoRunLock, check: checkL, expectError: 'must return at once' },
    { name: 'B. the blocked pass is per item: a request held FOR UPDATE gets a retry row without a wait, the next run reports it once',
      setup: `${armsWorld}\n${fkAudit}\n${seedOut(1)}\n${seedOut(2)}`, check: checkB, expect: 'pass' },
    { name: 'B control: the #2658 batch statement waits for the held request (the arm bites)',
      setup: `${armsWorld}\n${fkAudit}\n${seedOut(1)}\n${seedOut(2)}`, payload: payloadOld, check: checkB, expectError: 'canceling statement due to statement timeout', alsoExpect: 'must end normally' },

    // ---- group 1 ----
    { name: 'MG. an arm never starts in the last 30 s before Manila midnight: it waits until just after it, and not at all at any other time',
      setup: armsWorld, check: checkMidnightGuard, expect: 'pass' },
    { name: 'N swap. a return skipped for a later running movement (night 1) is returned on night 2 by the retry row, exactly once',
      setup: setup1, check: bindCheck('', returnedAfter), expect: 'pass' },
    { name: 'N swap control: without the retry write the request falls out of its window and is never returned (the arm bites)',
      setup: setup1, payload: mutatedPayload(M_NO_RETRY_WRITE), check: bindCheck('', returnedAfter), expectError: 'night 1 must skip the return silently' },
    { name: 'N consecutive. skipped nights 1 and 2 (the 2-day window, retry count 2), returned on night 3',
      setup: `${armsWorld}\n${seedAt(1, -5, 'consecutive_day_off')}`, check: checkConsec, expect: 'pass' },
    { name: 'N consecutive control: with the 1-day (swap) window the consecutive leave returns on night 2 (the arm bites)',
      setup: `${armsWorld}\n${seedAt(1, -5, 'consecutive_day_off')}`, payload: mutatedPayload(M_SWAP_WINDOW), check: checkConsec, expectError: 'night 2 must still skip' },
    { name: 'B1. binding: away and back to the same day-off between the nights (valid licence) ends the retry row: not returned',
      setup: setup1, check: bindCheck(away, heldAfter(1)), expect: 'pass' },
    { name: 'B1 control: without the status-audit term the old row returns him from the new leave (the arm bites)',
      setup: setup1, payload: mutatedPayload(M_AUDIT), check: bindCheck(away, heldAfter(1)), expectError: 'must NOT be returned from the old retry row' },
    { name: 'B2. binding: cancel and re-approval (re-materialized, a new movement) ends the retry row',
      setup: setup1, check: bindCheck(reapprove, heldAfter(1)), expect: 'pass' },
    { name: 'B2 control: without the movement binding the old row returns him (the arm bites)',
      setup: setup1, payload: mutatedPayload(M_MOVE), check: bindCheck(reapprove, heldAfter(1)), expectError: 'must NOT be returned from the old retry row' },
    { name: 'B3. binding: the request reassigned to another guard (on the same day-off) ends the retry row: the other guard is not returned',
      setup: setup1g2, check: bindCheck(reassign, heldAfter(2)), expect: 'pass' },
    { name: 'B3 control: without the guard binding the other guard is returned from the old row (the arm bites)',
      setup: setup1g2, payload: mutatedPayload(M_GUARD), check: bindCheck(reassign, heldAfter(2)), expectError: 'must NOT be returned from the old retry row' },
    { name: 'B4. binding: the request re-dated out of its window ends the retry row',
      setup: setup1, check: bindCheck(redate, heldAfter(1)), expect: 'pass' },
    { name: 'B4 control: without the start-date binding the old row returns him (the arm bites)',
      setup: setup1, payload: mutatedPayload(M_START), check: bindCheck(redate, heldAfter(1)), expectError: 'must NOT be returned from the old retry row' },
    { name: 'D. a same-night deferral (the chain proof asks to wait) keeps a valid-licence guard on leave one night, then returns him; no hold, no notice',
      setup: setupDefer, inject: deferInject, check: checkDefer, expect: 'pass' },
    { name: 'D control: without the defer branch he is returned on night 1 (the arm bites)',
      setup: setupDefer, payload: mutatedPayload(M_NO_DEFER), inject: deferInject, check: checkDefer, expectError: 'a deferred return must keep the guard on leave' },

    // ---- group 2 ----
    { name: 'MR allow. a request deferred as busy on the last catch-up day is materialized the next night through its retry row',
      setup: `${armsWorld}\n${fkAudit}\n${seedAt(1, -3)}`, check: checkMatAllow, expect: 'pass' },
    { name: 'MR allow control: without the retry term in the eligibility union it is never materialized (the arm bites)',
      setup: `${armsWorld}\n${fkAudit}\n${seedAt(1, -3)}`, payload: mutatedPayload(M_NO_UNION), check: checkMatAllow, expectError: 'must be materialized through the retry row' },
    { name: 'MR deny. a request un-approved and re-approved between the nights is NOT materialized from the old retry row',
      setup: `${armsWorld}\n${fkAudit}\n${seedAt(1, -3)}`, check: checkMatDeny, expect: 'pass' },
    { name: 'MR deny control: without the approval-stamp binding the old row materializes it (the arm bites)',
      setup: `${armsWorld}\n${fkAudit}\n${seedAt(1, -3)}`, payload: mutatedPayload(M_APPROVED), check: checkMatDeny, expectError: 'must NOT be materialized past the catch-up' },
    { name: 'MX swap. a swap retry row past its floor expires with one crumb',
      setup: `${armsWorld}\n${fkAudit}\n${seedAt(1, -5)}`, check: checkMatExpireSwap, expect: 'pass' },
    { name: 'MX swap control: without the expiry of retry rows the row and the request linger (the arm bites)',
      setup: `${armsWorld}\n${fkAudit}\n${seedAt(1, -5)}`, payload: mutatedPayload(M_NO_EXPIRE), check: checkMatExpireSwap, expectError: 'must expire' },
    { name: 'MX transfer. a stale (re-approved) transfer retry row is deleted and the never-expiring transfer is not materialized',
      setup: setupTransfer, check: checkMatExpireTransfer, expect: 'pass' },
    { name: 'MX transfer control: without the approval-stamp binding the stale row keeps the transfer eligible forever (the arm bites)',
      setup: setupTransfer, payload: mutatedPayload(M_APPROVED), check: checkMatExpireTransfer, expectError: 'stale transfer retry row' },

    // ---- group 3 ----
    { name: 'M1. a due request held FOR NO KEY UPDATE: key share admitted, deferral row and breadcrumb written, the others committed',
      setup: setupM, check: checkM1, expect: 'pass' },
    { name: 'M1 control: the #2658 body waits out the statement timeout (the arm bites)',
      setup: setupM, payload: payloadOld, check: checkM1, expectError: TIMEOUT57014, alsoExpect: 'must end normally' },
    { name: 'M2. a due request held FOR UPDATE: the NOWAIT key share fails at once, a busy retry row, the run never waits again',
      setup: setupM, check: checkM2, expect: 'pass' },
    { name: 'M2 control: without NOWAIT the run is seen waiting a second time (the arm bites)',
      setup: setupM, payload: mutatedPayload(M_NO_NOWAIT), check: checkM2, expectError: 'must not wait again' },
    { name: 'SUB. ten due requests of one submitter whose auth.users row is locked: one wait, ten deferred, the unrelated return committed',
      setup: setupSub, check: checkSub, expect: 'pass' },
    { name: 'SUB control: without the submitter memo ten 1 s waits exceed the timeout (the arm bites)',
      setup: setupSub, payload: mutatedPayload(M_NO_USER_MEMO), check: checkSub, expectError: TIMEOUT57014, alsoExpect: 'must end normally' },
    { name: 'CAP. nine contended guards: the waits stop at the 6 s cap, all deferred, the unrelated return committed, inside 8 s',
      setup: setupCap, check: checkCap, expect: 'pass' },
    { name: 'CAP control: without the cap nine 1 s waits exceed the 8 s budget (the arm bites)',
      setup: setupCap, payload: mutatedPayload(M_NO_CAP), check: checkCap, expectError: TIMEOUT57014, alsoExpect: 'must not roll the night back' },
    { name: 'G. three due requests of one locked guard wait once (memo)',
      setup: setupG, check: checkG, expect: 'pass' },
    { name: 'G control: without the guard memo 3 x 1 s exceeds the 2.5 s timeout (the arm bites)',
      setup: setupG, payload: mutatedPayload(M_NO_GUARD_MEMO), check: checkG, expectError: TIMEOUT57014, alsoExpect: 'wait ONCE' },
    { name: 'S. two transfers onto a locked store (the real closed-store helper): one wait of at most 1 s, both deferred',
      setup: setupS, inject: injectRealHelper, check: checkS, expect: 'pass' },
    { name: 'S control: the #2658 body waits the helper\'s 5 s per request (the arm bites)',
      setup: setupS, payload: payloadOld, inject: injectRealHelper, check: checkS, expectError: TIMEOUT57014, alsoExpect: 'must not roll the night back' },
    { name: 'CL. stale deferral and hold rows held by another session are skipped without waiting, cleaned by the next run',
      setup: setupCleanup, check: checkCleanup, expect: 'pass' },
    { name: 'CL control: the #2658 cleanups wait for the held rows (the arm bites)',
      setup: setupCleanup, payload: payloadOld, check: checkCleanup, expectError: TIMEOUT57014, alsoExpect: 'must skip rows' },
    { name: 'EH. the end-of-run return-hold cleanup skips a hold another session holds: the run commits and the return is kept',
      setup: setupEnd, check: checkEnd, expect: 'pass' },
    { name: 'EH control: the #2658 end cleanup waits for the held hold and rolls the whole run back (the arm bites)',
      setup: setupEnd, payload: payloadOld, check: checkEnd, expectError: TIMEOUT57014, alsoExpect: 'must skip a hold' },
    { name: 'EW. a lock failure inside the EWT02 handler is caught: no event, one busy retry row, the other request materialized',
      setup: setupEwt, inject: ewt02Inject, check: checkEwt, expect: 'pass' },
    { name: 'EW control: the #2658 handler has no nested block, the failure aborts the run (the arm bites)',
      setup: setupEwt, payload: payloadOld, inject: ewt02Inject, check: checkEwt, expectError: 'simulated lock failure' },

    // ---- group 4 ----
    { name: 'PRIV. the cron owned by a role without UPDATE on auth.users still materializes: no submitter pre-lock',
      setup: setupPriv, inject: privInject, check: checkPriv, expect: 'pass' },
    { name: 'PRIV control: without the insufficient_privilege block the 42501 aborts the run (the arm bites)',
      setup: setupPriv, payload: mutatedPayload(M_NO_PRIV), inject: privInject, check: checkPriv, expectError: 'permission denied' },

    // ---- group 5 ----
    { name: 'V1. a candidate whose guard went back on duty mid-pass emits nothing',
      setup: setupOut2, inject: midPassInject(`PERFORM set_config('session_replication_role', 'replica', true); UPDATE public.employees SET status = 'on_duty' WHERE id = fx.g(2); PERFORM set_config('session_replication_role', 'origin', true);`), check: checkMid, expect: 'pass' },
    { name: 'V1 control: the #2658 batch statement emits the stale event (the arm bites)',
      setup: setupOut2, payload: payloadOld, inject: midPassInject(`PERFORM set_config('session_replication_role', 'replica', true); UPDATE public.employees SET status = 'on_duty' WHERE id = fx.g(2); PERFORM set_config('session_replication_role', 'origin', true);`), check: checkMid, expectError: 'must emit nothing' },
    { name: 'V2. a candidate request cancelled mid-pass emits nothing',
      setup: setupOut2, inject: midPassInject(`UPDATE public.guard_requests SET status = 'cancelled' WHERE id = fx.rq(2);`), check: checkMid, expect: 'pass' },
    { name: 'V2 control: the #2658 batch statement emits the stale event (the arm bites)',
      setup: setupOut2, payload: payloadOld, inject: midPassInject(`UPDATE public.guard_requests SET status = 'cancelled' WHERE id = fx.rq(2);`), check: checkMid, expectError: 'must emit nothing' },
    { name: 'OV. two overlapping runs in separate sessions: the second does nothing, one breadcrumb and one event per request',
      setup: setupOut2, check: checkOverlap, expect: 'pass' },
    { name: 'OV control: without the run lock the second run writes retry rows for requests the first is breadcrumbing (the arm bites)',
      setup: setupOut2, payload: payloadNoRunLock, check: checkOverlap, expectError: 'must do nothing' },

    // ---- group 6 ----
    { name: 'W. a standalone day-off filed while the run waits for the guard lock: the older request is skipped',
      setup: `${armsWorld}\n${seed(1)}`, check: checkW, expect: 'pass' },
    { name: 'W control: the loop without the later-movement check returns him (the arm bites)',
      setup: `${armsWorld}\n${seed(1)}`, payload: mutatedPayload(M_NO_LATER), check: checkW, expectError: 'must keep the older request from returning him' },
    { name: 'CS. the closed-store pass is per item: the free request is reported, the held one gets a retry row, the next run reports it once',
      setup: setupClosed, inject: injectRealHelper, check: checkClosed, expect: 'pass' },
    { name: 'CS control: the #2658 batch statement waits for the held request (the arm bites)',
      setup: setupClosed, payload: payloadOld, inject: injectRealHelper, check: checkClosed, expectError: TIMEOUT57014, alsoExpect: 'must end normally' },

    // ---- group 7: review round 1 ----
    { name: 'RE. a request cancelled, and another materialized by an admin, while the run waits for its request lock: skipped silently, no abort, no second event',
      setup: setupM, check: checkRe, expect: 'pass' },
    { name: 'RE control: without the re-read under the locks the helper raises P0001 for the cancelled request and the night rolls back (the arm bites)',
      setup: setupM, payload: mutatedPayload(M_NO_REREAD), check: checkRe, expectError: 'must end normally when a request is cancelled while its pre-lock waits' },
    { name: 'CAPI. three successive pre-lock waits of one item (6 s cap, 4 s per-wait bound): the last is cut to what is left of the cap, the run stays inside the statement timeout',
      setup: setupCapItem, payload: mutatedPayload(...M_WAIT_4S), check: checkCapItem, expect: 'pass' },
    { name: 'CAPI control: with a flat 4 s bound per pre-lock the third wait runs past the statement timeout (the arm bites)',
      setup: setupCapItem, payload: mutatedPayload(...M_WAIT_4S, M_NO_REMAINING), check: checkCapItem, expectError: TIMEOUT57014, alsoExpect: 'must not run past the statement timeout' },
    { name: 'CAPR. two successive pre-lock waits of one return (scaled cap 4 s, 4 s per-wait bound): the second is cut to what is left of the cap',
      setup: `${armsWorld}\n${seed(1)}`, payload: mutatedPayload(M_CAP_4S, ...M_WAIT_4S), check: checkCapReturn, expect: 'pass' },
    { name: 'CAPR control: with a flat 4 s bound per pre-lock the second wait runs past the statement timeout (the arm bites)',
      setup: `${armsWorld}\n${seed(1)}`, payload: mutatedPayload(M_CAP_4S, ...M_WAIT_4S, M_NO_REMAINING), check: checkCapReturn, expectError: TIMEOUT57014, alsoExpect: 'must not run past the statement timeout' },
    { name: 'SM. a transfer whose FOR SHARE on a store timed out does not defer a day-off at the same store (compatible FOR KEY SHARE)',
      setup: setupSm, check: checkSm, expect: 'pass' },
    { name: 'SM control: with one memo for both lock strengths the day-off is deferred without trying its lock (the arm bites)',
      setup: setupSm, payload: mutatedPayload(M_SHARE_MEMO), check: checkSm, expectError: 'must still be materialized' },
    { name: 'HOLD. a leftover return hold of a leave that ended (away and back to the same day-off) does not return him again and is cleaned',
      setup: setupHold, check: checkHold, expect: 'pass' },
    { name: 'HOLD control: without the status-change term the hold of the old leave returns him from the new one (the arm bites)',
      setup: setupHold, payload: mutatedPayload(M_NO_HOLD_LEAVE), check: checkHold, expectError: 'must not return him from a different leave' },
    { name: 'DEF. the deferral row of a request admitted through its bound retry row does not outlive that approval (undone and re-approved)',
      setup: setupDef, check: checkDef, expect: 'pass' },
    { name: 'DEF control: without the approval stamp on the deferral row the re-approved request is materialized through it (the arm bites)',
      setup: setupDef, payload: mutatedPayload(M_NO_DEFER_STAMP_READ, M_NO_DEFER_STAMP_CLEAN), check: checkDef, expectError: 'must NOT be materialized past the catch-up through the deferral row' },
    { name: 'STAMP. a retry row is never written for an approval the run did not select (re-approved while the run waited, request then locked FOR UPDATE)',
      setup: setupStamp, check: checkStamp, expect: 'pass' },
    { name: 'STAMP control: a writer that reads the current approval attaches the retry to the new approval, which is then materialized (the arm bites)',
      setup: setupStamp, payload: mutatedPayload(M_NO_WRITE_STAMP), check: checkStamp, expectError: 'must NOT inherit a retry row written for the old approval' },
    { name: 'EWR. a return hold that loses its lock to a waiter leaves a busy retry row',
      setup: `${armsWorld}\n${fkAudit}\n${seed(1)}`, inject: ewlReturnInject, check: checkEwlReturn, expect: 'pass' },
    { name: 'EWR control: without the retry write the refused return is forgotten (the arm bites)',
      setup: `${armsWorld}\n${fkAudit}\n${seed(1)}`, payload: mutatedPayload(M_NO_EWL_RET_RETRY), inject: ewlReturnInject, check: checkEwlReturn, expectError: 'must leave a busy retry row' },
    { name: 'EWM. a materialize hold that loses its lock to a waiter leaves a busy retry row',
      setup: setupEwlMat, inject: ewlMaterializeInject, check: checkEwlMat, expect: 'pass' },
    { name: 'EWM control: without the retry write the refused transfer is forgotten (the arm bites)',
      setup: setupEwlMat, payload: mutatedPayload(M_NO_EWL_MAT_RETRY), inject: ewlMaterializeInject, check: checkEwlMat, expectError: 'must leave a busy retry row' },
    { name: 'UD. a deferral row without a stamp, of an approved request, makes the migration refuse to apply',
      setup: setupUnstamped, expectError: 'unstamped deferral row(s) of approved, unmaterialized requests' },
    { name: 'UD control: without the guard the same table applies (the arm bites)',
      setup: setupUnstamped, payload: mutatedPayload(M_NO_STAMP_GUARD), check: checkAppliedAnyway, expect: 'pass' },
    { name: 'UD2 control: a guard that counts the rows of a CANCELLED request (approved_at kept) refuses to apply over a harmless row (the arm bites)',
      setup: setupCleanup, payload: mutatedPayload(M_GUARD_ANY_STATUS), check: checkAppliedAnyway, expectError: 'unstamped deferral row(s)' },
    { name: 'ND. an empty table, and a table with only rows of NULL-approved requests, apply (twice: the re-run after deploy)',
      setup: setupNullDeferral, payload: assemble(`${NEW_BLOCK}\n${NEW_BLOCK}`), check: checkNullDeferral, expect: 'pass' },
    { name: 'NS. an approved request with a NULL approved_at still materializes',
      setup: setupNullStamp, check: checkNullStamp, expect: 'pass' },
    { name: 'NS control: a plain = on the stamp skips the legacy request every night (the arm bites)',
      setup: setupNullStamp, payload: mutatedPayload(M_NULL_EQ), check: checkNullStamp, expectError: 'comparison is null-safe' },
    { name: 'HOLDID. a status change stamped before the hold (older transaction) still ends the return hold, told by status-audit id',
      setup: setupHold, check: checkHoldId, expect: 'pass' },
    { name: 'HOLDID control: with the timestamp rule only the old hold returns him from the new leave (the arm bites)',
      setup: setupHold, payload: mutatedPayload(M_NO_HOLD_ID), check: checkHoldId, expectError: 'must still end the hold' },
  ],
}

// shared with scripts/sql-arms/20270113100200-dayoff-return-mixed-chain.mjs (the same world and payload pieces)
export { NEW_BLOCK, assemble, armsWorld, mutatedPayload, TODAY, D2 }
