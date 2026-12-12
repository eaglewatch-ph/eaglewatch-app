// scripts/sql-arms/20261205100100-beyond12-concurrency.mjs
// Beyond 12 Hours supervisor form: the two-session proofs of the checked RPCs (plan docs/superpowers/plans/2026-11-15-beyond-12-supervisor-form.md,
// R1-5, R1-6, R2-1, R3-10f). The single-session behaviour is proved in supabase/tests/beyond_12_supervisor_rpcs.test.sql; this file proves what
// only two overlapping transactions can show.
//
// WORLD. A minimal copy of what the migrations touch (profiles, employees, detachments, detachment_supervisors, auth.uid(), the two helper
// predicates, the OLD beyond_12_hours with its partial unique index and old policies, a notification_registry stub). The payload is the two REAL
// migration files (columns, then RPCs), so the functions under test are the shipped text, not a copy.
//
// ARMS (every race arm gates s1/s2 so the interleaving really happens; a "CONTROL" breaks one line of the shipped function and must FAIL the check):
//   1  both departments acknowledge at once -> both stand, the report ends 'acknowledged' (row lock on the report)
//   2  an acknowledgement racing an edit that clears acknowledgements -> the ack is answered 'stale', nothing is acknowledged
//   3  an edit racing an acknowledgement -> the edit sees the ack and clears it
//   4  reopen racing the closing acknowledgement -> reopen sees the closed report and reopens it
//   5  an acknowledgement racing a reopen -> the ack (old version) is 'stale', the report stays reopened (CONTROL: acknowledge without its row lock)
//   6  two sessions filing the same incident with different ids -> one created, one duplicate (advisory lock on the incident)
//   7  the same id twice, same incident -> one created, one replayed (never duplicate; lock re-check)
//   8  the same id with a DIFFERENT incident -> one created, one replayed (ON CONFLICT on the partial index)
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import fs from 'node:fs'

const COLS = fs.readFileSync('supabase/migrations/20261205100000_beyond_12_supervisor_columns.sql', 'utf8')
const RPCS = fs.readFileSync('supabase/migrations/20261205100100_beyond_12_supervisor_rpcs.sql', 'utf8')

