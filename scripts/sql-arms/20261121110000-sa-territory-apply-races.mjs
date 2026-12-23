// scripts/sql-arms/20261121110000-sa-territory-apply-races.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// sa_territory_apply (20261121110000) and its restore script (docs/runbooks/2026-11-21-sa-territory-restore.sql): the CROSS-SESSION and
// COMMITTED-STATE proofs. The functional proof is supabase/tests/sa_territory_apply.test.sql; one rolled-back session cannot show lock order
// or the deferred store-group flush at COMMIT. Harness = the dblink holder / arm pattern of 20261112100000-reclassify-employee-race.mjs: the
// check session drives dblink sessions in a fixed order, waits only "until blocked" or "until finished" (bounded), and judges COMMITTED state.
//
// The world is the REAL store-group migration (20261005120000) plus the REAL Map A / Map B migrations, the real SA-uniqueness trigger, the real
// supervisor -> sa_store_assignments mirror trigger and the real offboarding trigger (as 20270309110000 leaves it: it saves what it deletes, so it
// also takes a key-share lock on the detachment), on the store-group fixture's minimal tables. The function
// under test is the REAL migration text; the restore function is SLICED out of the runbook (never hand-copied).
// World (client TC, store groups on): S5 g1 (e5) | S6 g2 (e6) | S1,S2 g3 (e1) | S3 g4 (e2) | S7 ungrouped (e7); e3, e4, e8 are free SAs.
// Proposal P moves S2 from e1 to e3 (the renumbering then splits group 3: S2 becomes group 4, S3 group 5).
//
//   0   SMOKE
//   a   ordinary assignment write (sync_detachment_supervisors) vs Apply, both start orders: serial, no 40P01
//   b   draft-row edit vs Apply: edit-first -> Apply sees the empty draft (diff_changed); Apply-first -> the edit is told proposal_not_draft
//   c   two proposals on one store: the second fails the per-store compare-and-set (conflict)
//   d   employee writers x Apply, both start orders: status writer on the target and on the source, employee_type writer, an ordinary
//       employee update (busy, never a wait), a status writer PARKED after its row lock (Apply must answer busy at once; CONTROL: with a
//       blocking FOR SHARE the same schedule makes Apply wait on the row while it holds the advisory lock), and an ordinary assignment write
//       with store groups off (queued by the always-on advisory lock only, never by Apply's FOR SHARE / FOR NO KEY UPDATE; d8), and the
//       EMPTY-store race with store groups off (R1-B1): Apply first / insert first, plus a CONTROL without the always-on lock (d9, d10)
//   g   (#2078, migration 20261129100000) the lock ORDER of the REAL function against McDo store writes, on the real store-code sync triggers
//       (20261127100000, loaded into the fixture): Apply locks the linked mcdo_stores rows BEFORE the detachments, the order of every store writer.
//       g0 real linked stores, no race: applies. g1 a store recode PARKED mid-statement (row locked, its sync trigger not yet at the detachment)
//       vs Apply, and g2 Apply PAUSED between its two lock statements (a third session holds the detachment) vs a store recode arriving then:
//       both commit, no 40P01, Apply never answers busy. CONTROLS: the previous order (20261121110000 alone: detachments, then stores) ends in a
//       deadlock (40P01 on the recode, or Apply's busy) on the same schedules. g3 a store linked onto a proposal detachment and COMMITTED between
//       Apply's two lock statements: busy, nothing written, the retry applies. CONTROL: the re-read removed: Apply goes on and applies.
//   e   move_store_group_branch vs Apply, both orders: gapless numbering afterwards
//   f   committed-state checks after COMMIT: renumbering done inside the transaction (the commit flush logs nothing), names / relievers follow,
//       sa_store_assignments = the position-SA set
//   R   restore: apply -> restore equality after COMMIT (assignment ids and group numbers / names / relievers); (a) an unrelated change between
//       Apply and restore, (b) a changed store is listed and skipped, (c) a resigned and a deleted before-employee -> needs_decision, restore
//       empty vs skip, (d) an affected group changed since Apply -> group_manual while assignments are restored, (e) a permutation of group
//       numbers, (f) a group name / reliever edited since Apply is kept and reported, (g) a skipped store in a split group never rolls the
//       restore back, (h) a before-employee reclassified away from 'sa' -> needs_decision, (i) / (j) a group name / a reliever edited after a PERMUTATION
//       follows its stores, never the number, (n) a new store joined the staying half's group: still re-merges, (o) a cascade of two destination blocks; and the lock matrix for the restore path (status writer, employee_type writer, ordinary employee
//       update => busy; RL6: store groups OFF, restore vs an ordinary SA-row writer, the sa_territory_write order), never a deadlock.
//       Not armed (same class, note only): with store groups off a detachments DELETE reaches sa_territory_write only through its cascade into
//       detachment_supervisors, after its own row lock, while Apply holds the lock and waits for that row (FOR NO KEY UPDATE); the cascade is
//       a FK action no session can park, so it is argued from the lock graph (migration header), not driven here.
import fs from 'node:fs'
import { fixture as sgFixture, N0 } from '../lib/store-groups-sql-fixture.mjs'

const rd = (f) => fs.readFileSync(f, 'utf8')
const SG_MIG = 'supabase/migrations/20261005120000_store_group_names_schema.sql'
const sliceFile = (file, from, to) => {
  const ls = rd(file).split('\n')
  const a = ls.findIndex((l) => l.includes(from))
  if (a === -1) throw new Error(`slice: start anchor not found in ${file}: ${from}`)
  const b = ls.findIndex((l, i) => i >= a && l.includes(to))
  if (b === -1) throw new Error(`slice: end anchor not found in ${file}: ${to}`)
  return ls.slice(a, b + 1).join('\n')
}
const saUniqueness = sliceFile('supabase/migrations/20260504120000_demand_section.sql', 'CREATE OR REPLACE FUNCTION public.detachment_supervisors_sa_uniqueness()', 'EXECUTE FUNCTION public.detachment_supervisors_sa_uniqueness();')
const mirror = sliceFile('supabase/migrations/20260513004000_sa_store_assignments_auto_sync.sql', 'CREATE OR REPLACE FUNCTION public.sync_sa_store_assignments_on_supervisor_change()', 'EXECUTE FUNCTION public.sync_sa_store_assignments_on_supervisor_change();')
const MIG_OLD = rd('supabase/migrations/20261121110000_sa_territory_apply.sql')
const NEW_MIG = rd('supabase/migrations/20261129100000_mcdo_link_refusal_territory_lock_order.sql')
const STORE_SYNC_MIG = rd('supabase/migrations/20261127100000_mcdo_store_code_sync.sql')
// the function as it is now: the apply migration, then the lock-order migration that redefines it (MIG_OLD alone is the previous order: the g controls)
const MIG = `${MIG_OLD}\n${NEW_MIG}`
const RB = rd('docs/runbooks/2026-11-21-sa-territory-restore.sql')
const rbA = RB.indexOf('create function pg_temp.sa_territory_restore(')
const rbB = RB.indexOf('\n$fn$;', rbA)
if (rbA < 0 || rbB < 0) throw new Error('could not slice the restore function out of the runbook (markers moved?)')
const RESTORE_FN = RB.slice(rbA, rbB + 6).replace('pg_temp.sa_territory_restore', 'fx.restore')

function mutate(sql, re, to, what) {
  const hits = sql.match(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))
  if (!hits || hits.length !== 1) throw new Error(`control "${what}": expected exactly one match for ${re}, got ${hits ? hits.length : 0}`)
  return sql.replace(re, () => to)
}
// control: the always-on SA-write lock (R1-B1) made a no-op (the trigger stays, the lock is gone)
const MIG_NO_SA_LOCK = `${mutate(MIG_OLD, /PERFORM pg_advisory_xact_lock\(hashtext\('sa_territory_write'\)\);\n  RETURN NULL;/, 'PERFORM 1;\n  RETURN NULL;', 'the SA-write lock')}\n${NEW_MIG}`
// control: the employees locked with a blocking FOR SHARE (the order the plan's Fable P1-1 retired) instead of FOR SHARE NOWAIT
const MIG_BLOCKING_SHARE = `${MIG_OLD}\n${mutate(NEW_MIG, /ORDER BY e\.id FOR SHARE NOWAIT;/, 'ORDER BY e.id FOR SHARE;', 'the employee NOWAIT')}`
// control (#2078 g3): the re-read of the linked store set after the detachments are locked removed
const MIG_NO_RECHECK = `${MIG_OLD}\n${mutate(NEW_MIG, /    IF v_stores2 IS DISTINCT FROM v_stores THEN\n      RETURN jsonb_build_object\('ok', false, 'reason', 'busy'\);\n    END IF;\n/, '', 'the linked-store-set re-check')}`

const BARRIER_KEY = 7112100002
const G_BARRIER_KEY = 7112100003
const ADMIN_USER = '00000000-0000-0000-0000-000000000101' // the store-group fixture's active admin (can_edit_store_groups)
const CONN = (label) => `dbname=arm user=postgres password=throwaway application_name=sta_${label} options=-cstatement_timeout=40000`

