// scripts/sql-arms/20261217100000-beyond12-reminder-claim.mjs
// Beyond 12 Hours: the two-session proofs of the 24 h "still Initial" claim (plan docs/superpowers/plans/2026-11-17-beyond-12-audit-reminder.md,
// section 1.6 and section 5). The single-session behaviour (stamps, reason, the output columns, grants) is proved in
// supabase/tests/beyond_12_reopen_reason_and_stamps.test.sql; this file proves what only two overlapping transactions can show.
//
// WORLD. The same minimal world as 20261205100100-beyond12-concurrency.mjs (its fixture is imported, not copied). The payload is the THREE real
// migration files (columns, RPCs, then THIS migration 20261217100000), so the functions under test are the shipped text. The existing arms keep
// loading the old two files explicitly and are untouched.
//
// ARMS (race arms gate s2 on s1 really holding a write lock; the CONTROL breaks the shipped claim and must FAIL the check):
//   1  two simultaneous claims of 3 over 6 overdue reports -> every report is claimed exactly once, three each (FOR UPDATE SKIP LOCKED)
//      CONTROL: without the lock and the re-check on the UPDATE both sessions claim the same three
//   2a a claim racing an edit that FINALIZES the report (the edit holds the row) -> the claim skips it: finalized, never marked, no error
//   2b the edit racing a claim that holds the row -> the edit waits, then finalizes: claimed-then-finalized, no error
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import fs from 'node:fs'
import base from './20261205100100-beyond12-concurrency.mjs'

const COLS = fs.readFileSync('supabase/migrations/20261205100000_beyond_12_supervisor_columns.sql', 'utf8')
const RPCS = fs.readFileSync('supabase/migrations/20261205100100_beyond_12_supervisor_rpcs.sql', 'utf8')
const NEW = fs.readFileSync('supabase/migrations/20261217100000_beyond_12_reopen_reason_and_stamps.sql', 'utf8')

// A control mutates ONE function of the migration and must hit exactly once, or it could silently equal the real migration.
function inFn(sql, name, re, to, what) {
  const head = sql.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`)
  if (head < 0) throw new Error(`control "${what}": function ${name} not found`)
  const end = sql.indexOf('\n$fn$;', head)
  if (end < 0) throw new Error(`control "${what}": end of ${name} not found`)
  const body = sql.slice(head, end)
  const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`
  const hits = body.match(new RegExp(re.source, flags))
  if (!hits || hits.length !== 1) throw new Error(`control "${what}": expected exactly one match for ${re} in ${name}, got ${hits ? hits.length : 0}`)
  return sql.slice(0, head) + body.replace(re, to) + sql.slice(end)
}
const noSkipLocked = inFn(NEW, 'beyond12_claim_overdue_initials', /\s+FOR UPDATE SKIP LOCKED\)/, ')', 'FOR UPDATE SKIP LOCKED')
const noRecheck = inFn(noSkipLocked, 'beyond12_claim_overdue_initials', /\s+AND b\.stage = 'initial' AND b\.initial_reminder_at IS NULL\s+RETURNING/, '\n  RETURNING', 'the re-check on the UPDATE')

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const U_SUP = 3
const G1 = 111, G2 = 112, G3 = 113, G4 = 114, G5 = 115, G6 = 116
const D1 = 501
const C = (n) => id(700 + n)

const PAYLOAD = `${COLS}\n${RPCS}\n${NEW}`