// A control mutates ONE function of the RPC migration and must hit exactly once, or it could silently equal the real migration.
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
const noAckRowLock = inFn(RPCS, 'beyond12_acknowledge', /SELECT \* INTO r FROM public\.beyond_12_hours b WHERE b\.id = p_id FOR UPDATE;/, 'SELECT * INTO r FROM public.beyond_12_hours b WHERE b.id = p_id;', 'ack row lock')
const noAckStale = inFn(RPCS, 'beyond12_acknowledge', /IF r\.updated_at IS DISTINCT FROM p_expected_updated_at THEN\s*RETURN jsonb_build_object\('status', 'stale', 'id', r\.id\);\s*END IF;/, '', 'ack stale check')
const noUpdateRowLock = inFn(RPCS, 'beyond12_update', /SELECT \* INTO r FROM public\.beyond_12_hours b WHERE b\.id = p_id FOR UPDATE;/, 'SELECT * INTO r FROM public.beyond_12_hours b WHERE b.id = p_id;', 'update row lock')
const noReopenRowLock = inFn(RPCS, 'beyond12_reopen', /SELECT \* INTO r FROM public\.beyond_12_hours b WHERE b\.id = p_id FOR UPDATE;/, 'SELECT * INTO r FROM public.beyond_12_hours b WHERE b.id = p_id;', 'reopen row lock')
const noIncidentLock = inFn(RPCS, 'beyond12_file', /PERFORM pg_advisory_xact_lock\([^;]*\);/, '-- incident lock removed for the control arm', 'incident advisory lock')
const noReplayRecheck = inFn(RPCS, 'beyond12_file', /(PERFORM pg_advisory_xact_lock\(hashtextextended\('beyond12:'[^;]*;\s*)SELECT b\.id, b\.stage INTO v_id, v_stage FROM public\.beyond_12_hours b\s*WHERE b\.client_submission_id = p_client_submission_id AND b\.submitted_by = auth\.uid\(\);\s*IF FOUND THEN\s*RETURN jsonb_build_object\('status', 'replayed', 'id', v_id, 'stage', v_stage\);\s*END IF;/, '$1', 'replay re-check after the lock')
const noOnConflict = inFn(RPCS, 'beyond12_file', /ON CONFLICT \(client_submission_id\) WHERE client_submission_id IS NOT NULL DO NOTHING/, '', 'ON CONFLICT clause')

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const U_DEP = 1, U_MAN = 2, U_SUP = 3, U_ADM = 4        // users
const E_SUP = 101, G1 = 111, G2 = 112, G3 = 113, G4 = 114, G5 = 115, G6 = 116   // employees
const D1 = 501
const C = (n) => id(700 + n)                           // client_submission_ids

const fixture = `
ALTER ROLE service_role BYPASSRLS;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid $$;
GRANT USAGE ON SCHEMA auth TO authenticated, service_role, anon;
-- Mimic Supabase: functions created in public are born executable by every API role (and PUBLIC); the migration's REVOKEs must be what closes them.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
INSERT INTO auth.users VALUES ('${id(U_DEP)}'), ('${id(U_MAN)}'), ('${id(U_SUP)}'), ('${id(U_ADM)}');

CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[] NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'active',
  admin_classifications text[] NOT NULL DEFAULT '{}', manager_classifications text[] NOT NULL DEFAULT '{}');
INSERT INTO public.profiles (id, roles, admin_classifications) VALUES
  ('${id(U_DEP)}', ARRAY['admin'], ARRAY['deployment']), ('${id(U_MAN)}', ARRAY['admin'], ARRAY['manhour']),
  ('${id(U_SUP)}', ARRAY['supervisor'], '{}'),           ('${id(U_ADM)}', ARRAY['admin'], ARRAY['operations']);
-- beyond12__can_edit_section (R1-B1) reads the restrictions matrix: an admin needs one classification with no 'all' / 'write' row for
-- 'reports-supervisor'. The table is empty (the production default), so U_ADM (classified 'operations') may write, and the reopen arms run.
CREATE TABLE public.admin_section_restrictions (classification text NOT NULL, section_key text NOT NULL,
  restricted_action text NOT NULL DEFAULT 'all' CHECK (restricted_action IN ('all', 'read', 'write')),
  PRIMARY KEY (classification, section_key, restricted_action));
GRANT SELECT ON public.profiles TO authenticated, service_role;
-- the production helpers, reduced to their meaning (active account; admin tier = admin / super_admin / department_manager)
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
  AS $$ SELECT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = auth.uid() AND p.status = 'active') $$;
CREATE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
  AS $$ SELECT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = auth.uid() AND p.status = 'active' AND p.roles && ARRAY['admin','super_admin','department_manager']) $$;

CREATE TABLE public.detachments (id uuid PRIMARY KEY, name text NOT NULL);
CREATE TABLE public.stores (id uuid PRIMARY KEY);
CREATE TABLE public.employees (id uuid PRIMARY KEY, employee_type text NOT NULL, status text NOT NULL DEFAULT 'on_duty', full_name text, guard_code text,
  detachment_id uuid REFERENCES public.detachments(id), store_id uuid REFERENCES public.stores(id), user_id uuid, linked_user_ids uuid[] NOT NULL DEFAULT '{}');
CREATE TABLE public.detachment_supervisors (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), detachment_id uuid NOT NULL REFERENCES public.detachments(id), employee_id uuid NOT NULL REFERENCES public.employees(id));
INSERT INTO public.detachments VALUES ('${id(D1)}', 'race D1');
INSERT INTO public.employees (id, employee_type, user_id) VALUES ('${id(E_SUP)}', 'supervisor', '${id(U_SUP)}');
INSERT INTO public.employees (id, employee_type, full_name, detachment_id) VALUES
  ${[G1, G2, G3, G4, G5, G6].map((g) => `('${id(g)}', 'guard', 'race guard ${g}', '${id(D1)}')`).join(',\n  ')};
INSERT INTO public.detachment_supervisors (detachment_id, employee_id) VALUES ('${id(D1)}', '${id(E_SUP)}');

-- the OLD table (006 + the client_submission_id index) with its old policies and grants, as on production before part 1
CREATE TABLE public.beyond_12_hours (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  guard_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  submitted_by uuid NOT NULL REFERENCES auth.users(id),
  store_id uuid REFERENCES public.stores(id) ON DELETE SET NULL,
  review_status text NOT NULL DEFAULT 'pending' CHECK (review_status IN ('pending','acknowledged')),
  reviewer_id uuid REFERENCES auth.users(id),
  reviewed_at timestamptz,
  report_type text NOT NULL CHECK (report_type IN ('beyond_12_hours','unmanned_post')),
  incident_date date NOT NULL,
  start_time time, end_time time, reason text, latitude float8, longitude float8,
  created_at timestamptz NOT NULL DEFAULT now(),
  client_submission_id uuid
);
CREATE UNIQUE INDEX beyond_12_hours_client_submission_id_key ON public.beyond_12_hours (client_submission_id) WHERE client_submission_id IS NOT NULL;
ALTER TABLE public.beyond_12_hours ENABLE ROW LEVEL SECURITY;
CREATE POLICY "beyond_12: insert" ON public.beyond_12_hours FOR INSERT TO authenticated WITH CHECK (submitted_by = auth.uid());
CREATE POLICY "beyond_12: read own or higher" ON public.beyond_12_hours FOR SELECT TO authenticated USING (true);
CREATE POLICY "beyond_12: sa admin update" ON public.beyond_12_hours FOR UPDATE TO authenticated USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.beyond_12_hours TO authenticated;
GRANT ALL ON public.beyond_12_hours TO service_role;
CREATE TABLE public.notification_registry (source text NOT NULL, key text NOT NULL, label text NOT NULL, description text NOT NULL DEFAULT '', topic text NOT NULL,
  severity text NOT NULL, action_required boolean NOT NULL DEFAULT false, enabled boolean NOT NULL DEFAULT true, channels text[] NOT NULL DEFAULT '{in_app}',
  mandatory boolean NOT NULL DEFAULT true, audience jsonb NOT NULL DEFAULT '[]', added_on date, route_via_registry boolean NOT NULL DEFAULT false, PRIMARY KEY (source, key));

CREATE TABLE public.race_results (session text, status text, flag text);
GRANT INSERT, SELECT ON public.race_results TO authenticated, service_role;
`

const payload = `${COLS}\n${RPCS}`

const asAuth = (n) => `RESET ROLE; SET ROLE authenticated; SELECT set_config('request.jwt.claims', '{"sub":"${id(n)}","role":"authenticated"}', false);`
const reset = 'RESET ROLE; SELECT set_config(\'request.jwt.claims\', \'\', false);'
const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`

const full = (guard, recalled, day = '2026-11-14') => JSON.stringify({
  report_type: 'beyond_12_hours', guard_id: id(guard), incident_date: day, shift: 'night', post_assigned: 'Main Gate', reason: 'Relief did not arrive',
  regular_end_at: `${day}T23:00:00Z`, time_out_at: `${day}T23:34:00Z`, recalled_guard_id: id(recalled), recalled_at: `${day}T22:50:00Z`,
  recalled_time_in_at: `${day}T23:34:00Z`, recalled_duty_end_at: '2026-11-15T11:00:00Z', hazard_pay: true, reported_by_name: 'Race Sup',
})
const initial = (guard, day) => JSON.stringify({ report_type: 'beyond_12_hours', guard_id: id(guard), incident_date: day, reason: 'race' })
const file = (c, json, stage = 'final', allow = false) => `public.beyond12_file('${id(D1)}', '${json}'::jsonb, '${stage}', '${c}', ${allow})`
const rid = (n) => `(SELECT id FROM public.beyond_12_hours WHERE client_submission_id = '${C(n)}')`
const rts = (n) => `(SELECT updated_at FROM public.beyond_12_hours WHERE client_submission_id = '${C(n)}')`
const ack = (n, dept) => `public.beyond12_acknowledge(${rid(n)}, '${dept}', ${rts(n)})`
const edit = (n, op, json = '{"post_assigned":"Gate 2"}') => `public.beyond12_update(${rid(n)}, ${rts(n)}, '${id(op)}', '${json}'::jsonb, false)`
const reopen = (n) => `public.beyond12_reopen(${rid(n)}, 'race reopen reason')`

// Seeds a report through the real RPC (as the supervisor), then optionally acknowledges.
const seed = (n, guard, recalled, ...steps) => `
${asAuth(U_SUP)}
DO $s$ BEGIN IF ${file(C(n), full(guard, recalled))}->>'status' <> 'created' THEN RAISE EXCEPTION 'seed ${n} not created'; END IF; END $s$;
${steps.map((st) => `${asAuth(st.as)} DO $s$ BEGIN PERFORM ${st.sql}; END $s$;`).join('\n')}
${reset}`

// Records the status and the closed / acks_cleared flag of a call into race_results (SQLSTATE when it raises).
const rec = (who, expr) => `DO $x$ DECLARE r jsonb; BEGIN r := ${expr};
  INSERT INTO public.race_results VALUES ('${who}', r->>'status', coalesce(r->>'closed', r->>'acks_cleared'));
  EXCEPTION WHEN OTHERS THEN INSERT INTO public.race_results VALUES ('${who}', SQLSTATE, NULL); END $x$;`
const res = (who) => `(SELECT status FROM public.race_results WHERE session = '${who}')`
const flag = (who) => `(SELECT flag FROM public.race_results WHERE session = '${who}')`

// s2 first waits until s1 holds a write lock (an xid), or an advisory lock for the filing races: s2 can never win the lock and fake a failure.
const S2_GATE_XID = `RESET ROLE; DO $g$ DECLARE i int; BEGIN FOR i IN 1..100 LOOP PERFORM pg_stat_clear_snapshot();
  IF EXISTS (SELECT 1 FROM pg_stat_activity WHERE application_name = 'race_s1' AND backend_xid IS NOT NULL) THEN RETURN; END IF; PERFORM pg_sleep(0.1);
  END LOOP; RAISE EXCEPTION 'race setup: s1 never took a write lock'; END $g$;`
const S2_GATE_ADVISORY = `RESET ROLE; DO $g$ DECLARE i int; BEGIN FOR i IN 1..100 LOOP PERFORM pg_stat_clear_snapshot();
  IF EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid()) THEN RETURN; END IF; PERFORM pg_sleep(0.1);
  END LOOP; RAISE EXCEPTION 'race setup: s1 never took the advisory lock'; END $g$;`
// s1 commits only once s2 is seen BLOCKED on it; if s2 never blocks, the race did not happen.
const WAIT_FOR_S2 = `RESET ROLE; DO $w$ DECLARE i int; BEGIN FOR i IN 1..100 LOOP PERFORM pg_stat_clear_snapshot();
  IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))) THEN RETURN; END IF; PERFORM pg_sleep(0.1);
  END LOOP; RAISE EXCEPTION 'race did not happen: s2 never blocked on s1'; END $w$;`

// a gated race: s1 acts and holds, s2 acts and must queue behind s1
const gated = (gate, s1User, s1Expr, s2User, s2Expr) => ({
  s1: `BEGIN; ${asAuth(s1User)} ${rec('s1', s1Expr)} ${WAIT_FOR_S2} COMMIT;`,
  s2: `${gate} ${asAuth(s2User)} ${rec('s2', s2Expr)}`,
})
// a timed race (control arms: the broken function never blocks, so no gate can be satisfied): s1 holds for 2 s, s2 starts 0.5 s in
const timed = (s1User, s1Expr, s2User, s2Expr) => ({
  s1: `BEGIN; ${asAuth(s1User)} ${rec('s1', s1Expr)} SELECT pg_sleep(2); COMMIT;`,
  s2: `SELECT pg_sleep(0.5); ${asAuth(s2User)} ${rec('s2', s2Expr)}`,
})
const rows = (cond) => `(SELECT count(*) FROM public.beyond_12_hours WHERE ${cond})`
const state = (n) => `(SELECT review_status || '/' || (deployment_ack_at IS NOT NULL)::text || '/' || (manhour_ack_at IS NOT NULL)::text FROM public.beyond_12_hours WHERE client_submission_id = '${C(n)}')`

// ---- arm 1: both departments acknowledge at once
const ackAckSeed = seed(1, G1, G2)
const ackAck = (mk) => mk(U_DEP, ack(1, 'deployment'), U_MAN, ack(1, 'manhour'))
const ackAckCheck = `${assert(`${state(1)} = 'acknowledged/true/true'`, 'ack race: both acknowledgements must stand and the report must be acknowledged')}
${assert(`${res('s1')} = 'acknowledged' AND ${res('s2')} = 'acknowledged'`, 'ack race: both calls answer acknowledged')}
${assert(`${flag('s1')} = 'false' AND ${flag('s2')} = 'true'`, 'ack race: the second call closes the report')}`

// ---- arm 2: an acknowledgement (old version) racing an edit that clears acknowledgements
const ackVsEditSeed = seed(2, G2, G3, { as: U_DEP, sql: ack(2, 'deployment') })
const ackVsEditRace = (gate) => gated(gate, U_SUP, edit(2, 902), U_MAN, ack(2, 'manhour'))
const ackVsEditCheck = `${assert(`${res('s1')} = 'updated' AND ${flag('s1')} = 'true'`, 'ack vs edit: the edit applies and clears the earlier acknowledgement')}
${assert(`${res('s2')} = 'stale'`, 'ack vs edit: an acknowledgement of the version before the edit is stale')}
${assert(`${state(2)} = 'pending/false/false'`, 'ack vs edit: nothing is acknowledged afterwards')}`

// ---- arm 3: an edit racing an acknowledgement -> the edit clears it
const editAfterAckSeed = seed(3, G3, G4)
const editAfterAckCheck = `${assert(`${res('s1')} = 'acknowledged'`, 'edit after ack: the acknowledgement lands first')}
${assert(`${res('s2')} = 'updated' AND ${flag('s2')} = 'true'`, 'edit after ack: the edit sees the acknowledgement and clears it')}
${assert(`${state(3)} = 'pending/false/false'`, 'edit after ack: the acknowledgement is gone')}`

// ---- arm 4: reopen racing the closing acknowledgement
const reopenSeed = seed(4, G4, G5, { as: U_DEP, sql: ack(4, 'deployment') })
const reopenAfterCloseCheck = `${assert(`${res('s1')} = 'acknowledged' AND ${flag('s1')} = 'true'`, 'reopen after close: the manhour acknowledgement closes the report')}
${assert(`${res('s2')} = 'reopened'`, 'reopen after close: the reopen sees the closed report')}
${assert(`${state(4)} = 'pending/false/false'`, 'reopen after close: the report ends reopened with both acknowledgements cleared')}`

// ---- arm 5: an acknowledgement (old version) racing a reopen
const closedSeed = (n, g, r) => seed(n, g, r, { as: U_DEP, sql: ack(n, 'deployment') }, { as: U_MAN, sql: ack(n, 'manhour') })
const ackAfterReopenCheck = `${assert(`${res('s1')} = 'reopened'`, 'ack after reopen: the reopen applies')}
${assert(`${res('s2')} = 'stale'`, 'ack after reopen: an acknowledgement of the closed version is stale')}
${assert(`${state(5)} = 'pending/false/false'`, 'ack after reopen: the report stays reopened')}`

// ---- arms 6-8: filing
const dupCheck = `${assert(`${res('s1')} = 'created' AND ${res('s2')} = 'duplicate'`, 'filing race: one created, the other duplicate')}
${assert(`${rows(`guard_id = '${id(G6)}' AND incident_date = '2026-11-20' AND report_type = 'beyond_12_hours'`)} = 1`, 'filing race: exactly one row for the incident')}`
const sameIdCheck = `${assert(`${res('s1')} = 'created' AND ${res('s2')} = 'replayed'`, 'same id race: one created, the other replayed (never duplicate)')}
${assert(`${rows(`client_submission_id = '${C(30)}'`)} = 1`, 'same id race: exactly one row')}`
const otherIncidentCheck = `${assert(`${res('s1')} = 'created' AND ${res('s2')} = 'replayed'`, 'same id, other incident: one created, the other replayed')}
${assert(`${rows(`client_submission_id = '${C(40)}'`)} = 1 AND ${rows(`guard_id = '${id(G6)}' AND incident_date = '2026-11-22'`)} = 0`, 'same id, other incident: only the first incident exists')}`

export default {
  fixture,
  payload,
  arms: [
    {
      name: 'SMOKE: the two migrations load; a supervisor files Final and both departments acknowledge it',
      inject: seed(0, G1, G2, { as: U_DEP, sql: ack(0, 'deployment') }, { as: U_MAN, sql: ack(0, 'manhour') }),
      check: assert(`${state(0)} = 'acknowledged/true/true'`, 'smoke: the report is not acknowledged'),
      expect: 'pass',
    },

    { name: 'RACE 1: both departments acknowledge at once -> both stand, the report ends acknowledged', inject: ackAckSeed, race: ackAck((a, b, c, d) => gated(S2_GATE_XID, a, b, c, d)), check: ackAckCheck, expect: 'pass' },
    { name: 'RACE 1 CONTROL: acknowledge without the row lock loses the closing update', payload: `${COLS}\n${noAckRowLock}`, inject: ackAckSeed, race: ackAck(timed), check: ackAckCheck, expectError: 'ack race' },

    { name: 'RACE 2: an acknowledgement racing an edit that clears acknowledgements is stale', inject: ackVsEditSeed, race: ackVsEditRace(S2_GATE_XID), check: ackVsEditCheck, expect: 'pass' },
    { name: 'RACE 2 CONTROL: without the version check the stale acknowledgement lands on the edited report', payload: `${COLS}\n${noAckStale}`, inject: ackVsEditSeed, race: ackVsEditRace(S2_GATE_XID), check: ackVsEditCheck, expectError: 'ack vs edit' },

    { name: 'RACE 3: an edit racing an acknowledgement sees it and clears it', inject: editAfterAckSeed, race: gated(S2_GATE_XID, U_DEP, ack(3, 'deployment'), U_SUP, edit(3, 903)), check: editAfterAckCheck, expect: 'pass' },
    { name: 'RACE 3 CONTROL: update without the row lock keeps an acknowledgement given while it ran', payload: `${COLS}\n${noUpdateRowLock}`, inject: editAfterAckSeed, race: timed(U_DEP, ack(3, 'deployment'), U_SUP, edit(3, 903)), check: editAfterAckCheck, expectError: 'edit after ack' },

    { name: 'RACE 4: reopen racing the closing acknowledgement reopens the closed report', inject: reopenSeed, race: gated(S2_GATE_XID, U_MAN, ack(4, 'manhour'), U_ADM, reopen(4)), check: reopenAfterCloseCheck, expect: 'pass' },
    { name: 'RACE 4 CONTROL: reopen without the row lock reads the report as not closed', payload: `${COLS}\n${noReopenRowLock}`, inject: reopenSeed, race: timed(U_MAN, ack(4, 'manhour'), U_ADM, reopen(4)), check: reopenAfterCloseCheck, expectError: 'reopen after close' },

    { name: 'RACE 5: an acknowledgement racing a reopen is stale and the report stays reopened', inject: closedSeed(5, G5, G6), race: gated(S2_GATE_XID, U_ADM, reopen(5), U_DEP, ack(5, 'deployment')), check: ackAfterReopenCheck, expect: 'pass' },
    { name: 'RACE 5 CONTROL: acknowledge without its row lock answers from the pre-reopen closed row (`already`) instead of `stale`', payload: `${COLS}\n${noAckRowLock}`, inject: closedSeed(5, G5, G6), race: timed(U_ADM, reopen(5), U_DEP, ack(5, 'deployment')), check: ackAfterReopenCheck, expectError: 'ack after reopen' },

    {
      name: 'RACE 6: two sessions filing one incident with different ids -> one created, one duplicate',
      race: gated(S2_GATE_ADVISORY, U_SUP, file(C(20), initial(G6, '2026-11-20'), 'initial'), U_SUP, file(C(21), initial(G6, '2026-11-20'), 'initial')),
      check: dupCheck, expect: 'pass',
    },
    {
      name: 'RACE 6 CONTROL: without the incident lock both are created',
      payload: `${COLS}\n${noIncidentLock}`,
      race: timed(U_SUP, file(C(20), initial(G6, '2026-11-20'), 'initial'), U_SUP, file(C(21), initial(G6, '2026-11-20'), 'initial')),
      check: dupCheck, expectError: 'filing race',
    },

    {
      name: 'RACE 7: the same id twice for one incident -> one created, one replayed (never duplicate)',
      race: gated(S2_GATE_ADVISORY, U_SUP, file(C(30), initial(G6, '2026-11-21'), 'initial'), U_SUP, file(C(30), initial(G6, '2026-11-21'), 'initial')),
      check: sameIdCheck, expect: 'pass',
    },
    {
      name: 'RACE 7 CONTROL: without the re-check after the lock the retry is called a duplicate',
      payload: `${COLS}\n${noReplayRecheck}`,
      race: gated(S2_GATE_ADVISORY, U_SUP, file(C(30), initial(G6, '2026-11-21'), 'initial'), U_SUP, file(C(30), initial(G6, '2026-11-21'), 'initial')),
      check: sameIdCheck, expectError: 'same id race',
    },

    {
      name: 'RACE 8: the same id with a DIFFERENT incident -> the ON CONFLICT path answers replayed',
      race: gated(S2_GATE_ADVISORY, U_SUP, file(C(40), initial(G6, '2026-11-21'), 'initial'), U_SUP, file(C(40), initial(G6, '2026-11-22'), 'initial')),
      check: otherIncidentCheck, expect: 'pass',
    },
    {
      name: 'RACE 8 CONTROL: without ON CONFLICT the loser gets a raw unique violation',
      payload: `${COLS}\n${noOnConflict}`,
      race: gated(S2_GATE_ADVISORY, U_SUP, file(C(40), initial(G6, '2026-11-21'), 'initial'), U_SUP, file(C(40), initial(G6, '2026-11-22'), 'initial')),
      check: otherIncidentCheck, expectError: 'same id, other incident',
    },
  ],
}