const fixture = `
${sgFixture}
ALTER TABLE public.employees ADD COLUMN status text NOT NULL DEFAULT 'on_duty', ADD COLUMN latitude double precision,
  ADD COLUMN longitude double precision, ADD COLUMN geocode_precision text;
ALTER TABLE public.detachments ADD COLUMN latitude double precision, ADD COLUMN longitude double precision;
CREATE TABLE public.mcdo_stores (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), store_code text, store_name text, region text,
  detachment_id uuid UNIQUE REFERENCES public.detachments(id) ON DELETE SET NULL, closed_at timestamptz);
CREATE TABLE public.stores (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text, detachment_id uuid);
CREATE TABLE public.sa_store_assignments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), sa_id uuid NOT NULL, store_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), UNIQUE (sa_id, store_id));
CREATE FUNCTION public.has_admin_tier_role(p_roles text[]) RETURNS boolean LANGUAGE sql IMMUTABLE AS $f$ SELECT coalesce(p_roles && ARRAY['admin','super_admin']::text[], false) $f$;
CREATE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $f$
  SELECT EXISTS (SELECT 1 FROM public.profiles WHERE id = (SELECT auth.uid()) AND public.has_admin_tier_role(roles)) $f$;
CREATE EXTENSION dblink;
-- the real store-group migration, then Map A and Map B
${rd(SG_MIG)}
${rd('supabase/migrations/20261111200000_sa_territory_read.sql')}
${rd('supabase/migrations/20261117100000_sa_territory_proposals.sql')}
-- the real triggers the apply path meets
${saUniqueness}
${mirror}
${rd('supabase/migrations/20260722160000_clear_supervisor_assignment_on_permanent_out.sql')}
-- the offboarding function as it is now, and the allowance rows it reads
CREATE TABLE public.detachment_supervisor_allowance (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), detachment_id uuid NOT NULL,
  employee_id uuid NOT NULL, client_subsidized text, agency_subsidized text, effective_from date NOT NULL, effective_to date, updated_at timestamptz NOT NULL DEFAULT now());
${rd('supabase/migrations/20270309110000_supervisor_exit_snapshots.sql')}
${N0}
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
GRANT ALL ON ALL TABLES IN SCHEMA public TO authenticated;
-- #2078: the REAL store-code sync migration (detachments.store_code copy + the triggers that make every store write take the detachment row
-- after its store row): the writers the lock order is about. mcdo_save_store / mcdo_classify_detachment load too but are not driven here.
ALTER TABLE public.detachments ADD COLUMN store_code text;
${STORE_SYNC_MIG}

CREATE SCHEMA fx;
CREATE TABLE fx.sent (step text PRIMARY KEY, t0 timestamptz NOT NULL);
CREATE TABLE fx.out (step text PRIMARY KEY, outcome text NOT NULL, detail text, ms numeric);
CREATE TABLE fx.ids (k text PRIMARY KEY, v uuid NOT NULL);

CREATE FUNCTION fx.c() RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT 'c4c4c4c4-0000-4000-8000-000000000001'::uuid $f$;
CREATE FUNCTION fx.actor() RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT 'a4a4a4a4-0000-4000-8000-000000000001'::uuid $f$;
CREATE FUNCTION fx.d(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT ('d4d4d4d4-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
CREATE FUNCTION fx.e(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT ('e4e4e4e4-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;

-- proposal named p_key with rows [[store n, employee n], ...]
CREATE FUNCTION fx.prop(p_key text, p_rows jsonb) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE v_id uuid; r jsonb;
BEGIN
  v_id := public.sa_territory_create_proposal(fx.actor(), fx.c(), p_key, NULL);
  FOR r IN SELECT jsonb_array_elements(p_rows) LOOP
    PERFORM public.sa_territory_set_row(fx.actor(), v_id, fx.d((r ->> 0)::int), fx.e((r ->> 1)::int), NULL);
  END LOOP;
  INSERT INTO fx.ids VALUES (p_key, v_id);
END $f$;
CREATE FUNCTION fx.pid(p_key text) RETURNS uuid LANGUAGE sql STABLE AS $f$ SELECT v FROM fx.ids WHERE k = p_key $f$;
CREATE FUNCTION fx.hash(p_key text) RETURNS text LANGUAGE sql AS $f$ SELECT public.sa_territory_apply(fx.actor(), fx.pid(p_key), true, NULL) ->> 'diff_hash' $f$;
CREATE FUNCTION fx.apply_sql(p_key text, p_hash text) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT public.sa_territory_apply(%L, %L, false, %L)::text', fx.actor(), fx.pid(p_key), p_hash) $f$;
CREATE FUNCTION fx.restore_sql(p_key text, p_empty text, p_groups boolean) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT coalesce(string_agg(kind || ''|'' || coalesce(detachment_id::text, '''') || ''|'' || detail, E''\\n'' ORDER BY kind, detachment_id), '''') FROM fx.restore(%L::uuid, %L::uuid[], %L::boolean)',
                fx.pid(p_key), p_empty, p_groups) $f$;
${RESTORE_FN}

-- the world: see the header. p_gapless=false builds the same data with store groups off.
CREATE FUNCTION fx.world(p_gapless boolean) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  INSERT INTO public.profiles (id, roles, status) VALUES (fx.actor(), '{admin}', 'active');
  INSERT INTO public.clients (id, name, gapless_store_groups) VALUES (fx.c(), 'TC', p_gapless);
  INSERT INTO public.employees (id, full_name, employee_type)
    SELECT fx.e(n), (ARRAY['Ana','Ben','Cara','Dan','Eve','Fay','Gus','Hal'])[n], 'sa' FROM generate_series(1, 8) n;
  INSERT INTO public.detachments (id, name, client_id, store_group) VALUES
    (fx.d(1), 'S1', fx.c(), 3), (fx.d(2), 'S2', fx.c(), 3), (fx.d(3), 'S3', fx.c(), 4), (fx.d(5), 'S5', fx.c(), 1),
    (fx.d(6), 'S6', fx.c(), 2), (fx.d(7), 'S7', fx.c(), NULL), (fx.d(8), 'S8', fx.c(), NULL);
  INSERT INTO public.stores (name, detachment_id) SELECT d.name, d.id FROM public.detachments d WHERE d.client_id = fx.c();
  INSERT INTO public.detachment_supervisors (detachment_id, employee_id, position, shift, promotion_order_label) VALUES
    (fx.d(1), fx.e(1), 'Security Assistant', NULL, NULL), (fx.d(2), fx.e(1), 'Security Assistant', 'DS', 'Post A'),
    (fx.d(3), fx.e(2), 'Security Assistant', NULL, NULL), (fx.d(5), fx.e(5), 'Security Assistant', NULL, NULL),
    (fx.d(6), fx.e(6), 'Security Assistant', NULL, NULL), (fx.d(7), fx.e(7), 'Security Assistant', NULL, NULL);
  INSERT INTO public.store_group_names (client_id, store_group, name) VALUES (fx.c(), 1, 'East'), (fx.c(), 2, 'West'), (fx.c(), 3, 'North'), (fx.c(), 4, 'South');
  INSERT INTO public.store_group_relievers (client_id, store_group, detachment_id) VALUES (fx.c(), 3, fx.d(2));
END $f$;
CREATE FUNCTION fx.props() RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  PERFORM fx.prop('P',  '[[2,3]]'::jsonb);
  PERFORM fx.prop('Q',  '[[2,4]]'::jsonb);
  PERFORM fx.prop('P2', '[[2,3],[3,4]]'::jsonb);
  PERFORM fx.prop('E',  '[[8,3]]'::jsonb);   -- the EMPTY store S8 gets e3
  PERFORM fx.prop('PM', '[[5,1]]'::jsonb);   -- S5 joins e1's block: groups 2 and 3 swap numbers (a permutation)
END $f$;

-- readers
CREATE FUNCTION fx.sa(n int) RETURNS text LANGUAGE sql AS $f$
  SELECT coalesce(string_agg(right(employee_id::text, 12)::int::text, ',' ORDER BY employee_id), '') FROM public.detachment_supervisors
   WHERE detachment_id = fx.d(n) AND position = 'Security Assistant' $f$;
CREATE FUNCTION fx.grp(n int) RETURNS int LANGUAGE sql AS $f$ SELECT store_group FROM public.detachments WHERE id = fx.d(n) $f$;
CREATE FUNCTION fx.etype(n int) RETURNS text LANGUAGE sql AS $f$ SELECT employee_type FROM public.employees WHERE id = fx.e(n) $f$;
CREATE FUNCTION fx.estatus(n int) RETURNS text LANGUAGE sql AS $f$ SELECT status FROM public.employees WHERE id = fx.e(n) $f$;
CREATE FUNCTION fx.gname(g int) RETURNS text LANGUAGE sql AS $f$ SELECT name FROM public.store_group_names WHERE client_id = fx.c() AND store_group = g $f$;
CREATE FUNCTION fx.nrec(p_key text) RETURNS int LANGUAGE sql AS $f$ SELECT count(*)::int FROM public.sa_territory_apply_records WHERE proposal_id = fx.pid(p_key) $f$;
CREATE FUNCTION fx.pstatus(p_key text) RETURNS text LANGUAGE sql AS $f$ SELECT status FROM public.sa_territory_proposals WHERE id = fx.pid(p_key) $f$;
-- everything a restore must put back, as one hash: SA-position rows in full, group numbers, names, relievers
CREATE FUNCTION fx.snap() RETURNS text LANGUAGE sql AS $f$
  SELECT md5(
    coalesce((SELECT string_agg(ds.id::text || ':' || ds.employee_id::text || ':' || ds.position || ':' || coalesce(ds.shift, '') || ':' || coalesce(ds.promotion_order_label, '') || ':' || ds.created_at::text, ',' ORDER BY ds.id)
                FROM public.detachment_supervisors ds JOIN public.detachments d ON d.id = ds.detachment_id WHERE d.client_id = fx.c()), '') || '#' ||
    coalesce((SELECT string_agg(d.id::text || '=' || coalesce(d.store_group::text, '-'), ',' ORDER BY d.id) FROM public.detachments d WHERE d.client_id = fx.c()), '') || '#' ||
    coalesce((SELECT string_agg(store_group::text || '=' || name, ',' ORDER BY store_group) FROM public.store_group_names WHERE client_id = fx.c()), '') || '#' ||
    coalesce((SELECT string_agg(store_group::text || '=' || detachment_id::text, ',' ORDER BY store_group) FROM public.store_group_relievers WHERE client_id = fx.c()), '')) $f$;
CREATE FUNCTION fx.mirror_ok() RETURNS boolean LANGUAGE sql AS $f$
  SELECT NOT EXISTS (SELECT sa_id, store_id FROM public.sa_store_assignments
                     EXCEPT SELECT ds.employee_id, s.id FROM public.detachment_supervisors ds JOIN public.stores s ON s.detachment_id = ds.detachment_id WHERE ds.position = 'Security Assistant')
     AND NOT EXISTS (SELECT ds.employee_id, s.id FROM public.detachment_supervisors ds JOIN public.stores s ON s.detachment_id = ds.detachment_id WHERE ds.position = 'Security Assistant'
                     EXCEPT SELECT sa_id, store_id FROM public.sa_store_assignments) $f$;
CREATE FUNCTION fx.gapless_ok() RETURNS boolean LANGUAGE sql AS $f$
  SELECT (SELECT count(DISTINCT store_group) = coalesce(max(store_group), 0) FROM public.detachments
           WHERE client_id = fx.c() AND status IN ('operational', 'single_post') AND store_group IS NOT NULL)
     AND NOT EXISTS (SELECT 1 FROM public.detachments WHERE client_id = fx.c() AND status IN ('operational', 'single_post') AND store_group IS NOT NULL
                      GROUP BY store_group HAVING count(DISTINCT public.store_group_sa_key(id)) > 1) $f$;

-- ---- the dblink sessions (as 20261112100000-reclassify-employee-race.mjs) ----
CREATE FUNCTION fx.conn(p_label text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN PERFORM dblink_connect(p_label, format('${CONN('%s')}', p_label)); END $f$;
CREATE FUNCTION fx.exec(p_label text, p_sql text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN PERFORM dblink_exec(p_label, p_sql); END $f$;
CREATE FUNCTION fx.call(p_label text, p_sql text) RETURNS text LANGUAGE sql AS $f$ SELECT r FROM dblink(p_label, p_sql) AS t(r text) $f$;
CREATE FUNCTION fx.callrec(p_label text, p_step text, p_sql text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE v text;
BEGIN SELECT t.r INTO v FROM dblink(p_label, p_sql) AS t(r text); INSERT INTO fx.out VALUES (p_step, 'ok', v, 0); END $f$;
CREATE FUNCTION fx.send(p_label text, p_step text, p_sql text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  IF dblink_send_query(p_label, p_sql) <> 1 THEN RAISE EXCEPTION 'race setup: could not send %', p_step; END IF;
  INSERT INTO fx.sent VALUES (p_step, clock_timestamp());
END $f$;
CREATE FUNCTION fx.wait_blocked(p_waiter text, p_holder text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int;
BEGIN
  FOR i IN 1..300 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity w JOIN pg_stat_activity h ON h.pid = ANY (pg_blocking_pids(w.pid))
                WHERE w.application_name = 'sta_' || p_waiter AND h.application_name = 'sta_' || p_holder) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: % never blocked on %', p_waiter, p_holder;
END $f$;
CREATE FUNCTION fx.wait_parked_or_done(p_label text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int;
BEGIN
  FOR i IN 1..300 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF dblink_is_busy(p_label) = 0 THEN RETURN; END IF;
    IF EXISTS (SELECT 1 FROM pg_stat_activity w WHERE w.application_name = 'sta_' || p_label AND cardinality(pg_blocking_pids(w.pid)) > 0) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: % neither blocked nor finished', p_label;
END $f$;
CREATE FUNCTION fx.waits_on_advisory(p_label text) RETURNS boolean LANGUAGE sql AS $f$
  SELECT EXISTS (SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
                  WHERE a.application_name = 'sta_' || p_label AND l.locktype = 'advisory' AND NOT l.granted) $f$;
CREATE FUNCTION fx.finish(p_label text, p_step text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int; o text; d text; t0 timestamptz;
BEGIN
  FOR i IN 1..600 LOOP
    EXIT WHEN dblink_is_busy(p_label) = 0;
    PERFORM pg_sleep(0.05);
  END LOOP;
  IF dblink_is_busy(p_label) <> 0 THEN RAISE EXCEPTION 'race setup: the % call never finished', p_step; END IF;
  SELECT s.t0 INTO t0 FROM fx.sent s WHERE s.step = p_step;
  BEGIN
    SELECT r INTO d FROM dblink_get_result(p_label) AS t(r text);
    o := 'ok';
  EXCEPTION WHEN OTHERS THEN
    o := SQLSTATE; d := SQLERRM;
  END;
  BEGIN PERFORM * FROM dblink_get_result(p_label) AS t(r text); EXCEPTION WHEN OTHERS THEN NULL; END;
  INSERT INTO fx.out VALUES (p_step, o, d, round(extract(epoch FROM clock_timestamp() - t0) * 1000));
END $f$;
CREATE FUNCTION fx.settle(p_a text, p_a_step text, p_b text, p_b_step text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int;
BEGIN
  FOR i IN 1..600 LOOP
    EXIT WHEN dblink_is_busy(p_a) = 0 OR dblink_is_busy(p_b) = 0;
    PERFORM pg_sleep(0.05);
  END LOOP;
  PERFORM fx.finish(p_a, p_a_step);
  PERFORM fx.finish(p_b, p_b_step);
END $f$;

-- the status-writer barrier: fires on the status UPDATE before trg_clear_supervisor_assignment_on_permanent_out (AFTER triggers run in name order),
-- i.e. after the writer holds the employee row and before it asks for the advisory lock
-- g1: parks a store UPDATE after its row is locked and written and BEFORE the sync trigger reaches the detachment (AFTER triggers fire in name order, aaa_ first)
CREATE FUNCTION fx.g_pause() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN PERFORM pg_advisory_xact_lock(${G_BARRIER_KEY}); RETURN NULL; END $f$;
CREATE FUNCTION public.sta_t_barrier() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN PERFORM pg_advisory_xact_lock(${BARRIER_KEY}); RETURN NULL; END $f$;
`