const asAuth = (n) => `RESET ROLE; SET ROLE authenticated; SELECT set_config('request.jwt.claims', '{"sub":"${id(n)}","role":"authenticated"}', false);`
const asService = 'RESET ROLE; SET ROLE service_role;'
const reset = 'RESET ROLE; SELECT set_config(\'request.jwt.claims\', \'\', false);'
const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`

const full = (guard, recalled, day = '2026-11-14') => JSON.stringify({
  report_type: 'beyond_12_hours', guard_id: id(guard), incident_date: day, shift: 'night', post_assigned: 'Main Gate', reason: 'Relief did not arrive',
  regular_end_at: `${day}T23:00:00Z`, time_out_at: `${day}T23:34:00Z`, recalled_guard_id: id(recalled), recalled_at: `${day}T22:50:00Z`,
  recalled_time_in_at: `${day}T23:34:00Z`, recalled_duty_end_at: '2026-11-15T11:00:00Z', hazard_pay: true, reported_by_name: 'Race Sup',
})
const rid = (n) => `(SELECT id FROM public.beyond_12_hours WHERE client_submission_id = '${C(n)}')`
const rts = (n) => `(SELECT updated_at FROM public.beyond_12_hours WHERE client_submission_id = '${C(n)}')`

// Files a FULL report at stage Initial through the real RPC (so it can be finalized with an empty edit), then backdates it past 24 h.
const seedOverdueInitial = (n, guard, recalled) => `
${asAuth(U_SUP)}
DO $s$ BEGIN IF public.beyond12_file('${id(D1)}', '${full(guard, recalled)}'::jsonb, 'initial', '${C(n)}', false)->>'status' <> 'created' THEN RAISE EXCEPTION 'seed ${n} not created'; END IF; END $s$;
${reset}
UPDATE public.beyond_12_hours SET created_at = now() - interval '26 hours' WHERE client_submission_id = '${C(n)}';`

// Six overdue Initial rows, one minute apart, straight into the table (the claim reads only stage / filed_via / created_at / the marker).
const seedSix = `
INSERT INTO public.beyond_12_hours (guard_id, submitted_by, report_type, incident_date, stage, filed_via, detachment_id, created_at)
SELECT '${id(G1)}', '${id(U_SUP)}', 'beyond_12_hours', date '2026-10-01' + g, 'initial', 'supervisor', '${id(D1)}', now() - interval '30 hours' - (g || ' minutes')::interval
FROM generate_series(1, 6) g;`

// Records every report a claim returned (status = the report id), or the SQLSTATE when it raised.
const claim = (who, limit) => `DO $x$ BEGIN
  INSERT INTO public.race_results SELECT '${who}', c.report_id::text, NULL FROM public.beyond12_claim_overdue_initials(${limit}) c;
  EXCEPTION WHEN OTHERS THEN INSERT INTO public.race_results VALUES ('${who}', 'ERR ' || SQLSTATE, NULL); END $x$;`
// Finalizes the report with an empty edit (absent keys keep the stored values) and records the answer (SQLSTATE when it raised).
const finalize = (who, n, op) => `DO $x$ DECLARE r jsonb; BEGIN
  r := public.beyond12_update(${rid(n)}, ${rts(n)}, '${id(op)}', '{}'::jsonb, true);
  INSERT INTO public.race_results VALUES ('${who}', r->>'status', NULL);
  EXCEPTION WHEN OTHERS THEN INSERT INTO public.race_results VALUES ('${who}', 'ERR ' || SQLSTATE, NULL); END $x$;`
const claimed = (who) => `(SELECT count(*) FROM public.race_results WHERE session = '${who}' AND status NOT LIKE 'ERR%')`
const errors = `(SELECT count(*) FROM public.race_results WHERE status LIKE 'ERR%')`

// s2 first waits until s1 holds a write lock (an xid): s2 can never get in before s1 and fake the interleaving.
const S2_GATE_XID = `RESET ROLE; DO $g$ DECLARE i int; BEGIN FOR i IN 1..100 LOOP PERFORM pg_stat_clear_snapshot();
  IF EXISTS (SELECT 1 FROM pg_stat_activity WHERE application_name = 'race_s1' AND backend_xid IS NOT NULL) THEN RETURN; END IF; PERFORM pg_sleep(0.1);
  END LOOP; RAISE EXCEPTION 'race setup: s1 never took a write lock'; END $g$;`
// s1 commits only once s2 is seen BLOCKED on it; if s2 never blocks, the race did not happen.
const WAIT_FOR_S2 = `RESET ROLE; DO $w$ DECLARE i int; BEGIN FOR i IN 1..100 LOOP PERFORM pg_stat_clear_snapshot();
  IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))) THEN RETURN; END IF; PERFORM pg_sleep(0.1);
  END LOOP; RAISE EXCEPTION 'race did not happen: s2 never blocked on s1'; END $w$;`

// ---- arm 1: two claims of 3 over six reports; s1 holds its three (uncommitted) while s2 claims
const twoClaims = {
  s1: `BEGIN; ${asService} ${claim('s1', 3)} SELECT pg_sleep(2); COMMIT;`,
  s2: `${S2_GATE_XID} ${asService} ${claim('s2', 3)}`,
}
const twoClaimsCheck = `${assert(`${errors} = 0`, 'claim race: neither claim may raise')}
${assert(`${claimed('s1')} = 3 AND ${claimed('s2')} = 3`, 'claim race: each session claims three reports')}
${assert(`(SELECT count(DISTINCT status) FROM public.race_results WHERE status NOT LIKE 'ERR%') = 6`, 'claim race: every report is claimed exactly once (no report appears in both claims)')}
${assert(`(SELECT count(*) FROM public.beyond_12_hours WHERE initial_reminder_at IS NOT NULL) = 6`, 'claim race: all six reports carry the marker')}`

// ---- arm 2a: the edit holds the row and finalizes it; the claim must skip it
const claimVsFinalize = {
  s1: `BEGIN; ${asAuth(U_SUP)} ${finalize('s1', 50, 950)} SELECT pg_sleep(2); COMMIT;`,
  s2: `${S2_GATE_XID} ${asService} ${claim('s2', 25)}`,
}
const claimVsFinalizeCheck = `${assert(`${errors} = 0`, 'claim vs finalize: nobody raises')}
${assert(`(SELECT status FROM public.race_results WHERE session = 's1') = 'updated'`, 'claim vs finalize: the edit finalizes the report')}
${assert(`${claimed('s2')} = 0`, 'claim vs finalize: the claim skipped the locked report (nothing returned)')}
${assert(`(SELECT stage FROM public.beyond_12_hours WHERE client_submission_id = '${C(50)}') = 'final'`, 'claim vs finalize: the report ends Final')}
${assert(`(SELECT initial_reminder_at IS NULL FROM public.beyond_12_hours WHERE client_submission_id = '${C(50)}')`, 'claim vs finalize: a finalized report was never marked')}`

// ---- arm 2b: the claim holds the row; the edit waits, then finalizes
const finalizeVsClaim = {
  s1: `BEGIN; ${asService} ${claim('s1', 25)} ${WAIT_FOR_S2} COMMIT;`,
  s2: `${S2_GATE_XID} ${asAuth(U_SUP)} ${finalize('s2', 51, 951)}`,
}
const finalizeVsClaimCheck = `${assert(`${errors} = 0`, 'finalize vs claim: nobody raises')}
${assert(`${claimed('s1')} = 1`, 'finalize vs claim: the claim returns the report')}
${assert(`(SELECT status FROM public.race_results WHERE session = 's2') = 'updated'`, 'finalize vs claim: the edit waits for the claim, then finalizes (not stale: a claim leaves updated_at alone)')}
${assert(`(SELECT stage || '/' || (initial_reminder_at IS NOT NULL)::text FROM public.beyond_12_hours WHERE client_submission_id = '${C(51)}') = 'final/true'`, 'finalize vs claim: claimed, then finalized')}`

export default {
  fixture: base.fixture,
  payload: PAYLOAD,
  arms: [
    {
      name: 'SMOKE: the three migrations load; an overdue Initial is claimed once and released back',
      inject: `${seedOverdueInitial(0, G1, G2)}