const barrierTrigger = `
CREATE TRIGGER aaa_sta_t_barrier AFTER UPDATE OF status ON public.employees FOR EACH ROW
  WHEN (new.status = 'resigned') EXECUTE FUNCTION public.sta_t_barrier();`

const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg} [%]', (SELECT string_agg(step || '=' || outcome || ':' || coalesce(left(detail, 160), ''), ' / ') FROM fx.out); END IF; END $t$;`
const out = (step) => `(SELECT outcome FROM fx.out WHERE step = '${step}')`
const detail = (step) => `(SELECT detail FROM fx.out WHERE step = '${step}')`
const reason = (step) => `((SELECT detail FROM fx.out WHERE step = '${step}')::jsonb ->> 'reason')`
const refusal = (step) => `((SELECT detail FROM fx.out WHERE step = '${step}')::jsonb -> 'refusals' -> 0 ->> 'code')`
const status = (step) => `((SELECT detail FROM fx.out WHERE step = '${step}')::jsonb ->> 'status')`
const open = (...labels) => labels.map((l) => `SELECT fx.conn('${l}');`).join('\n')
const noDeadlock = (...steps) => `(${steps.map((s) => `${out(s)} IS DISTINCT FROM '40P01'`).join(' AND ')})`
const verdict = (defectCond, bit, got) => `
DO $t$ BEGIN
  IF (${defectCond}) IS TRUE THEN RAISE EXCEPTION '${bit}';
  ELSE RAISE EXCEPTION 'control did not bite: %', ${got}; END IF;
END $t$;`
const e = (n) => `'e4e4e4e4-0000-4000-8000-${String(n).padStart(12, '0')}'`
const d = (n) => `'d4d4d4d4-0000-4000-8000-${String(n).padStart(12, '0')}'`
// doubled quotes: for use INSIDE a SQL string literal
const eq = (n) => `''e4e4e4e4-0000-4000-8000-${String(n).padStart(12, '0')}''`
const dq = (n) => `''d4d4d4d4-0000-4000-8000-${String(n).padStart(12, '0')}''`

// the statements the sessions send
const sync = (det, emp) => `SELECT ''done'' FROM (SELECT public.sync_detachment_supervisors(${dq(det)}, ''[{"employee_id":"e4e4e4e4-0000-4000-8000-${String(emp).padStart(12, '0')}","position":"Security Assistant"}]''::jsonb)) s`
const resign = (n) => `UPDATE public.employees SET status = ''resigned'' WHERE id = ${eq(n)}`
const retype = (n) => `UPDATE public.employees SET employee_type = ''supervisor'' WHERE id = ${eq(n)}`
const touch = (n) => `UPDATE public.employees SET full_name = full_name WHERE id = ${eq(n)}`
const move = `SET LOCAL ROLE authenticated; SELECT set_config(''request.jwt.claims'', ''{"sub":"${ADMIN_USER}","role":"authenticated"}'', true); SELECT ''moved'' FROM (SELECT public.move_store_group_branch(${dq(7)}, ''new'', NULL, NULL)) s`
const moveHold = `
SELECT fx.exec('holder', 'SET LOCAL ROLE authenticated');
SELECT fx.call('holder', 'SELECT set_config(''request.jwt.claims'', ''{"sub":"${ADMIN_USER}","role":"authenticated"}'', true)');
SELECT fx.call('holder', 'SELECT ''moved'' FROM (SELECT public.move_store_group_branch(${dq(7)}, ''new'', NULL, NULL)) s');`
const q = (s) => `'${s}'`    // SQL string literal for the argument of fx.exec / fx.send

// holder-first schedule. hold: SQL statement(s) run inside the holder's open transaction (as a query text expression); arm: the query text sent
// to the arm. wait: 'blocked' (the arm must queue behind the holder) | 'parked_or_done' (it may answer at once).
const sched = ({ hold, holdRecord = false, arm, wait = 'blocked', advisory = false, holdCall = false, holdRaw = null }) => `
CREATE TEMP TABLE hh AS SELECT fx.hash('P') AS h, fx.hash('Q') AS hq, fx.hash('P2') AS h2, fx.hash('E') AS he;
${open('holder', 'arm')}
SELECT fx.exec('holder', 'BEGIN');
${holdRaw ? holdRaw : holdRecord ? `SELECT fx.callrec('holder', 'hold', ${hold});` : holdCall ? `SELECT fx.call('holder', ${hold});` : `SELECT fx.exec('holder', ${hold});`}
SELECT fx.send('arm', 'arm', ${arm});
${wait === 'blocked' ? `SELECT fx.wait_blocked('arm', 'holder');` : `SELECT fx.wait_parked_or_done('arm');`}
${advisory ? assert(`fx.waits_on_advisory('arm')`, 'race did not happen: the arm is not waiting on the advisory lock') : ''}
CREATE TEMP TABLE was_busy AS SELECT dblink_is_busy('arm') = 1 AS b;
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', 'arm');`
const applyP = `fx.apply_sql('P', (SELECT h FROM hh))`
const applyQ = `fx.apply_sql('Q', (SELECT hq FROM hh))`
const applyE = `fx.apply_sql('E', (SELECT he FROM hh))`
const insertSa4 = q(`INSERT INTO public.detachment_supervisors (detachment_id, employee_id, position) VALUES (${dq(8)}, ${eq(4)}, ''Security Assistant'')`)
const world = (g = true) => `SELECT fx.world(${g}); SELECT fx.props();`
const fin = `
${assert(`fx.gapless_ok() AND fx.mirror_ok()`, 'end state: store-group numbering must be gapless with one SA per number, and the mirror must equal the position-SA set')}`

// restore matrix: apply P first (committed), then race the restore
const applied = `
CREATE TEMP TABLE s0 AS SELECT fx.snap() AS s;
SELECT public.sa_territory_apply(fx.actor(), fx.pid('P'), false, fx.hash('P'));`
const restoreSql = `fx.restore_sql('P', NULL, true)`

// ---- #2078 (g arms) -------------------------------------------------------------------------------------------------------------------
const M1 = '5a5a5a5a-0000-4000-8000-000000000001'
const M2 = '5a5a5a5a-0000-4000-8000-000000000002'
const M3 = '5a5a5a5a-0000-4000-8000-000000000003'
// proposal G (both stores to e3), the McDo stores (M2 only when withM2: g3 needs S2 FREE of a store), the dry-run hash
const gWorld = (withM2) => `${world(false)}
SELECT fx.prop('G', '[[1,3],[2,3]]'::jsonb);
INSERT INTO public.mcdo_stores (id, store_code, store_name, detachment_id) VALUES ('${M1}', 'G1', 'g store 1', ${d(1)}), ('${M3}', 'G3', 'g store 3', NULL);
${withM2 ? `INSERT INTO public.mcdo_stores (id, store_code, store_name, detachment_id) VALUES ('${M2}', 'G2', 'g store 2', ${d(2)});` : ''}
CREATE TEMP TABLE hh AS SELECT fx.hash('G') AS h;`
const gApply = `fx.apply_sql('G', (SELECT h FROM hh))`
const gRecode = `format('UPDATE public.mcdo_stores SET store_code = ''G2X'' WHERE id = %L RETURNING id::text', '${M2}')`
const gPause = `CREATE TRIGGER aaa_g_pause AFTER UPDATE ON public.mcdo_stores FOR EACH ROW EXECUTE FUNCTION fx.g_pause();`
// g1: the recode is parked by the barrier AFTER it locked and wrote the store row; Apply is sent while it is parked; the barrier is then released
const gPark = `${open('bar', 'sv', 'ap')}
SELECT fx.exec('bar', 'BEGIN');
SELECT fx.call('bar', 'SELECT pg_advisory_xact_lock(${G_BARRIER_KEY})::text');
SELECT fx.send('sv', 'sv', ${gRecode});
SELECT fx.wait_blocked('sv', 'bar');
SELECT fx.send('ap', 'ap', ${gApply});
SELECT fx.wait_blocked('ap', 'sv');
SELECT fx.exec('bar', 'COMMIT');
SELECT fx.settle('sv', 'sv', 'ap', 'ap');`
// g2: Apply is PAUSED between its two lock statements by x (x holds the detachment D2); the recode is sent while it is paused and must queue on APPLY
// (new order: Apply already holds the store row M2) -- the arm and its control wait on the same edge, sv -> ap, so they run one schedule. In the
// OLD order Apply holds D2's tuple lock while it waits on x, and wants M2 only after x commits: the recode (holding M2, wanting D2) then closes the cycle.
const gPaused = `${open('x', 'sv', 'ap')}
SELECT fx.exec('x', 'BEGIN');
SELECT fx.call('x', format('SELECT id::text FROM public.detachments WHERE id = %L FOR UPDATE', fx.d(2)));
SELECT fx.send('ap', 'ap', ${gApply});
SELECT fx.wait_blocked('ap', 'x');
SELECT fx.send('sv', 'sv', ${gRecode});
SELECT fx.wait_blocked('sv', 'ap');
SELECT fx.exec('x', 'COMMIT');
SELECT fx.settle('sv', 'sv', 'ap', 'ap');`
// a REAL deadlock, not a timeout: 40P01 on the recode, or Apply's deadlock_detected answered as busy. Apply's busy is also what its 5 s lock_timeout
// answers, and the harness sees only the answer, so busy counts only when it came back well inside the lock_timeout (a deadlock is cut after
// deadlock_timeout, 1 s).
const deadlocked = `${out('sv')} = '40P01' OR (${reason('ap')} = 'busy' AND (SELECT ms FROM fx.out WHERE step = 'ap') < 4000)`
// what the control prints when it does not bite: every step's outcome and elapsed ms
const gGot = `(SELECT string_agg(step || '=' || outcome || ':' || ms || 'ms:' || coalesce(left(detail, 80), ''), ' / ' ORDER BY step) FROM fx.out)`
// g3: Apply waits on the store row M1 held by x (its FOR SHARE statement has already fixed its snapshot: M3 is not linked in it); M3 is linked onto
// S2 and COMMITS meanwhile (the detachment row is still free); x then commits and Apply carries on to its detachment locks
const gLinkBetween = `${open('x', 'sv', 'ap')}
SELECT fx.exec('x', 'BEGIN');
SELECT fx.call('x', format('SELECT id::text FROM public.mcdo_stores WHERE id = %L FOR UPDATE', '${M1}'));
SELECT fx.send('ap', 'ap', ${gApply});
SELECT fx.wait_blocked('ap', 'x');
SELECT fx.send('sv', 'sv', format('UPDATE public.mcdo_stores SET detachment_id = %L WHERE id = %L RETURNING id::text', fx.d(2), '${M3}'));
SELECT fx.finish('sv', 'sv');
SELECT fx.exec('x', 'COMMIT');
SELECT fx.finish('ap', 'ap');`