${asService}
${claim('smoke', 25)}
${reset}`,
      check: `${assert(`${claimed('smoke')} = 1`, 'smoke: the overdue Initial is claimed')}
${assert(`(SELECT count(*) FROM public.beyond12_claim_overdue_initials(25)) = 0`, 'smoke: a second claim returns nothing')}
${assert(`public.beyond12_release_initial_reminder(ARRAY[(SELECT id FROM public.beyond_12_hours WHERE client_submission_id = '${C(0)}')]) = 1`, 'smoke: release gives the marker back')}
${assert(`(SELECT count(*) FROM public.beyond12_claim_overdue_initials(25)) = 1`, 'smoke: a released report is claimed again')}`,
      expect: 'pass',
    },

    { name: 'RACE 1: two simultaneous claims -> every report claimed exactly once, three each', inject: seedSix, race: twoClaims, check: twoClaimsCheck, expect: 'pass' },
    {
      name: 'RACE 1 CONTROL: without FOR UPDATE SKIP LOCKED and the re-check both sessions claim the same reports',
      payload: `${COLS}\n${RPCS}\n${noRecheck}`,
      inject: seedSix, race: twoClaims, check: twoClaimsCheck, expectError: 'claim race',
    },

    { name: 'RACE 2a: a claim racing an edit that finalizes the report skips it (never marked, no error)', inject: seedOverdueInitial(50, G2, G3), race: claimVsFinalize, check: claimVsFinalizeCheck, expect: 'pass' },
    { name: 'RACE 2b: an edit racing a claim waits and finalizes (claimed-then-finalized, no error)', inject: seedOverdueInitial(51, G4, G5), race: finalizeVsClaim, check: finalizeVsClaimCheck, expect: 'pass' },
  ],
}