export default {
  fixture,
  payload: MIG,
  arms: [
    { name: '0. SMOKE: the payload loads, the world builds, a dry run and a real apply commit, the proposal is applied',
      check: `
${world()}
${assert(`has_function_privilege('service_role', 'public.sa_territory_apply(uuid,uuid,boolean,text)', 'EXECUTE') AND NOT has_function_privilege('authenticated', 'public.sa_territory_apply(uuid,uuid,boolean,text)', 'EXECUTE')`, 'smoke: apply is service_role only')}
${assert(`(SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure('public.clear_supervisor_assignment_on_permanent_out()')) LIKE '%supervisor_exit_snapshots%'`, 'smoke: the offboarding trigger must be the one that saves the exit')}
${assert(`length(fx.hash('P')) = 32 AND fx.hash('P') = fx.hash('P') AND fx.sa(2) = '1' AND fx.grp(1) = 3 AND fx.grp(2) = 3 AND fx.grp(3) = 4 AND fx.gapless_ok() AND fx.mirror_ok()`, 'smoke: the world must be as drawn in the header')}
SELECT public.sa_territory_apply(fx.actor(), fx.pid('P'), false, fx.hash('P'));
${assert(`fx.pstatus('P') = 'applied' AND fx.sa(2) = '3' AND fx.nrec('P') = 1`, 'smoke: apply must commit')}`,
      expect: 'pass' },

    // ---- a. ordinary assignment write vs Apply ----
    { name: 'a1. ordinary supervisor write FIRST (uncommitted), Apply queues on the advisory lock, then applies; no 40P01',
      check: `${world()}
${sched({ hold: q(sync(2, 1)), holdCall: true, arm: applyP, advisory: true })}
${assert(`${out('arm')} = 'ok' AND ${status('arm')} = 'applied' AND fx.sa(2) = '3' AND ${noDeadlock('arm')}`, 'a1: Apply must complete after the writer commits (same SA, so the hash and the base still hold)')}
${fin}`,
      expect: 'pass' },
    { name: 'a2. Apply FIRST (uncommitted), the ordinary write queues, then completes after it: serial, no 40P01',
      check: `${world()}
${sched({ hold: applyP, holdRecord: true, arm: q(sync(2, 1)), advisory: true })}
${assert(`${status('hold')} = 'applied' AND ${out('arm')} = 'P0001' AND ${detail('arm')} LIKE '%at most one Security Assistant%' AND ${noDeadlock('arm')}`, 'a2: Apply completes; the queued writer (its DELETE snapshot predates the Apply) is cleanly refused by the SA-uniqueness trigger')}
${assert(`fx.sa(2) = '3' AND fx.nrec('P') = 1 AND fx.pstatus('P') = 'applied'`, 'a2: serial order: the Apply stands, the refused writer wrote nothing')}
${fin}`,
      expect: 'pass' },

    // ---- b. draft-row edit vs Apply ----
    { name: 'b1. Apply FIRST, then a draft-row edit: the edit waits on the proposal row and is told proposal_not_draft (55000)',
      check: `${world()}
${sched({ hold: applyP, holdRecord: true, arm: `format('SELECT public.sa_territory_clear_rows(%L, %L, ARRAY[%L]::uuid[])::text', fx.actor(), fx.pid('P'), fx.d(2))` })}
${assert(`${status('hold')} = 'applied' AND ${out('arm')} = '55000'`, 'b1: the edit must see an applied proposal')}
${assert(`(SELECT count(*) FROM public.sa_territory_proposal_rows WHERE proposal_id = fx.pid('P')) = 1 AND fx.sa(2) = '3'`, 'b1: the applied proposal keeps its row')}`,
      expect: 'pass' },
    { name: 'b2. draft-row edit FIRST (uncommitted), Apply queues on the proposal row and then sees the empty draft: diff_changed, nothing written',
      check: `${world()}
${sched({ hold: `format('SELECT public.sa_territory_clear_rows(%L, %L, ARRAY[%L]::uuid[])::text', fx.actor(), fx.pid('P'), fx.d(2))`, holdRecord: true, arm: applyP })}
${assert(`${out('arm')} = 'ok' AND ${reason('arm')} = 'diff_changed' AND fx.sa(2) = '1' AND fx.pstatus('P') = 'draft' AND fx.nrec('P') = 0`, 'b2: Apply must not mix the old hash with the edited draft')}`,
      expect: 'pass' },

    // ---- c. overlapping proposals ----
    { name: 'c. two proposals on one store: the first applies (uncommitted), the second queues and fails the compare-and-set (conflict)',
      check: `${world()}
${sched({ hold: applyP, holdRecord: true, arm: applyQ, advisory: true })}
${assert(`${status('hold')} = 'applied' AND ${out('arm')} = 'ok' AND ${reason('arm')} = 'refused' AND ${refusal('arm')} = 'conflict'`, 'c: the second proposal must be refused with conflict')}
${assert(`fx.sa(2) = '3' AND fx.pstatus('Q') = 'draft' AND fx.nrec('Q') = 0`, 'c: the store keeps the first proposal SA; the second wrote nothing')}`,
      expect: 'pass' },

    // ---- d. employee writers ----
    { name: 'd1. STATUS writer on the TARGET first (uncommitted): Apply queues on the advisory lock, then refuses inactive_target; no 40P01',
      check: `${world()}
${sched({ hold: q(resign(3)), arm: applyP, advisory: true })}
${assert(`${out('arm')} = 'ok' AND ${reason('arm')} = 'refused' AND ${refusal('arm')} = 'inactive_target' AND fx.sa(2) = '1' AND fx.estatus(3) = 'resigned'`, 'd1: the resigned target must be refused')}`,
      expect: 'pass' },
    { name: 'd2. Apply FIRST (uncommitted), a STATUS writer on the target queues behind the employee share, then completes; no 40P01, store ends empty',
      check: `${world()}
${sched({ hold: applyP, holdRecord: true, arm: q(resign(3)) })}
${assert(`${status('hold')} = 'applied' AND ${out('arm')} = 'ok' AND ${noDeadlock('arm')} AND fx.estatus(3) = 'resigned' AND fx.sa(2) = ''`, 'd2: the writer completes after Apply; offboarding removes the new SA from the store')}
${fin}`,
      expect: 'pass' },
    { name: 'd3. STATUS writer on the SOURCE first (uncommitted): Apply queues, then refuses conflict (the store was emptied)',
      check: `${world()}
${sched({ hold: q(resign(1)), arm: applyP, advisory: true })}
${assert(`${out('arm')} = 'ok' AND ${reason('arm')} = 'refused' AND ${refusal('arm')} = 'conflict' AND fx.sa(2) = '' AND fx.nrec('P') = 0`, 'd3: the emptied source must fail the compare-and-set')}`,
      expect: 'pass' },
    { name: 'd4. an ordinary employee UPDATE holds the target row: Apply answers busy AT ONCE (never waits); a retry after the commit applies',
      check: `${world()}
${sched({ hold: q(touch(3)), arm: applyP, wait: 'parked_or_done' })}
${assert(`${out('arm')} = 'ok' AND ${reason('arm')} = 'busy' AND NOT (SELECT b FROM was_busy) AND fx.sa(2) = '1' AND fx.nrec('P') = 0 AND ${noDeadlock('arm')}`, 'd4: Apply must return busy without waiting and write nothing')}
SELECT public.sa_territory_apply(fx.actor(), fx.pid('P'), false, fx.hash('P'));
${assert(`fx.sa(2) = '3' AND fx.pstatus('P') = 'applied'`, 'd4: a retry once the row is free must apply')}`,
      expect: 'pass' },
    { name: 'd5. a STATUS writer PARKED after its row lock (before it asks for the advisory lock): Apply answers busy at once, the writer then completes; no 40P01',
      setup: barrierTrigger,
      check: `${world()}
CREATE TEMP TABLE hh AS SELECT fx.hash('P') AS h;
${open('bar', 'w', 'ap')}
SELECT fx.exec('bar', 'BEGIN');
SELECT fx.call('bar', 'SELECT pg_advisory_xact_lock(${BARRIER_KEY})::text');
SELECT fx.send('w', 'w', ${q(resign(3))});
SELECT fx.wait_blocked('w', 'bar');
SELECT fx.send('ap', 'ap', ${applyP});
SELECT fx.wait_parked_or_done('ap');
CREATE TEMP TABLE ap_waited AS SELECT dblink_is_busy('ap') = 1 AS b;
SELECT fx.exec('bar', 'COMMIT');
SELECT fx.settle('w', 'w', 'ap', 'ap');
${assert(`NOT (SELECT b FROM ap_waited) AND ${reason('ap')} = 'busy' AND ${out('w')} = 'ok' AND ${noDeadlock('w', 'ap')} AND fx.sa(2) = '1' AND fx.estatus(3) = 'resigned'`, 'd5: Apply must answer busy without waiting on the employee row, and the writer must complete')}`,
      expect: 'pass' },
    { name: 'd5. CONTROL: with a BLOCKING employee FOR SHARE the same schedule makes Apply WAIT on the row it needs while it holds the advisory lock',
      payload: MIG_BLOCKING_SHARE,
      setup: barrierTrigger,
      check: `${world()}
CREATE TEMP TABLE hh AS SELECT fx.hash('P') AS h;
${open('bar', 'w', 'ap')}
SELECT fx.exec('bar', 'BEGIN');
SELECT fx.call('bar', 'SELECT pg_advisory_xact_lock(${BARRIER_KEY})::text');
SELECT fx.send('w', 'w', ${q(resign(3))});
SELECT fx.wait_blocked('w', 'bar');
SELECT fx.send('ap', 'ap', ${applyP});
SELECT fx.wait_parked_or_done('ap');
CREATE TEMP TABLE ap_waited AS SELECT dblink_is_busy('ap') = 1 AS b;
SELECT fx.exec('bar', 'COMMIT');
SELECT fx.settle('w', 'w', 'ap', 'ap');
${verdict(`(SELECT b FROM ap_waited)`, 'd5: Apply waited on the employee row', `(SELECT b FROM ap_waited)::text`)}`,
      expectError: 'd5: Apply waited on the employee row' },
    { name: 'd6. employee_type writer on the target FIRST (uncommitted): Apply queues on the advisory lock, then refuses inactive_target (no longer an sa)',
      check: `${world()}
${sched({ hold: q(retype(3)), arm: applyP, advisory: true })}
${assert(`${out('arm')} = 'ok' AND ${reason('arm')} = 'refused' AND ${refusal('arm')} = 'inactive_target' AND fx.sa(2) = '1'`, 'd6: the retyped target must be refused')}`,
      expect: 'pass' },
    { name: 'd7. Apply FIRST (uncommitted), an employee_type writer on the target queues on the advisory lock (its statement trigger), then completes; no 40P01',
      check: `${world()}
${sched({ hold: applyP, holdRecord: true, arm: q(retype(3)), advisory: true })}
${assert(`${status('hold')} = 'applied' AND ${out('arm')} = 'ok' AND ${noDeadlock('arm')} AND fx.etype(3) = 'supervisor' AND fx.sa(2) = '3'`, 'd7: serial: the change stands, then the retype')}
${fin.replace('fx.gapless_ok() AND ', '')}`,
      expect: 'pass' },
    { name: 'd8. store groups OFF: an ordinary assignment insert for the target waits ONLY on the advisory lock (the always-on SA-write lock), never on Apply employee FOR SHARE / detachment FOR NO KEY UPDATE, and completes after Apply commits',
      setup: `UPDATE public.clients SET gapless_store_groups = false;`,
      check: `${world(false)}
${sched({ hold: applyP, holdRecord: true, arm: `'INSERT INTO public.detachment_supervisors (detachment_id, employee_id, position) VALUES (${dq(8)}, ${eq(3)}, ''Detachment Commander'')'`, advisory: true })}
${assert(`${status('hold')} = 'applied' AND ${out('arm')} = 'ok' AND ${noDeadlock('arm')}`, 'd8: the insert is queued by the advisory lock alone (the row-lock/FK path is not what blocks it) and completes after Apply commits')}`,
      expect: 'pass' },

    // R1-B1: store groups OFF + an EMPTY store: nothing for Apply's row locks to hold, and store_groups_lock_first takes no advisory lock
    { name: 'd9. store groups OFF, EMPTY store: Apply FIRST (uncommitted) puts e3 on S8; an ordinary SA insert for S8 queues on the advisory lock and is then refused (one SA only)',
      setup: `UPDATE public.clients SET gapless_store_groups = false;`,
      check: `${world(false)}
${sched({ hold: applyE, holdRecord: true, arm: insertSa4, advisory: true })}
${assert(`${status('hold')} = 'applied' AND ${out('arm')} = 'P0001' AND ${detail('arm')} LIKE '%at most one Security Assistant%' AND ${noDeadlock('arm')}`, 'd9: the second SA insert must be refused once Apply has committed')}
${assert(`fx.sa(8) = '3' AND fx.mirror_ok()`, 'd9: S8 has exactly the applied SA')}`,
      expect: 'pass' },
    { name: 'd9. CONTROL: without the always-on SA-write lock the same schedule lets both transactions commit: TWO SAs on one store',
      payload: MIG_NO_SA_LOCK,
      setup: `UPDATE public.clients SET gapless_store_groups = false;`,
      check: `${world(false)}
${sched({ hold: applyE, holdRecord: true, arm: insertSa4, wait: 'parked_or_done' })}
${verdict(`(SELECT count(*) FROM public.detachment_supervisors WHERE detachment_id = ${d(8)} AND position = 'Security Assistant') = 2`, 'd9: two SAs on one store', `fx.sa(8)`)}`,
      expectError: 'd9: two SAs on one store' },
    { name: 'd10. store groups OFF, EMPTY store: an ordinary SA insert FIRST (uncommitted), Apply queues on the advisory lock, then refuses conflict (the store is no longer empty)',
      setup: `UPDATE public.clients SET gapless_store_groups = false;`,
      check: `${world(false)}
${sched({ hold: insertSa4, arm: applyE, advisory: true })}
${assert(`${out('arm')} = 'ok' AND ${reason('arm')} = 'refused' AND ${refusal('arm')} = 'conflict' AND fx.sa(8) = '4' AND fx.nrec('E') = 0`, 'd10: Apply must see the committed insert and refuse')}`,
      expect: 'pass' },

    // ---- g. (#2078) lock ORDER of the real function vs McDo store writers: mcdo_stores -> detachments ----
    // World: store groups off. Proposal G moves BOTH S1 and S2 to e3. McDo stores M1 on S1 and M2 on S2 (linked, copies set by the real triggers),
    // M3 free (g3 only: S2 has no store there). Every session is a dblink session; "blocked" is observed through pg_blocking_pids, never slept for.
    { name: 'g0. the real function with LINKED McDo stores (the stores-then-detachments locks), no race: dry-run hash, apply, records',
      check: `${gWorld(true)}
SELECT public.sa_territory_apply(fx.actor(), fx.pid('G'), false, (SELECT h FROM hh));
${assert(`fx.pstatus('G') = 'applied' AND fx.sa(1) = '3' AND fx.sa(2) = '3' AND fx.nrec('G') = 2`, 'g0: the apply must commit with linked stores')}`,
      expect: 'pass' },

    { name: 'g1. a store RECODE parked mid-statement (store row locked, detachment not yet) vs Apply: Apply queues on the store, both commit; no 40P01, no busy',
      setup: gPause,
      check: `${gWorld(true)}
${gPark}
${assert(`${out('sv')} = 'ok' AND ${out('ap')} = 'ok' AND ${status('ap')} = 'applied' AND ${noDeadlock('sv', 'ap')}`, 'g1: both must commit (Apply waits for the recode on the store row, never the reverse)')}
${assert(`(SELECT store_code FROM public.mcdo_stores WHERE id = '${M2}') = 'G2X' AND (SELECT store_code FROM public.detachments WHERE id = ${d(2)}) = 'G2X' AND fx.sa(1) = '3' AND fx.sa(2) = '3' AND fx.nrec('G') = 2`, 'g1: the recode and the apply both stand')}`,
      expect: 'pass' },
    { name: 'g1. CONTROL: the previous order (20261121110000: detachments, THEN stores) deadlocks on the same schedule',
      payload: MIG_OLD,
      setup: gPause,
      check: `${gWorld(true)}
${gPark}
${verdict(deadlocked, 'g1: the old order deadlocked (40P01 on the recode, or Apply busy)', gGot)}`,
      expectError: 'g1: the old order deadlocked (40P01 on the recode, or Apply busy)' },

    { name: 'g2. Apply PAUSED between its lock statements (a third session holds the detachment) vs a store recode arriving then: the recode queues on Apply, both commit',
      check: `${gWorld(true)}
${gPaused}
${assert(`${out('sv')} = 'ok' AND ${out('ap')} = 'ok' AND ${status('ap')} = 'applied' AND ${noDeadlock('sv', 'ap')}`, 'g2: both must commit, the recode after Apply')}
${assert(`(SELECT store_code FROM public.detachments WHERE id = ${d(2)}) = 'G2X' AND fx.sa(2) = '3' AND fx.nrec('G') = 2`, 'g2: the recode and the apply both stand')}`,
      expect: 'pass' },
    { name: 'g2. CONTROL: the previous order deadlocks on the same schedule (Apply holds the detachment and wants the store; the recode holds the store and wants the detachment)',
      payload: MIG_OLD,
      check: `${gWorld(true)}
${gPaused}
${verdict(deadlocked, 'g2: the old order deadlocked (40P01 on the recode, or Apply busy)', gGot)}`,
      expectError: 'g2: the old order deadlocked (40P01 on the recode, or Apply busy)' },

    { name: 'g3. a store LINKED onto a proposal detachment and COMMITTED between the two lock statements: Apply answers busy via the re-check, nothing written; the retry applies',
      check: `${gWorld(false)}
${gLinkBetween}
${assert(`${out('sv')} = 'ok' AND ${out('ap')} = 'ok' AND ${reason('ap')} = 'busy' AND fx.sa(1) = '1' AND fx.sa(2) = '1' AND fx.pstatus('G') = 'draft' AND fx.nrec('G') = 0`, 'g3: Apply must answer busy and write nothing')}
${assert(`(SELECT detachment_id FROM public.mcdo_stores WHERE id = '${M3}') = ${d(2)} AND (SELECT store_code FROM public.detachments WHERE id = ${d(2)}) = 'G3'`, 'g3: the link that moved in stands (committed, copy set)')}
SELECT public.sa_territory_apply(fx.actor(), fx.pid('G'), false, (SELECT h FROM hh));
${assert(`fx.pstatus('G') = 'applied' AND fx.sa(1) = '3' AND fx.sa(2) = '3'`, 'g3: the retry, with the store set stable, applies')}`,
      expect: 'pass' },
    { name: 'g3. CONTROL: without the re-read Apply goes on with the stale store set and applies',
      payload: MIG_NO_RECHECK,
      check: `${gWorld(false)}
${gLinkBetween}
${verdict(`${status('ap')} = 'applied' AND (SELECT detachment_id FROM public.mcdo_stores WHERE id = '${M3}') = ${d(2)}`, 'g3: Apply applied although a store was linked onto its detachment meanwhile', `coalesce(${detail('ap')}, 'null')`)}`,
      expectError: 'g3: Apply applied although a store was linked onto its detachment meanwhile' },

    // ---- e. move_store_group_branch vs Apply ----
    { name: 'e1. move_store_group_branch FIRST (uncommitted), Apply queues on the advisory lock; both complete, numbering stays gapless',
      check: `${world()}
${sched({ holdRaw: moveHold, arm: applyP, advisory: true })}
${assert(`${status('arm')} = 'applied' AND fx.sa(2) = '3' AND fx.grp(7) IS NOT NULL`, 'e1: Apply and the move both complete')}
${fin}`,
      expect: 'pass' },
    { name: 'e2. Apply FIRST (uncommitted), move_store_group_branch queues behind it; both complete, numbering stays gapless',
      check: `${world()}
${sched({ hold: applyP, holdRecord: true, arm: q(move), advisory: true })}
${assert(`${status('hold')} = 'applied' AND ${out('arm')} = 'ok' AND ${noDeadlock('arm')} AND fx.sa(2) = '3' AND fx.grp(7) IS NOT NULL`, 'e2: both must complete')}
${fin}`,
      expect: 'pass' },

    // ---- f + R0. committed state, then the full restore ----
    { name: 'f/R0. after COMMIT: the in-transaction renumbering left the commit flush nothing to do, names / relievers / mirror are consistent; then restore puts back EVERYTHING (rows with ids, numbers, names, relievers)',
      check: `${world()}
CREATE TEMP TABLE s0 AS SELECT fx.snap() AS s, (SELECT count(*) FROM public.store_group_renumber_log WHERE trigger_source = 'commit' AND client_id = fx.c()) AS commits;
CREATE TEMP TABLE ap AS SELECT public.sa_territory_apply(fx.actor(), fx.pid('P'), false, fx.hash('P')) AS j;
${assert(`(SELECT j ->> 'status' FROM ap) = 'applied' AND fx.sa(2) = '3' AND fx.sa(1) = '1'`, 'f: apply must commit')}
${assert(`(SELECT count(*) FROM public.store_group_renumber_log WHERE trigger_source = 'commit' AND client_id = fx.c()) = (SELECT commits FROM s0)`, 'f: the deferred commit-time flush must have found nothing to do')}
${assert(`(SELECT count(*) FROM public.store_group_renumber_log WHERE trigger_source = 'rpc:territory_apply' AND client_id = fx.c()) >= 1`, 'f: the in-transaction renumber is logged')}
${assert(`fx.grp(1) = 3 AND fx.grp(2) = 4 AND fx.grp(3) = 5 AND fx.grp(5) = 1 AND fx.grp(6) = 2`, 'f: group 3 split (S2 -> 4) and the later groups shifted')}
${assert(`fx.gname(3) = 'North' AND fx.gname(4) = 'North' AND fx.gname(5) = 'South' AND fx.gname(1) = 'East' AND fx.gname(2) = 'West'`, 'f: names follow their group (a split group names both halves)')}
${assert(`(SELECT store_group FROM public.store_group_relievers WHERE client_id = fx.c()) = fx.grp(2) AND (SELECT detachment_id FROM public.store_group_relievers WHERE client_id = fx.c()) = ${d(2)}`, 'f: the reliever pointer follows its branch')}
${assert(`fx.gapless_ok() AND fx.mirror_ok()`, 'f: gapless numbering with one SA per number; sa_store_assignments equals the position-SA set')}
${assert(`(SELECT s FROM s0) IS DISTINCT FROM fx.snap()`, 'R0: the apply must have changed something')}
CREATE TEMP TABLE rep AS SELECT * FROM fx.restore(fx.pid('P'), NULL, true);
${assert(`(SELECT s FROM s0) = fx.snap()`, 'R0: after the restore COMMITs, rows (with ids), group numbers, names and relievers must equal the originals')}
${assert(`(SELECT count(*) FROM rep WHERE detail = 'restored') = 1 AND (SELECT count(*) FROM rep WHERE detail LIKE 're-merged%') >= 1`, 'R0: the report lists the restored store and the re-merged groups')}
${assert(`fx.gapless_ok() AND fx.mirror_ok() AND (SELECT count(*) FROM public.store_group_renumber_log WHERE trigger_source = 'commit' AND client_id = fx.c()) = (SELECT commits FROM s0)`, 'R0: and the commit flush after the restore also had nothing to do')}`,
      expect: 'pass' },

    // ---- R a-d ----
    { name: 'R(a). an UNRELATED change between Apply and restore (another store SA, another group name): restore still succeeds and re-merges',
      check: `${world()}
CREATE TEMP TABLE s0 AS SELECT fx.snap() AS s;
SELECT public.sa_territory_apply(fx.actor(), fx.pid('P'), false, fx.hash('P'));
SELECT public.sync_detachment_supervisors(${d(5)}, '[{"employee_id":"${'e4e4e4e4-0000-4000-8000-000000000007'}","position":"Security Assistant"}]'::jsonb);
UPDATE public.store_group_names SET name = 'East2' WHERE client_id = fx.c() AND store_group = 1;
CREATE TEMP TABLE rep AS SELECT * FROM fx.restore(fx.pid('P'), NULL, true);
${assert(`fx.sa(2) = '1' AND fx.grp(2) = fx.grp(1) AND fx.grp(2) = 3 AND fx.grp(3) = 4 AND fx.gname(3) = 'North' AND fx.gname(4) = 'South'`, 'R(a): S2 is back on e1 in its original group, names back')}
${assert(`fx.sa(5) = '7' AND fx.gname(1) = 'East2'`, 'R(a): the unrelated assignment and group name edit survive')}
${assert(`(SELECT count(*) FROM rep WHERE detail LIKE 're-merged%') >= 1 AND fx.gapless_ok() AND fx.mirror_ok()`, 'R(a): the affected groups were re-merged')}`,
      expect: 'pass' },
    { name: 'R(b). a store changed since Apply is listed (skipped_changed) and skipped while the others restore',
      check: `${world()}
SELECT public.sa_territory_apply(fx.actor(), fx.pid('P2'), false, fx.hash('P2'));
SELECT public.sync_detachment_supervisors(${d(3)}, '[{"employee_id":"e4e4e4e4-0000-4000-8000-000000000008","position":"Security Assistant"}]'::jsonb);
CREATE TEMP TABLE rep AS SELECT * FROM fx.restore(fx.pid('P2'), NULL, true);
${assert(`fx.sa(2) = '1' AND fx.sa(3) = '8'`, 'R(b): S2 restored, S3 left on its newer SA')}
${assert(`(SELECT count(*) FROM rep WHERE detachment_id = ${d(3)} AND detail LIKE 'skipped_changed%') = 1 AND (SELECT count(*) FROM rep WHERE detachment_id = ${d(2)} AND detail = 'restored') = 1`, 'R(b): the report lists the skipped store and the restored one')}
${assert(`fx.gapless_ok() AND fx.mirror_ok()`, 'R(b): consistent afterwards')}`,
      expect: 'pass' },
    { name: 'R(c). a resigned and a DELETED before-employee: needs_decision (skipped); restore EMPTY for both works',
      check: `${world()}
SELECT public.sa_territory_apply(fx.actor(), fx.pid('P2'), false, fx.hash('P2'));
UPDATE public.employees SET status = 'resigned' WHERE id = ${e(1)};
DELETE FROM public.employees WHERE id = ${e(2)};
CREATE TEMP TABLE s1 AS SELECT fx.snap() AS s;
CREATE TEMP TABLE rep1 AS SELECT * FROM fx.restore(fx.pid('P2'), NULL, true);
${assert(`(SELECT count(*) FROM rep1 WHERE detail LIKE 'needs_decision%') = 2 AND (SELECT s FROM s1) = fx.snap() AND fx.sa(2) = '3' AND fx.sa(3) = '4'`, 'R(c): both stores need a decision and nothing was changed (skip works)')}
CREATE TEMP TABLE rep2 AS SELECT * FROM fx.restore(fx.pid('P2'), '{${'d4d4d4d4-0000-4000-8000-000000000002'},${'d4d4d4d4-0000-4000-8000-000000000003'}}', true);
${assert(`(SELECT count(*) FROM rep2 WHERE detail = 'restored_empty') = 2 AND fx.sa(2) = '' AND fx.sa(3) = ''`, 'R(c): restore EMPTY removes the new SAs and re-inserts nobody')}
${assert(`fx.gapless_ok() AND fx.mirror_ok()`, 'R(c): consistent afterwards')}`,
      expect: 'pass' },
    { name: 'R(d). an affected group whose membership changed since Apply is listed group_manual and not re-merged, while assignments are still restored',
      check: `${world()}
SELECT public.sa_territory_apply(fx.actor(), fx.pid('P'), false, fx.hash('P'));
SELECT public.sync_detachment_supervisors(${d(6)}, '[{"employee_id":"e4e4e4e4-0000-4000-8000-000000000003","position":"Security Assistant"}]'::jsonb);
UPDATE public.detachments SET store_group = (SELECT store_group FROM public.detachments WHERE id = ${d(2)}) WHERE id = ${d(6)};
CREATE TEMP TABLE rep AS SELECT * FROM fx.restore(fx.pid('P'), NULL, true);
${assert(`fx.sa(2) = '1' AND (SELECT count(*) FROM rep WHERE kind = 'group' AND detail LIKE 'group_manual%') >= 1 AND (SELECT count(*) FROM rep WHERE detail LIKE 're-merged%') = 0`, 'R(d): assignments restored, the changed group listed for manual repair, none re-merged')}
${assert(`fx.gapless_ok() AND fx.mirror_ok()`, 'R(d): consistent afterwards')}`,
      expect: 'pass' },

    // R1-B2 / B3 / F1 / F2
    { name: 'R(e). the apply PERMUTES group numbers (groups 2 and 3 swap): eligibility is decided against the pre-write snapshot, everything is put back',
      check: `${world()}
CREATE TEMP TABLE s0 AS SELECT fx.snap() AS s;
SELECT public.sa_territory_apply(fx.actor(), fx.pid('PM'), false, fx.hash('PM'));
${assert(`fx.grp(5) = 1 AND fx.grp(1) = 2 AND fx.grp(2) = 2 AND fx.grp(6) = 3 AND fx.gapless_ok()`, 'R(e): the apply must permute groups 2 and 3')}
CREATE TEMP TABLE rep AS SELECT * FROM fx.restore(fx.pid('PM'), NULL, true);
${assert(`(SELECT s FROM s0) = fx.snap()`, 'R(e): rows, group numbers, names and relievers must equal the originals')}
${assert(`(SELECT count(*) FROM rep WHERE detail LIKE 'group_manual%') = 0 AND fx.gapless_ok() AND fx.mirror_ok()`, 'R(e): no group is left for manual repair')}`,
      expect: 'pass' },
    { name: 'R(f). names and a reliever edited after the apply (membership unchanged): an edit stays with its GROUP, never with the number; recorded names of vacated numbers are written back',
      check: `${world()}
SELECT public.sa_territory_apply(fx.actor(), fx.pid('P'), false, fx.hash('P'));
UPDATE public.store_group_names SET name = 'North-1' WHERE client_id = fx.c() AND store_group = 3;
UPDATE public.store_group_names SET name = 'North-2' WHERE client_id = fx.c() AND store_group = 4;
DELETE FROM public.store_group_relievers WHERE client_id = fx.c();
INSERT INTO public.store_group_relievers (client_id, store_group, detachment_id) VALUES (fx.c(), 3, ${d(1)});
CREATE TEMP TABLE rep AS SELECT * FROM fx.restore(fx.pid('P'), NULL, true);
${assert(`fx.sa(2) = '1' AND fx.grp(2) = 3 AND fx.grp(3) = 4`, 'R(f): assignments and numbers are back')}
${assert(`fx.gname(3) = 'North-1' AND fx.gname(4) = 'South' AND fx.gname(5) IS NULL AND fx.gname(1) = 'East' AND fx.gname(2) = 'West'`, 'R(f): the edit of the group that stayed (3) is kept; the edit of the split half (4) does NOT label the group now on number 4 (S3, South): its recorded name is written back')}
${assert(`(SELECT count(*) FROM public.store_group_relievers WHERE client_id = fx.c()) = 1 AND (SELECT detachment_id FROM public.store_group_relievers WHERE client_id = fx.c() AND store_group = 3) = ${d(1)}`, 'R(f): the reliever chosen after the apply (on a store of group 3) wins over the recorded one')}
${assert(`(SELECT count(*) FROM rep WHERE kind = 'group' AND detail LIKE 'name_kept: %group 3%') = 1 AND (SELECT count(*) FROM rep WHERE kind = 'group' AND detail LIKE 'name_not_carried: %group 4%') = 1 AND (SELECT count(*) FROM rep WHERE kind = 'group' AND detail LIKE 'reliever_kept: %group 3%') = 1`, 'R(f): the kept and the not-carried edits are reported, naming the right group')}
${assert(`fx.gapless_ok() AND fx.mirror_ok()`, 'R(f): consistent afterwards')}`,
      expect: 'pass' },
    { name: 'R(g). a SKIPPED store in a split group: its split-off group is group_manual, the other restored store re-merges, and the final check does NOT roll the restore back',
      check: `${world()}
SELECT public.sa_territory_apply(fx.actor(), fx.pid('P2'), false, fx.hash('P2'));
SELECT public.sync_detachment_supervisors(${d(2)}, '[{"employee_id":"e4e4e4e4-0000-4000-8000-000000000008","position":"Security Assistant"}]'::jsonb);
CREATE TEMP TABLE rep AS SELECT * FROM fx.restore(fx.pid('P2'), NULL, true);
${assert(`fx.sa(2) = '8' AND fx.sa(3) = '2' AND fx.sa(1) = '1'`, 'R(g): S3 restored, S2 left on its newer SA')}
${assert(`(SELECT count(*) FROM rep WHERE detachment_id = ${d(2)} AND detail LIKE 'skipped_changed%') = 1 AND (SELECT count(*) FROM rep WHERE detachment_id = ${d(3)} AND detail = 'restored') = 1`, 'R(g): the skipped and the restored store are listed')}
${assert(`(SELECT count(*) FROM rep WHERE kind = 'group' AND detail LIKE 'group_manual%') >= 1 AND fx.grp(1) <> fx.grp(2)`, 'R(g): the group holding the skipped store is listed and not re-merged next to S1')}
${assert(`fx.gapless_ok() AND fx.mirror_ok()`, 'R(g): consistent afterwards')}
${assert(`fx.gname(fx.grp(2)) = 'North' AND (SELECT detachment_id FROM public.store_group_relievers WHERE client_id = fx.c() AND store_group = fx.grp(2)) = ${d(2)}`, 'R(g) R3-F1: the left-alone group of S2 keeps its name (North) and its reliever (S2)')}
${assert(`fx.gname(fx.grp(3)) = 'South' AND (SELECT count(*) FROM rep WHERE kind = 'group' AND detail LIKE 'group_manual: group 5 was not re-merged%number 4%group 4%') = 1`, 'R(g) R3-F1: the group that wanted number 4 keeps its own name (South) and is listed group_manual, naming both groups')}`,
      expect: 'pass' },
    { name: 'R(h). a before-employee who is no longer an SA (reclassified after the apply) needs_decision, like a resigned one; restore EMPTY works',
      check: `${world()}
SELECT public.sa_territory_apply(fx.actor(), fx.pid('P'), false, fx.hash('P'));
UPDATE public.employees SET employee_type = 'supervisor' WHERE id = ${e(1)};
CREATE TEMP TABLE s1 AS SELECT fx.snap() AS s;
CREATE TEMP TABLE rep1 AS SELECT * FROM fx.restore(fx.pid('P'), NULL, true);
${assert(`(SELECT count(*) FROM rep1 WHERE detachment_id = ${d(2)} AND detail LIKE 'needs_decision%') = 1 AND fx.sa(2) = '3' AND (SELECT s FROM s1) = fx.snap()`, 'R(h): the store is left alone and listed')}
CREATE TEMP TABLE rep2 AS SELECT * FROM fx.restore(fx.pid('P'), '{d4d4d4d4-0000-4000-8000-000000000002}', true);
${assert(`(SELECT count(*) FROM rep2 WHERE detail = 'restored_empty') = 1 AND fx.sa(2) = ''`, 'R(h): restore EMPTY removes the new SA and re-inserts nobody')}`,
      expect: 'pass' },

    { name: 'R(i). PERMUTATION + a group NAME edited after the apply: the edit follows its stores (group 2 -> 3), the recorded name of the vacated number is written back',
      check: `${world()}
SELECT public.sa_territory_apply(fx.actor(), fx.pid('PM'), false, fx.hash('PM'));
UPDATE public.store_group_names SET name = 'North-2' WHERE client_id = fx.c() AND store_group = 2;
CREATE TEMP TABLE rep AS SELECT * FROM fx.restore(fx.pid('PM'), NULL, true);
${assert(`fx.grp(1) = 3 AND fx.grp(2) = 3 AND fx.grp(6) = 2 AND fx.grp(5) = 1`, 'R(i): group numbers are back')}
${assert(`fx.gname(3) = 'North-2' AND fx.gname(2) = 'West' AND fx.gname(1) = 'East'`, 'R(i): the new name is on S1/S2 (number 3), West is back on S6 (number 2)')}
${assert(`(SELECT count(*) FROM rep WHERE kind = 'group' AND detail LIKE 'name_carried: %group 2%group 3%') = 1 AND fx.gapless_ok() AND fx.mirror_ok()`, 'R(i): the move of the edited name is reported, naming both numbers')}`,
      expect: 'pass' },
    { name: 'R(j). PERMUTATION + a RELIEVER changed after the apply: the pointer is re-keyed to its branch\'s restored number and wins over the recorded one (reported); not dropped by the renumber',
      check: `${world()}
SELECT public.sa_territory_apply(fx.actor(), fx.pid('PM'), false, fx.hash('PM'));
UPDATE public.store_group_relievers SET detachment_id = ${d(1)} WHERE client_id = fx.c() AND store_group = 2;
CREATE TEMP TABLE rep AS SELECT * FROM fx.restore(fx.pid('PM'), NULL, true);
${assert(`fx.grp(1) = 3 AND fx.grp(2) = 3 AND fx.grp(6) = 2`, 'R(j): group numbers are back')}
${assert(`(SELECT count(*) FROM public.store_group_relievers WHERE client_id = fx.c()) = 1 AND (SELECT store_group FROM public.store_group_relievers WHERE client_id = fx.c()) = 3 AND (SELECT detachment_id FROM public.store_group_relievers WHERE client_id = fx.c()) = ${d(1)}`, 'R(j): the pointer chosen after the apply (S1) survives on S1 group (3)')}
${assert(`(SELECT count(*) FROM rep WHERE kind = 'group' AND detail LIKE 'reliever_kept: %group 3%') = 1 AND fx.gapless_ok() AND fx.mirror_ok()`, 'R(j): reported against the right group')}`,
      expect: 'pass' },
    // R3-F1 (permutation): the group on the destination number is group_manual ('changed since the apply'): the returning group is not moved onto it
    { name: 'R(k). PERMUTATION, the group on the destination number changed since the apply (group_manual): the group that would return onto it is listed group_manual too, and its name / the other group\'s are untouched',
      check: `${world()}
SELECT public.sa_territory_apply(fx.actor(), fx.pid('PM'), false, fx.hash('PM'));
SELECT public.sync_detachment_supervisors(${d(7)}, '[{"employee_id":"e4e4e4e4-0000-4000-8000-000000000006","position":"Security Assistant"}]'::jsonb);
UPDATE public.detachments SET store_group = 3 WHERE id = ${d(7)};
CREATE TEMP TABLE nm AS SELECT fx.gname(fx.grp(1)) AS n_s1, fx.gname(fx.grp(6)) AS n_s6;
CREATE TEMP TABLE rep AS SELECT * FROM fx.restore(fx.pid('PM'), NULL, true);
${assert(`(SELECT count(*) FROM rep WHERE kind = 'group' AND detail LIKE 'group_manual: group 3 changed since the apply%') = 1 AND (SELECT count(*) FROM rep WHERE kind = 'group' AND detail LIKE 'group_manual: group 2 was not re-merged%number 3%group 3%') = 1 AND (SELECT count(*) FROM rep WHERE detail LIKE 're-merged%') = 0`, 'R(k): both groups are listed group_manual, naming both numbers; nothing re-merged')}
${assert(`fx.grp(1) = 2 AND fx.grp(2) = 2 AND fx.grp(6) = 3 AND fx.gname(2) = (SELECT n_s1 FROM nm) AND fx.gname(2) = 'North' AND fx.gname(3) = (SELECT n_s6 FROM nm) AND fx.gname(3) = 'West'`, 'R(k): the groups stay where they are and keep their own names (S1/S2 North on 2, S6 West on 3)')}
${assert(`fx.sa(5) = '5' AND fx.gapless_ok() AND fx.mirror_ok()`, 'R(k): the assignment is restored, consistent afterwards')}`,
      expect: 'pass' },
    // R3-F2: a removal on one number and a chosen pointer on another that lands on the same number
    { name: 'R(l). a reliever REMOVED on group 3 and S2 CHOSEN on group 4 after the apply: S2 is kept as reliever of 3 (a chosen pointer beats a removal), reported truthfully',
      check: `${world()}
UPDATE public.store_group_relievers SET detachment_id = ${d(1)} WHERE client_id = fx.c() AND store_group = 3;
SELECT public.sa_territory_apply(fx.actor(), fx.pid('P'), false, fx.hash('P'));
DELETE FROM public.store_group_relievers WHERE client_id = fx.c() AND store_group = 3;
INSERT INTO public.store_group_relievers (client_id, store_group, detachment_id) VALUES (fx.c(), 4, ${d(2)});
CREATE TEMP TABLE rep AS SELECT * FROM fx.restore(fx.pid('P'), NULL, true);
${assert(`fx.sa(2) = '1' AND fx.grp(2) = 3 AND fx.grp(1) = 3`, 'R(l): S2 is back on group 3')}
${assert(`(SELECT count(*) FROM public.store_group_relievers WHERE client_id = fx.c() AND store_group = 3) = 1 AND (SELECT detachment_id FROM public.store_group_relievers WHERE client_id = fx.c() AND store_group = 3) = ${d(2)}`, 'R(l): S2 is the reliever of group 3 (the choice beats the removal)')}
${assert(`(SELECT count(*) FROM rep WHERE kind = 'group' AND detail LIKE 'reliever_kept: the reliever chosen since the apply is kept on group 3%') = 1 AND (SELECT count(*) FROM rep WHERE kind = 'group' AND detail LIKE 'reliever_not_carried: the reliever of group 3 was removed since the apply, but a reliever chosen since the apply (store S2) is kept there%') = 1 AND (SELECT count(*) FROM rep WHERE detail LIKE '%not on a restored group number%' OR detail LIKE '%was written back%') = 0`, 'R(l): the kept choice and the overridden removal are reported truthfully; no "written back" line')}
${assert(`fx.gapless_ok() AND fx.mirror_ok()`, 'R(l): consistent afterwards')}`,
      expect: 'pass' },
    { name: 'R(m). two reliever pointers chosen since the apply whose stores return to ONE number: the one from the lowest group number is kept, the other is reported as not carried (and names the kept store)',
      check: `${world()}
DELETE FROM public.store_group_relievers WHERE client_id = fx.c();
SELECT public.sa_territory_apply(fx.actor(), fx.pid('P'), false, fx.hash('P'));
INSERT INTO public.store_group_relievers (client_id, store_group, detachment_id) VALUES (fx.c(), 3, ${d(1)}), (fx.c(), 4, ${d(2)});
CREATE TEMP TABLE rep AS SELECT * FROM fx.restore(fx.pid('P'), NULL, true);
${assert(`(SELECT count(*) FROM public.store_group_relievers WHERE client_id = fx.c() AND store_group = 3) = 1 AND (SELECT detachment_id FROM public.store_group_relievers WHERE client_id = fx.c() AND store_group = 3) = ${d(1)}`, 'R(m): S1 (chosen on the lowest group) is the reliever of group 3')}
${assert(`(SELECT count(*) FROM rep WHERE kind = 'group' AND detail LIKE 'reliever_not_carried: the reliever chosen since the apply on group 4 is not carried%group 3%already keeps%store S1%') = 1 AND (SELECT count(*) FROM rep WHERE detail LIKE '%was written back%') = 0`, 'R(m): the second pointer is reported with its own line naming the number and the kept store')}
${assert(`fx.gapless_ok() AND fx.mirror_ok()`, 'R(m): consistent afterwards')}`,
      expect: 'pass' },

    // #2004: the destination block fires only when the staying stores on the destination number are ALL strangers to it. A store added to the staying
    // half's group after the apply (Z next to S1) does not block: S1 still belongs to number 3, whose name and reliever are S1's group's.
    { name: 'R(n). a NEW store Z joined the staying half\'s group after the apply: the split-off group still re-merges onto that number (not group_manual), the group behind it follows, assignments restored',
      check: `${world()}
SELECT public.sa_territory_apply(fx.actor(), fx.pid('P'), false, fx.hash('P'));
${assert(`fx.grp(1) = 3 AND fx.grp(2) = 4 AND fx.grp(3) = 5 AND fx.sa(2) = '3'`, 'R(n): the apply splits S2 off group 3 to number 4 and shifts S3 to 5')}
SELECT public.sync_detachment_supervisors(${d(8)}, '[{"employee_id":"e4e4e4e4-0000-4000-8000-000000000001","position":"Security Assistant"}]'::jsonb);
UPDATE public.detachments SET store_group = 3 WHERE id = ${d(8)};
CREATE TEMP TABLE rep AS SELECT * FROM fx.restore(fx.pid('P'), NULL, true);
${assert(`fx.sa(2) = '1' AND (SELECT count(*) FROM rep WHERE detachment_id = ${d(2)} AND detail = 'restored') = 1`, 'R(n): the assignment is restored')}
${assert(`(SELECT count(*) FROM rep WHERE detail LIKE 'group_manual%') = 0 AND (SELECT count(*) FROM rep WHERE detail LIKE 're-merged%') >= 1`, 'R(n): no group is group_manual: the groups re-merged')}
${assert(`fx.grp(1) = 3 AND fx.grp(2) = 3 AND fx.grp(8) = 3 AND fx.grp(3) = 4 AND fx.grp(5) = 1 AND fx.grp(6) = 2`, 'R(n): S2 is back next to S1 (and Z) on number 3, S3 on 4, the others untouched')}
${assert(`fx.gname(3) = 'North' AND fx.gname(4) = 'South' AND fx.gname(5) IS NULL`, 'R(n): names follow their groups; number 5 is vacated')}
${assert(`fx.gapless_ok() AND fx.mirror_ok()`, 'R(n): consistent afterwards')}`,
      expect: 'pass' },
    // #2004: a CASCADE through the fixpoint loop. S1 left the staying half's group after the apply and Z took its place on number 3, so group 4 (S2) is
    // blocked at pass 1 (the stores on 3 are strangers to it); that leaves S2 on number 4, which blocks group 5 (S3) at pass 2 (S2 never belonged to 4).
    { name: 'R(o). CASCADE: one real block (group 4 -> number 3, held by strangers only) forces a second pass that blocks group 5 -> number 4; both are listed group_manual, naming both numbers, and neither group moves',
      check: `${world()}
SELECT public.sa_territory_apply(fx.actor(), fx.pid('P'), false, fx.hash('P'));
SELECT public.sync_detachment_supervisors(${d(8)}, '[{"employee_id":"e4e4e4e4-0000-4000-8000-000000000001","position":"Security Assistant"}]'::jsonb);
UPDATE public.detachments SET store_group = 3 WHERE id = ${d(8)};
SELECT public.sync_detachment_supervisors(${d(1)}, '[{"employee_id":"e4e4e4e4-0000-4000-8000-000000000005","position":"Security Assistant"}]'::jsonb);
UPDATE public.detachments SET store_group = 1 WHERE id = ${d(1)};
CREATE TEMP TABLE rep AS SELECT * FROM fx.restore(fx.pid('P'), NULL, true);
${assert(`fx.sa(2) = '1' AND (SELECT count(*) FROM rep WHERE detachment_id = ${d(2)} AND detail = 'restored') = 1`, 'R(o): the assignment is restored')}
${assert(`(SELECT count(*) FROM rep WHERE kind = 'group' AND detail LIKE 'group_manual: group 4 was not re-merged%number 3%group 3%') = 1`, 'R(o): pass 1 blocks group 4 (number 3 is held by Z, a stranger), naming both numbers')}
${assert(`(SELECT count(*) FROM rep WHERE kind = 'group' AND detail LIKE 'group_manual: group 5 was not re-merged%number 4%group 4%') = 1`, 'R(o): pass 2 blocks group 5 (number 4 is now held by S2, which never belonged to it), naming both numbers')}
${assert(`(SELECT count(*) FROM rep WHERE kind = 'group' AND detail LIKE 'group_manual%') = 2 AND (SELECT count(*) FROM rep WHERE detail LIKE 're-merged%') = 0`, 'R(o): exactly those two groups are listed; nothing re-merged')}
${assert(`fx.grp(1) = 1 AND fx.grp(8) = 3 AND fx.grp(2) = 4 AND fx.grp(3) = 5 AND fx.gname(4) = 'North' AND fx.gname(5) = 'South'`, 'R(o): the groups stay where they are and keep their own names')}
${assert(`fx.gapless_ok() AND fx.mirror_ok()`, 'R(o): consistent afterwards')}`,
      expect: 'pass' },

    // #2042 R1-F1: a staying store counts as belonging to the destination number only if it is recorded on it BOTH before and after the apply. S9 was
    // on number 3 before, but the apply split it OFF (to 4); a hand-move after the apply put it into the stranger group now on 3 (S6, West). Its before-number
    // alone must not lift the block: group 2 (S1, S2) stays group_manual, and West and S6's reliever are left alone.
    { name: 'R(p). PERMUTATION + a store the apply split off number 3 (S9) hand-moved onto number 3 next to a stranger group (S6): the returning group stays group_manual, the stranger keeps its name and reliever',
      check: `${world()}
INSERT INTO public.detachments (id, name, client_id, store_group) VALUES (${d(9)}, 'S9', fx.c(), NULL);
INSERT INTO public.stores (name, detachment_id) VALUES ('S9', ${d(9)});
SELECT public.sync_detachment_supervisors(${d(9)}, '[{"employee_id":"e4e4e4e4-0000-4000-8000-000000000001","position":"Security Assistant"}]'::jsonb);
UPDATE public.detachments SET store_group = 3 WHERE id = ${d(9)};
SELECT fx.prop('PX', '[[5,1],[9,3]]'::jsonb);
SELECT public.sa_territory_apply(fx.actor(), fx.pid('PX'), false, fx.hash('PX'));
${assert(`fx.grp(5) = 1 AND fx.grp(1) = 2 AND fx.grp(2) = 2 AND fx.grp(6) = 3 AND fx.grp(9) = 4 AND fx.grp(3) = 5 AND fx.gapless_ok()`, 'R(p): the apply permutes groups 2 and 3 and splits S9 off to number 4')}
SELECT public.sync_detachment_supervisors(${d(9)}, '[{"employee_id":"e4e4e4e4-0000-4000-8000-000000000006","position":"Security Assistant"}]'::jsonb);
UPDATE public.detachments SET store_group = 3 WHERE id = ${d(9)};
INSERT INTO public.store_group_relievers (client_id, store_group, detachment_id) VALUES (fx.c(), 3, ${d(6)});
${assert(`fx.grp(9) = 3 AND fx.grp(6) = 3 AND fx.gname(3) = 'West' AND fx.gapless_ok()`, 'R(p): S9 sits next to S6 on number 3, which is still named West')}
CREATE TEMP TABLE rep AS SELECT * FROM fx.restore(fx.pid('PX'), NULL, true);
${assert(`(SELECT count(*) FROM rep WHERE kind = 'group' AND detail LIKE 'group_manual: group 2 was not re-merged%number 3%group 3%') = 1 AND (SELECT count(*) FROM rep WHERE detail LIKE 're-merged%') = 0`, 'R(p): group 2 is listed group_manual (S9 never stayed on 3), nothing re-merged')}
${assert(`fx.grp(1) = 2 AND fx.grp(2) = 2 AND fx.grp(6) = 3 AND fx.grp(9) = 3 AND fx.gname(3) = 'West' AND fx.gname(2) = 'North'`, 'R(p): the groups stay where they are; the S6 group keeps its name West')}
${assert(`(SELECT count(*) FROM public.store_group_relievers WHERE client_id = fx.c() AND store_group = 3 AND detachment_id = ${d(6)}) = 1`, 'R(p): the reliever of the S6 group is untouched')}
${assert(`fx.sa(5) = '5' AND fx.gapless_ok() AND fx.mirror_ok()`, 'R(p): the assignment is restored, consistent afterwards')}`,
      expect: 'pass' },

    // ---- restore lock matrix ----
    { name: 'RL1. STATUS writer on a before-employee FIRST (uncommitted): restore queues on the advisory lock, then lists needs_decision; no 40P01',
      check: `${world()}${applied}
${sched({ hold: q(resign(1)), arm: restoreSql, advisory: true })}
${assert(`${out('arm')} = 'ok' AND ${detail('arm')} LIKE '%needs_decision%' AND fx.sa(2) = '3' AND ${noDeadlock('arm')}`, 'RL1: the resigned before-employee must be listed and the store left alone')}`,
      expect: 'pass' },
    { name: 'RL2. restore FIRST (uncommitted), a STATUS writer on the after-employee queues behind the employee share, then completes; no 40P01',
      check: `${world()}${applied}
${sched({ hold: `format('SELECT count(*)::text FROM fx.restore(%L::uuid, NULL, true)', fx.pid('P'))`, holdRecord: true, arm: q(resign(3)) })}
${assert(`${out('arm')} = 'ok' AND ${noDeadlock('arm')} AND fx.estatus(3) = 'resigned' AND fx.sa(2) = '1' AND (SELECT s FROM s0) = fx.snap()`, 'RL2: the restore completes whole, the writer after it')}`,
      expect: 'pass' },
    { name: 'RL3. an ordinary employee UPDATE holds an after-employee row: restore fails busy (55P03) AT ONCE and changes nothing',
      check: `${world()}${applied}
${sched({ hold: q(touch(3)), arm: restoreSql, wait: 'parked_or_done' })}
${assert(`${out('arm')} = '55P03' AND NOT (SELECT b FROM was_busy) AND fx.sa(2) = '3'`, 'RL3: busy, never a wait, nothing changed')}`,
      expect: 'pass' },
    { name: 'RL4. employee_type writer FIRST (uncommitted): restore queues on the advisory lock, then restores',
      check: `${world()}${applied}
${sched({ hold: q(retype(3)), arm: restoreSql, advisory: true })}
${assert(`${out('arm')} = 'ok' AND ${noDeadlock('arm')} AND fx.sa(2) = '1'`, 'RL4: the restore completes after the writer commits')}`,
      expect: 'pass' },
    { name: 'RL5. restore FIRST (uncommitted), an employee_type writer on the before-employee queues on the advisory lock, then completes; no 40P01',
      check: `${world()}${applied}
${sched({ hold: `format('SELECT count(*)::text FROM fx.restore(%L::uuid, NULL, true)', fx.pid('P'))`, holdRecord: true, arm: q(retype(1)), advisory: true })}
${assert(`${out('arm')} = 'ok' AND ${noDeadlock('arm')} AND fx.etype(1) = 'supervisor' AND fx.sa(2) = '1'`, 'RL5: serial, no deadlock')}`,
      expect: 'pass' },
    // R2-F2: store groups OFF (store_groups_lock_first takes nothing): the restore must take sa_territory_write BEFORE its row locks, as Apply does.
    // The barrier parks ONLY the restore session (sta_r), at its first DELETE of an SA row (it fires before the SA-write lock trigger, zz_...);
    // an ordinary writer of the same store then takes sa_territory_write in ITS statement trigger and asks for the row the restore holds.
    { name: 'RL6. store groups OFF: restore parked at its first SA-row DELETE, an ordinary SA-row UPDATE of the same store behind it: no deadlock, the restore completes whole',
      setup: `
UPDATE public.clients SET gapless_store_groups = false;
CREATE FUNCTION public.sta_t_barrier_del() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN
  IF current_setting('application_name') = 'sta_r' THEN PERFORM pg_advisory_xact_lock(${BARRIER_KEY}); END IF; RETURN NULL; END $f$;
CREATE TRIGGER aaa_sta_t_barrier_del BEFORE DELETE ON public.detachment_supervisors FOR EACH STATEMENT EXECUTE FUNCTION public.sta_t_barrier_del();`,
      check: `${world(false)}${applied}
${open('bar', 'r', 'w')}
SELECT fx.exec('bar', 'BEGIN');
SELECT fx.call('bar', 'SELECT pg_advisory_xact_lock(${BARRIER_KEY})::text');
SELECT fx.send('r', 'r', ${restoreSql});
SELECT fx.wait_blocked('r', 'bar');
SELECT fx.send('w', 'w', ${q(`UPDATE public.detachment_supervisors SET shift = \'\'NS\'\' WHERE detachment_id = ${dq(2)} AND position = \'\'Security Assistant\'\'`)});
SELECT fx.wait_blocked('w', 'r');
SELECT fx.exec('bar', 'COMMIT');
SELECT fx.settle('r', 'r', 'w', 'w');
${assert(`${out('r')} = 'ok' AND ${out('w')} = 'ok' AND ${noDeadlock('r', 'w')} AND fx.sa(2) = '1' AND (SELECT s FROM s0) = fx.snap()`, 'RL6: serial (restore, then the writer finds the replaced row gone), never 40P01')}`,
      expect: 'pass' },
  ],
}
