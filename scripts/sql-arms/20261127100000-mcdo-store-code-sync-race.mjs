// scripts/sql-arms/20261127100000-mcdo-store-code-sync-race.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// 20261127100000_mcdo_store_code_sync.sql (#2012 #2045 #2046): the CROSS-SESSION proofs. The functional proof (every trigger case, every status,
// grants, the repair statement) is supabase/tests/mcdo_store_code_sync.test.sql; this spec holds what one session cannot show. It loads the REAL
// new migration, the REAL link migration (20261125100000) and the REAL unlink migration (20261124100000), because the contract between them is
// what is under test. The new migration is loaded AS IT IS, like the CLI replay and apply_migration do: statement by statement (psql autocommit),
// its atomic part being ONE DO block (D17), committed before any arm starts; the replay of the whole schema is the other proof.
//
// HARNESS: the dblink holder / arm pattern of 20261125100000-mcdo-link-race.mjs. Nothing is timed by sleeping except where the arm is ABOUT a
// timeout (7, 7b): every other wait is "until blocked" or "until finished", bounded, and a race that did not happen fails the arm ("race did not
// happen"). World: detachments, mcdo_stores (with its 1:1 partial unique index and the code/name unique index), mcdo_detachment_recon.
// Every arm ends with the INVARIANT (fx.inv()): every linked detachment's copy equals its store's code, and no unlinked fixture detachment holds
// a copy the arm did not seed (fx.stray). World: S1 (C1) linked to D1 (copy C1, Eaglewatch); S2 (C2), S3 (C3), S4 (C4) free; D2, D3 free, no copy.
//
//   1  Stores-save UNLINK (holder, uncommitted) vs Reconcile link of the same pair: the link waits, then ends linked with the copy set.
//      CONTROL: derive trigger dropped, the old three writes (store unlink; link; the late unconditional detachment clear) end linked with a NULL copy.
//   2  Import RECODE (holder: plain UPDATE of the store code, uncommitted) vs mcdo_link_store(D1, S2): D1 ends on S2 with S2's code, even after a
//      late old-style direct detachment write of the recoded code. CONTROL: both sync triggers dropped, the same late write ends with S1's code.
//   3  Undo DELETE of S1 (holder) vs mcdo_link_store(D1, S2): D1 ends linked to S2 with S2's code.
//   4  classify vs link on D2/S2, BOTH orders: linked with NO recon row, or classify answers 'linked'. CONTROL: the old check-then-upsert leaves a
//      recon row on a linked detachment.
//   4b (Fable F1) classify vs mcdo_save_store LINK on a free detachment whose copy already equals the store's code, BOTH orders. CONTROL: the SET
//      branch made conditional (D11) leaves a recon row.
//   5  Stores-save move S1 D1 -> D2 vs mcdo_link_store(D2, S3), BOTH orders. Save first: the link fails with a raw 23505 on the unique index and
//      rolls back whole (spec D13). Link first: the save returns detachment_taken naming S3 and writes nothing.
//      NOTE (#2077): this spec loads the link of 20261125100000, which is what arm 5 describes. Migration 20261129100000 gives mcdo_link_store the
//      same unique_violation catch as the save (the raw 23505 becomes a detachment_taken refusal): its arms, the controls included, are in
//      20261129100000-mcdo-link-refusal-race.mjs, which reuses this spec's world and loads that migration after this one.
//   6  Territory apply vs a REAL move (Stores-save S1 D1 -> D2). The stand-in models the order of sa_territory_apply as of 20261121110000
//      (detachments, THEN mcdo_stores; the D1 exposure of this migration), kept on purpose as the old-order model; migration 20261129100000
//      (#2078) reversed it, and the REAL function's new order is proved against the real fixture in 20261121110000-sa-territory-apply-races.mjs
//      (arms g0-g3, with the old order as the control). STAND-IN: the real sa_territory_apply needs the whole store-group fixture
//      (scripts/lib/store-groups-sql-fixture.mjs plus Map A / Map B) and cannot load on this minimal world, so fx.territory_standin takes the SAME
//      two locks in the SAME order (detachments FOR NO KEY UPDATE, then the linked mcdo_stores FOR SHARE, lock_timeout 5 s, 55P03 / 40P01 caught as
//      'busy'), paused between them by an advisory barrier. One side commits whole, the other rolls back whole (apply 'busy' or the save fails
//      40P01 / 55P03), invariant holds.
//   7  TRIGGER lock_timeout. holder: a row lock on D1; arm: a plain recode of S1: fails after ~5 s with 55P03 and S1 keeps its code (the recode rolled
//      back with the trigger). 7b store-row contention: holder: a row lock on S1; arm: a plain recode WAITS past 5 s (spec D9: the trigger's
//      lock_timeout does not bound the store row wait) and then moves the copy.
//      service_role statement_timeout: the pipeline stack's service_role has no role-level setting (rolconfig NULL, read 2026-11-14), so the store
//      row wait of 7b is bounded only by the connection's own statement_timeout, as for every other plain write today. Prod value: record at rollout.
//   8  Two Stores saves linking DIFFERENT stores to the same FREE detachment (spec D8): the second waits on the unique index and returns
//      detachment_taken naming the first (not an error); its store is untouched.
//   9  Multi-row Undo DELETE of three inserted linked stores vs mcdo_link_store on one of their detachments, both orders: the invariant holds; a
//      40P01 on either side rolls back whole.
//   10 LEGACY late write (spec D10): the old Stores unlink's final direct UPDATE detachments SET store_code = NULL after a committed link, and
//      blocked behind an uncommitted link: both end with the store's code. CONTROL: derive trigger dropped, ends NULL on a linked detachment.
//   11 REPAIR vs UNLINK: the migration (its LOCK TABLE) runs while mcdo_unlink_store is mid-transaction (store unlinked, detachment not yet
//      written, held by a row lock on D1 taken by a third session). The migration waits and repairs the FINAL state: D1's copy ends NULL.
//      CONTROL: without either LOCK TABLE (stores, detachments) the repair works from the pre-unlink snapshot and strands S1's code on the
//      unlinked D1.
//   12 REPAIR vs a DIRECT detachment write (PR #2074 round 1, R1-B1): an old-code `UPDATE detachments SET store_code = NULL` on the linked D1
//      (copy matches, uncommitted) is in flight when the migration runs. The migration waits on its LOCK TABLE public.detachments, the write commits,
//      the repair then sees it and restores C1. CONTROL: without that lock the repair skips D1 (its committed copy still matches), CREATE TRIGGER
//      waits for the write, and the migration ends with a linked D1 whose copy is NULL.
//   13 REPAIR vs an old-code STORE-ONLY write (PR #2074 round 2, R2-F1): the old Stores-page link `UPDATE mcdo_stores SET detachment_id = D2 WHERE
//      id = S2` (never wrote the copy; holds only ROW SHARE on detachments through the FK check, so it does not conflict with the detachments lock)
//      is uncommitted when the migration runs. The migration waits on its LOCK TABLE public.mcdo_stores, the write commits, the repair sees the link
//      and sets D2's copy to C2. CONTROL: without that lock (detachments lock kept) the repair snapshot misses the link, CREATE TRIGGER on
//      mcdo_stores waits for the write, and the migration ends with S2 linked to D2 and a NULL copy.
import fs from 'node:fs'

const MIG = fs.readFileSync('supabase/migrations/20261127100000_mcdo_store_code_sync.sql', 'utf8')
const LINK_MIG = fs.readFileSync('supabase/migrations/20261125100000_mcdo_link_atomic.sql', 'utf8')
const UNLINK_MIG = fs.readFileSync('supabase/migrations/20261124100000_mcdo_unlink_atomic.sql', 'utf8')

// Each mutation must hit exactly once, or a control could silently become the real migration (a vacuous control).
function mutate(sql, re, to, what) {
  const hits = sql.match(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))
  if (!hits || hits.length !== 1) throw new Error(`control "${what}": expected exactly one match for ${re}, got ${hits ? hits.length : 0}`)
  return sql.replace(re, () => to)
}
const DROP_DERIVE = /CREATE TRIGGER detachments_derive_store_code_upd[\s\S]*?;\n/
const DROP_STORE_UPD = /CREATE TRIGGER mcdo_stores_sync_code_upd[\s\S]*?;\n/
const MIG_NO_DERIVE = mutate(MIG, DROP_DERIVE, '', 'the derive trigger')
const MIG_NO_DERIVE_NO_UPD = mutate(MIG_NO_DERIVE, DROP_STORE_UPD, '', 'the store-side UPDATE trigger')
// control 4b: the unconditional SET branch (D11) made conditional
const MIG_CONDITIONAL_SET = mutate(MIG,
  /IF v_set THEN\n    -- UNCONDITIONAL on purpose \(D11\)[^\n]*\n    UPDATE public\.detachments SET store_code = NEW\.store_code WHERE id = NEW\.detachment_id;/,
  'IF v_set THEN\n    UPDATE public.detachments SET store_code = NEW.store_code WHERE id = NEW.detachment_id AND store_code IS DISTINCT FROM NEW.store_code;',
  'the unconditional SET branch')
// control 12: no detachments LOCK TABLE (the stores lock stays)
const MIG_NO_DET_LOCK = mutate(MIG, /LOCK TABLE public\.detachments IN SHARE ROW EXCLUSIVE MODE;\n/, '', 'the detachments LOCK TABLE')
// control 13: no mcdo_stores LOCK TABLE (the detachments lock stays): the stores lock proven on its own (PR #2074 round 2, R2-F1)
const DROP_STORES_LOCK = /LOCK TABLE public\.mcdo_stores IN SHARE ROW EXCLUSIVE MODE;\n/
const MIG_NO_STORES_LOCK = mutate(MIG, DROP_STORES_LOCK, '', 'the mcdo_stores LOCK TABLE')
// control 11: no LOCK TABLE at all. BOTH locks go: the unlink in arm 11 is parked in zz_pause holding only ACCESS SHARE on detachments (its
// detachments read, unlink migration :46, is a plain read; its detachments UPDATE, :70, comes after the store write), so with the detachments
// lock alone the migration would get that lock at once and the unlink's later UPDATE would queue behind it, hit its lock_timeout (5 s, :38)
// and roll back: the control would not bite, whatever the stores lock does (PR #2074 round 1). The stores lock alone is proven by arm 13.
const MIG_NO_LOCK = mutate(MIG_NO_DET_LOCK, DROP_STORES_LOCK, '', 'the LOCK TABLE')

const wrap = (sql) => sql   // no explicit transaction: the file's own DO block carries the atomicity

const CLIENT = 'c9c9c9c9-0000-4000-8000-000000000001'
const D1 = 'd9d9d9d9-0000-4000-8000-000000000001'
const D2 = 'd9d9d9d9-0000-4000-8000-000000000002'
const D3 = 'd9d9d9d9-0000-4000-8000-000000000003'
// S1 < S2 < S3 < S4 in uuid order
const S1 = '59595959-0000-4000-8000-000000000001'
const S2 = '59595959-0000-4000-8000-000000000002'
const S3 = '59595959-0000-4000-8000-000000000003'
const S4 = '59595959-0000-4000-8000-000000000004'
const BARRIER_KEY = 7112600001
const CONN = (label) => `dbname=arm user=postgres password=throwaway application_name=ml_${label} options=-cstatement_timeout=40000`

const fixture = `
CREATE EXTENSION dblink;
CREATE TABLE public.detachments (id uuid PRIMARY KEY, name text NOT NULL, client_id uuid, store_code text);
CREATE TABLE public.mcdo_stores (id uuid PRIMARY KEY, store_code text NOT NULL, store_name text NOT NULL,
  region text, pc text, om_name text, om_phone text, om_email text, oc_name text, oc_phone text, oc_email text, rgm_name text, rgm_contact text, rgm_email text,
  manually_edited boolean NOT NULL DEFAULT false, edited_by uuid, edited_at timestamptz,
  detachment_id uuid REFERENCES public.detachments(id), agency text, updated_at timestamptz NOT NULL DEFAULT now());
CREATE UNIQUE INDEX mcdo_stores_detachment_id_uq ON public.mcdo_stores (detachment_id) WHERE detachment_id IS NOT NULL;
CREATE UNIQUE INDEX mcdo_stores_code_name_uq ON public.mcdo_stores (store_code, lower(store_name));
CREATE TABLE public.mcdo_detachment_recon (detachment_id uuid PRIMARY KEY REFERENCES public.detachments(id) ON DELETE CASCADE, classification text NOT NULL,
  note text, reviewed_by uuid, reviewed_at timestamptz NOT NULL DEFAULT now(), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());

${UNLINK_MIG}
${LINK_MIG}

CREATE SCHEMA fx;
CREATE TABLE fx.sent (step text PRIMARY KEY, t0 timestamptz NOT NULL);
CREATE TABLE fx.out (step text PRIMARY KEY, outcome text NOT NULL, detail text, ms numeric);
CREATE TABLE fx.stray (det uuid PRIMARY KEY);
CREATE TABLE fx.apply_marks (det uuid NOT NULL);
-- the migration texts the arms run INSIDE a session (arms 11, 12, 13); the dollar tag cannot occur in them
CREATE TABLE fx.src (name text PRIMARY KEY, sql text NOT NULL);
INSERT INTO fx.src VALUES ('mig', $msrc$${MIG}$msrc$), ('mig_nolock', $msrc$${MIG_NO_LOCK}$msrc$), ('mig_nodetlock', $msrc$${MIG_NO_DET_LOCK}$msrc$), ('mig_nostoreslock', $msrc$${MIG_NO_STORES_LOCK}$msrc$);
-- a function, so one dblink call runs a whole migration file in one transaction (a multi-statement string would return many results)
CREATE FUNCTION fx.run_mig(p_name text) RETURNS text LANGUAGE plpgsql AS $f$
BEGIN EXECUTE (SELECT sql FROM fx.src WHERE name = p_name); RETURN 'done'; END $f$;

CREATE FUNCTION fx.conn(p_label text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN PERFORM dblink_connect(p_label, format('${CONN('%s')}', p_label)); END $f$;
CREATE FUNCTION fx.exec(p_label text, p_sql text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN PERFORM dblink_exec(p_label, p_sql); END $f$;
CREATE FUNCTION fx.call(p_label text, p_sql text) RETURNS text LANGUAGE sql AS $f$ SELECT r FROM dblink(p_label, p_sql) AS t(r text) $f$;
CREATE FUNCTION fx.send(p_label text, p_step text, p_sql text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  IF dblink_send_query(p_label, p_sql) <> 1 THEN RAISE EXCEPTION 'race setup: could not send %', p_step; END IF;
  INSERT INTO fx.sent VALUES (p_step, clock_timestamp());
END $f$;
-- Wait until p_waiter's backend is blocked behind p_holder's (bounded).
CREATE FUNCTION fx.wait_blocked(p_waiter text, p_holder text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int;
BEGIN
  FOR i IN 1..300 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity w JOIN pg_stat_activity h ON h.pid = ANY (pg_blocking_pids(w.pid))
                WHERE w.application_name = 'ml_' || p_waiter AND h.application_name = 'ml_' || p_holder) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: % never blocked on %', p_waiter, p_holder;
END $f$;
-- Wait until p_waiter is blocked behind ANYONE (a second waiter queues on the first waiter's tuple lock, not on the holder).
CREATE FUNCTION fx.wait_blocked_any(p_waiter text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int;
BEGIN
  FOR i IN 1..300 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity w WHERE w.application_name = 'ml_' || p_waiter AND cardinality(pg_blocking_pids(w.pid)) > 0) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: % never blocked', p_waiter;
END $f$;
-- Wait for p_label's statement to finish (bounded) and record its outcome: 'ok' + the result text, or the SQLSTATE + message.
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
  BEGIN PERFORM * FROM dblink_get_result(p_label) AS t(r text); EXCEPTION WHEN OTHERS THEN NULL; END;   -- drain
  INSERT INTO fx.out VALUES (p_step, o, d, round(extract(epoch FROM clock_timestamp() - t0) * 1000));
END $f$;

-- the statements the sessions send
CREATE FUNCTION fx.link_sql(p_det uuid, p_store uuid) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT public.mcdo_link_store(%L, %L, %L)::text', p_det, '${CLIENT}', p_store) $f$;
CREATE FUNCTION fx.unlink_sql(p_det uuid, p_store uuid) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT public.mcdo_unlink_store(%L, %L, %L)::text', p_det, '${CLIENT}', p_store) $f$;
CREATE FUNCTION fx.save_sql(p_store uuid, p_link text, p_det uuid) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT public.mcdo_save_store(%L, %L, ''{}''::jsonb, %L, %L, NULL)::text', p_store, '${CLIENT}', p_link, p_det) $f$;
CREATE FUNCTION fx.classify_sql(p_det uuid) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT public.mcdo_classify_detachment(%L, %L, ''non_store'', NULL, NULL)::text', p_det, '${CLIENT}') $f$;
CREATE FUNCTION fx.recode_sql(p_store uuid, p_code text) RETURNS text LANGUAGE sql AS $f$
  SELECT format('UPDATE public.mcdo_stores SET store_code = %L WHERE id = %L RETURNING id::text', p_code, p_store) $f$;

-- readers (the committed state)
CREATE FUNCTION fx.s_det(p_store uuid) RETURNS uuid LANGUAGE sql AS $f$ SELECT detachment_id FROM public.mcdo_stores WHERE id = p_store $f$;
CREATE FUNCTION fx.s_code(p_store uuid) RETURNS text LANGUAGE sql AS $f$ SELECT store_code FROM public.mcdo_stores WHERE id = p_store $f$;
CREATE FUNCTION fx.d_code(p_det uuid) RETURNS text LANGUAGE sql AS $f$ SELECT store_code FROM public.detachments WHERE id = p_det $f$;
CREATE FUNCTION fx.recon_n(p_det uuid) RETURNS int LANGUAGE sql AS $f$ SELECT count(*)::int FROM public.mcdo_detachment_recon WHERE detachment_id = p_det $f$;
-- the invariant: every linked detachment's copy = its store's code; no unlinked detachment holds a copy the arm did not seed
CREATE FUNCTION fx.inv() RETURNS text LANGUAGE sql AS $f$
  SELECT coalesce(string_agg(format('%s: copy %s store %s', d.name, coalesce(d.store_code, 'null'), coalesce(s.store_code, 'unlinked')), '; '), '')
    FROM public.detachments d LEFT JOIN public.mcdo_stores s ON s.detachment_id = d.id
   WHERE (s.id IS NOT NULL AND d.store_code IS DISTINCT FROM s.store_code)
      OR (s.id IS NULL AND d.store_code IS NOT NULL AND d.id NOT IN (SELECT det FROM fx.stray)) $f$;

-- arm 6 STAND-IN for sa_territory_apply's lock phase (see the header): the same two locks in the same order, busy on 55P03 / 40P01
CREATE FUNCTION fx.territory_standin(p_det uuid) RETURNS text LANGUAGE plpgsql AS $f$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  PERFORM d.id FROM public.detachments d WHERE d.id = p_det ORDER BY d.id FOR NO KEY UPDATE;
  PERFORM pg_advisory_xact_lock(${BARRIER_KEY});   -- the pause between the two lock steps (released by the check session)
  PERFORM m.id FROM public.mcdo_stores m WHERE m.detachment_id = p_det ORDER BY m.id FOR SHARE;
  INSERT INTO fx.apply_marks VALUES (p_det);
  RETURN 'applied';
EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
  RETURN 'busy';
END $f$;
`

// the world every arm starts from (BEFORE the migration loads, so the repair statement meets it and no trigger has fired)
const world = `
INSERT INTO public.detachments (id, name, client_id, store_code) VALUES ('${D1}', 'cs det 1', '${CLIENT}', 'C1'), ('${D2}', 'cs det 2', '${CLIENT}', NULL), ('${D3}', 'cs det 3', '${CLIENT}', NULL);
INSERT INTO public.mcdo_stores (id, store_code, store_name, detachment_id, agency, updated_at) VALUES
  ('${S1}', 'C1', 'cs store 1', '${D1}', 'Eaglewatch', '2020-01-01'),
  ('${S2}', 'C2', 'cs store 2', NULL, NULL, '2020-01-01'),
  ('${S3}', 'C3', 'cs store 3', NULL, NULL, '2020-01-01'),
  ('${S4}', 'C4', 'cs store 4', NULL, NULL, '2020-01-01');`
// 4b: D3 is a free McDo detachment whose copy already equals S3's code (a legal D4 state); D3 may end linked
const world4b = `${world}
UPDATE public.detachments SET store_code = 'C3' WHERE id = '${D3}';
INSERT INTO fx.stray VALUES ('${D3}');`
// 9: S1..S3 linked to D1..D3 with consistent copies
const world9 = `${world}
UPDATE public.mcdo_stores SET detachment_id = '${D2}', agency = 'Eaglewatch' WHERE id = '${S2}';
UPDATE public.mcdo_stores SET detachment_id = '${D3}', agency = 'Eaglewatch' WHERE id = '${S3}';
UPDATE public.detachments SET store_code = 'C2' WHERE id = '${D2}';
UPDATE public.detachments SET store_code = 'C3' WHERE id = '${D3}';`
// 11: S1 linked to D1 but D1's copy is missing (the drift the repair fixes)
// (the unlink's own detachment UPDATE filters on the copy, so with a NULL copy it would never wait: a test-only trigger parks the unlink after its store write)
const PAUSE_KEY = 7112600002
const world11 = `${world}
UPDATE public.detachments SET store_code = NULL WHERE id = '${D1}';
CREATE FUNCTION fx.pause_after_store_write() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN PERFORM pg_advisory_xact_lock(${PAUSE_KEY}); RETURN NULL; END $f$;
CREATE TRIGGER zz_pause AFTER UPDATE ON public.mcdo_stores FOR EACH ROW EXECUTE FUNCTION fx.pause_after_store_write();`

const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
const out = (step) => `(SELECT outcome FROM fx.out WHERE step = '${step}')`
const detail = (step) => `(SELECT detail FROM fx.out WHERE step = '${step}')`
const status = (step) => `(${detail(step)}::jsonb ->> 'status')`
const open = (...labels) => labels.map((l) => `SELECT fx.conn('${l}');`).join('\n')
const verdict = (defectCond, bit, got) => `
DO $t$ BEGIN
  IF (${defectCond}) IS TRUE THEN RAISE EXCEPTION '${bit}';
  ELSE RAISE EXCEPTION 'control did not bite: %', ${got}; END IF;
END $t$;`
const invOk = (what) => assert(`fx.inv() = ''`, `${what}: the invariant must hold (every linked copy = its store code, no stray copy)`)

// -- schedules: a holder (uncommitted) and an arm that queues behind it -------------------------------------------------------------------
const hold = (holderSql, armStep, armSql, finishStep = armStep) => `
${open('holder', 'arm')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.call('holder', ${holderSql});
SELECT fx.send('arm', '${armStep}', ${armSql});
SELECT fx.wait_blocked('arm', 'holder');
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', '${finishStep}');`

export default {
  fixture,
  payload: wrap(MIG),
  arms: [
    { name: 'SMOKE: the payload loads; functions, triggers and grants exist',
      setup: world,
      check: `
${assert(`to_regprocedure('public.mcdo_save_store(uuid,uuid,jsonb,text,uuid,uuid)') IS NOT NULL AND to_regprocedure('public.mcdo_classify_detachment(uuid,uuid,text,text,uuid)') IS NOT NULL`, 'smoke: the callable functions must exist')}
${assert(`(SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgenabled = 'O' AND tgname IN ('mcdo_stores_sync_code_upd', 'mcdo_stores_sync_code_ins', 'mcdo_stores_sync_code_del', 'detachments_derive_store_code_upd')) = 4`, 'smoke: the four triggers must be enabled')}
${assert(`NOT has_function_privilege('anon', 'public.mcdo_save_store(uuid,uuid,jsonb,text,uuid,uuid)', 'EXECUTE') AND has_function_privilege('service_role', 'public.mcdo_save_store(uuid,uuid,jsonb,text,uuid,uuid)', 'EXECUTE')`, 'smoke: EXECUTE must be service_role only')}
${invOk('smoke')}`,
      expect: 'pass' },

    // ---- 1 -------------------------------------------------------------------------------------------------------------------------
    { name: '1. STORES-SAVE UNLINK vs RECONCILE LINK of the same pair: the link waits, ends linked WITH the copy set',
      setup: world,
      check: `
${hold(`fx.save_sql('${S1}', 'unlink', NULL)`, 'l1', `fx.link_sql('${D1}', '${S1}')`)}
${assert(`${out('l1')} = 'ok' AND ${status('l1')} = 'ok'`, 'unlink vs link: the link must succeed after the unlink')}
${assert(`fx.s_det('${S1}') = '${D1}' AND fx.d_code('${D1}') = 'C1'`, 'unlink vs link: ends linked with the copy set')}
${invOk('unlink vs link')}`,
      expect: 'pass' },
    { name: '1. CONTROL: derive trigger dropped + the old three writes (unlink; link; the late unconditional clear) end linked with a NULL copy',
      payload: wrap(MIG_NO_DERIVE),
      setup: world,
      check: `
${open('a', 'b')}
SELECT fx.exec('a', format('UPDATE public.mcdo_stores SET detachment_id = NULL, agency = NULL, updated_at = now() WHERE id = %L', '${S1}'));
SELECT fx.call('b', fx.link_sql('${D1}', '${S1}'));
SELECT fx.exec('a', format('UPDATE public.detachments SET store_code = NULL WHERE id = %L', '${D1}'));
${verdict(`fx.s_det('${S1}') = '${D1}' AND fx.d_code('${D1}') IS NULL`, 'unlink vs link: the store is linked but the copy is NULL', `coalesce(fx.s_det('${S1}')::text, 'null') || ' ' || coalesce(fx.d_code('${D1}'), 'null')`)}`,
      expectError: 'unlink vs link: the store is linked but the copy is NULL' },

    // ---- 2 -------------------------------------------------------------------------------------------------------------------------
    { name: '2. IMPORT RECODE (holder) vs mcdo_link_store(D1, S2): D1 ends on S2 with S2\'s code, also after a late old-style direct write',
      setup: world,
      check: `
${hold(`fx.recode_sql('${S1}', 'C1X')`, 'l2', `fx.link_sql('${D1}', '${S2}')`)}
SELECT fx.exec('holder', format('UPDATE public.detachments SET store_code = %L WHERE id = %L', 'C1X', '${D1}'));
${assert(`${out('l2')} = 'ok' AND ${status('l2')} = 'ok'`, 'recode vs link: the link must succeed after the recode')}
${assert(`fx.s_det('${S2}') = '${D1}' AND fx.d_code('${D1}') = 'C2' AND fx.s_det('${S1}') IS NULL AND fx.s_code('${S1}') = 'C1X'`, 'recode vs link: D1 ends on S2 with S2s code (S1 recoded and unlinked)')}
${invOk('recode vs link')}`,
      expect: 'pass' },
    { name: '2. CONTROL: both sync triggers dropped, the old separate detachment write lands after: S1\'s code on the detachment of S2',
      payload: wrap(MIG_NO_DERIVE_NO_UPD),
      setup: world,
      check: `
${hold(`fx.recode_sql('${S1}', 'C1X')`, 'l2', `fx.link_sql('${D1}', '${S2}')`)}
SELECT fx.exec('holder', format('UPDATE public.detachments SET store_code = %L WHERE id = %L', 'C1X', '${D1}'));
${verdict(`fx.s_det('${S2}') = '${D1}' AND fx.d_code('${D1}') = 'C1X'`, 'recode vs link: D1 is linked to S2 but carries S1s code', `coalesce(fx.s_det('${S2}')::text, 'null') || ' ' || coalesce(fx.d_code('${D1}'), 'null')`)}`,
      expectError: 'recode vs link: D1 is linked to S2 but carries S1' },

    // ---- 3 -------------------------------------------------------------------------------------------------------------------------
    { name: '3. UNDO DELETE of S1 (holder) vs mcdo_link_store(D1, S2): D1 ends linked to S2 with S2\'s code',
      setup: world,
      check: `
${hold(`format('DELETE FROM public.mcdo_stores WHERE id = %L RETURNING id::text', '${S1}')`, 'l3', `fx.link_sql('${D1}', '${S2}')`)}
${assert(`${out('l3')} = 'ok' AND ${status('l3')} = 'ok'`, 'delete vs link: the link must succeed after the delete')}
${assert(`fx.s_det('${S2}') = '${D1}' AND fx.d_code('${D1}') = 'C2' AND NOT EXISTS (SELECT 1 FROM public.mcdo_stores WHERE id = '${S1}')`, 'delete vs link: D1 is linked to S2 with S2s code, S1 is gone')}
${invOk('delete vs link')}`,
      expect: 'pass' },

    // ---- 4 -------------------------------------------------------------------------------------------------------------------------
    { name: '4. CLASSIFY vs LINK, link first: classify waits on the detachment row and answers linked; no recon row',
      setup: world,
      check: `
${hold(`fx.link_sql('${D2}', '${S2}')`, 'c4', `fx.classify_sql('${D2}')`)}
${assert(`${out('c4')} = 'ok' AND ${status('c4')} = 'linked'`, 'link first: classify must answer linked')}
${assert(`fx.s_det('${S2}') = '${D2}' AND fx.recon_n('${D2}') = 0`, 'link first: linked with NO recon row')}
${invOk('link first')}`,
      expect: 'pass' },
    { name: '4. CLASSIFY vs LINK, classify first: the link waits behind classify, then removes the recon row: linked, no recon row',
      setup: world,
      check: `
${hold(`fx.classify_sql('${D2}')`, 'l4', `fx.link_sql('${D2}', '${S2}')`)}
${assert(`${out('l4')} = 'ok' AND ${status('l4')} = 'ok'`, 'classify first: the link must succeed')}
${assert(`fx.s_det('${S2}') = '${D2}' AND fx.recon_n('${D2}') = 0 AND fx.d_code('${D2}') = 'C2'`, 'classify first: linked, copy set, NO recon row')}
${invOk('classify first')}`,
      expect: 'pass' },
    { name: '4. CONTROL: the old check-then-upsert classify leaves a recon row on a linked detachment',
      setup: world,
      check: `
${open('a', 'b')}
SELECT fx.call('a', format('SELECT count(*)::text FROM public.mcdo_stores WHERE detachment_id = %L', '${D2}'));
SELECT fx.call('b', fx.link_sql('${D2}', '${S2}'));
SELECT fx.exec('a', format('INSERT INTO public.mcdo_detachment_recon (detachment_id, classification) VALUES (%L, ''non_store'') ON CONFLICT (detachment_id) DO NOTHING', '${D2}'));
${verdict(`fx.s_det('${S2}') = '${D2}' AND fx.recon_n('${D2}') = 1`, 'classify vs link: linked AND a recon row', `coalesce(fx.s_det('${S2}')::text, 'null') || ' ' || fx.recon_n('${D2}')`)}`,
      expectError: 'classify vs link: linked AND a recon row' },

    { name: '4b. CLASSIFY vs SAVE-LINK on a free detachment whose copy already equals the store code, save first: classify answers linked',
      setup: world4b,
      check: `
${hold(`fx.save_sql('${S3}', 'link', '${D3}')`, 'c4b', `fx.classify_sql('${D3}')`)}
${assert(`${out('c4b')} = 'ok' AND ${status('c4b')} = 'linked'`, '4b save first: classify must answer linked (the unconditional SET locked the detachment)')}
${assert(`fx.s_det('${S3}') = '${D3}' AND fx.recon_n('${D3}') = 0`, '4b save first: linked with NO recon row')}
${invOk('4b save first')}`,
      expect: 'pass' },
    { name: '4b. CLASSIFY vs SAVE-LINK (same state), classify first: the save waits, then removes the recon row',
      setup: world4b,
      check: `
${hold(`fx.classify_sql('${D3}')`, 's4b', `fx.save_sql('${S3}', 'link', '${D3}')`)}
${assert(`${out('s4b')} = 'ok' AND ${status('s4b')} = 'ok'`, '4b classify first: the save must succeed')}
${assert(`fx.s_det('${S3}') = '${D3}' AND fx.recon_n('${D3}') = 0`, '4b classify first: linked with NO recon row')}
${invOk('4b classify first')}`,
      expect: 'pass' },
    { name: '4b. CONTROL: the SET branch made conditional (D11): classify does not wait and leaves a recon row on the linked detachment',
      payload: wrap(MIG_CONDITIONAL_SET),
      setup: world4b,
      check: `
${open('holder', 'arm')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.call('holder', fx.save_sql('${S3}', 'link', '${D3}'));
SELECT fx.send('arm', 'c4b', fx.classify_sql('${D3}'));
SELECT fx.finish('arm', 'c4b');
SELECT fx.exec('holder', 'COMMIT');
${verdict(`${out('c4b')} = 'ok' AND ${status('c4b')} = 'ok' AND fx.s_det('${S3}') = '${D3}' AND fx.recon_n('${D3}') = 1`, '4b: linked AND a recon row', `${out('c4b')} || ' ' || coalesce(${status('c4b')}, 'null') || ' ' || fx.recon_n('${D3}')`)}`,
      expectError: '4b: linked AND a recon row' },

    // ---- 5 -------------------------------------------------------------------------------------------------------------------------
    { name: '5. MOVE vs LINK, save first: the link fails with a raw 23505 on the unique index and rolls back whole (D13)',
      setup: world,
      check: `
${hold(`fx.save_sql('${S1}', 'link', '${D2}')`, 'l5a', `fx.link_sql('${D2}', '${S3}')`)}
${assert(`${out('l5a')} = '23505' AND ${detail('l5a')} LIKE '%mcdo_stores_detachment_id_uq%'`, 'save first: the link must fail 23505 on mcdo_stores_detachment_id_uq')}
${assert(`fx.s_det('${S1}') = '${D2}' AND fx.d_code('${D2}') = 'C1' AND fx.d_code('${D1}') IS NULL AND fx.s_det('${S3}') IS NULL`, 'save first: S1 on D2 with S1s code, D1s copy cleared, S3 untouched')}
${invOk('save first')}`,
      expect: 'pass' },
    { name: '5. MOVE vs LINK, link first: the save returns detachment_taken naming S3 and writes nothing',
      setup: world,
      check: `
${hold(`fx.link_sql('${D2}', '${S3}')`, 's5b', `fx.save_sql('${S1}', 'link', '${D2}')`)}
${assert(`${out('s5b')} = 'ok' AND ${status('s5b')} = 'detachment_taken' AND ${detail('s5b')}::jsonb ->> 'taken_by_code' = 'C3'`, 'link first: the save must answer detachment_taken naming S3')}
${assert(`fx.s_det('${S1}') = '${D1}' AND fx.d_code('${D1}') = 'C1' AND fx.s_det('${S3}') = '${D2}' AND fx.d_code('${D2}') = 'C3'`, 'link first: S1 stays on D1, S3 holds D2, nothing else written')}
${invOk('link first')}`,
      expect: 'pass' },

    // ---- 6 -------------------------------------------------------------------------------------------------------------------------
    { name: '6. TERRITORY APPLY (stand-in, same locks, same order) vs a REAL move: one side commits whole, the other rolls back whole',
      setup: world,
      check: `
${open('bar', 'ap', 'sv')}
SELECT fx.call('bar', 'SELECT pg_advisory_lock(${BARRIER_KEY})::text');
SELECT fx.send('ap', 'ap6', format('SELECT fx.territory_standin(%L)', '${D1}'));
SELECT fx.wait_blocked('ap', 'bar');
SELECT fx.send('sv', 'sv6', fx.save_sql('${S1}', 'link', '${D2}'));
SELECT fx.wait_blocked('sv', 'ap');
SELECT fx.call('bar', 'SELECT pg_advisory_unlock(${BARRIER_KEY})::text');
SELECT fx.finish('ap', 'ap6');
SELECT fx.finish('sv', 'sv6');
${assert(`(${detail('ap6')} = 'busy' AND ${out('sv6')} = 'ok' AND ${status('sv6')} = 'ok' AND fx.s_det('${S1}') = '${D2}' AND fx.d_code('${D2}') = 'C1' AND fx.d_code('${D1}') IS NULL
          AND NOT EXISTS (SELECT 1 FROM fx.apply_marks))
       OR (${detail('ap6')} = 'applied' AND ${out('sv6')} IN ('40P01', '55P03') AND fx.s_det('${S1}') = '${D1}' AND fx.d_code('${D1}') = 'C1' AND fx.d_code('${D2}') IS NULL
          AND EXISTS (SELECT 1 FROM fx.apply_marks WHERE det = '${D1}'))`, 'territory apply vs move: exactly one side must have committed whole and the other rolled back whole')}
${invOk('territory apply vs move')}`,
      expect: 'pass' },

    // ---- 7 -------------------------------------------------------------------------------------------------------------------------
    { name: '7. TRIGGER lock_timeout: a recode that must wait for the detachment row fails whole (55P03) after ~5 s',
      setup: world,
      check: `
${open('holder', 'arm')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.call('holder', format('SELECT id::text FROM public.detachments WHERE id = %L FOR UPDATE', '${D1}'));
SELECT fx.send('arm', 'u7', fx.recode_sql('${S1}', 'C1Z'));
SELECT fx.wait_blocked('arm', 'holder');
SELECT fx.finish('arm', 'u7');
SELECT fx.exec('holder', 'COMMIT');
${assert(`${out('u7')} = '55P03'`, 'trigger timeout: the recode must fail with lock_not_available')}
${assert(`(SELECT ms FROM fx.out WHERE step = 'u7') >= 4500`, 'trigger timeout: it must have waited for lock_timeout, not failed early')}
${assert(`fx.s_code('${S1}') = 'C1' AND fx.d_code('${D1}') = 'C1' AND fx.s_det('${S1}') = '${D1}'`, 'trigger timeout: the store keeps its old code (the recode rolled back with the trigger)')}
${invOk('trigger timeout')}`,
      expect: 'pass' },
    { name: '7b. STORE-ROW CONTENTION (D9): a recode waits on a locked STORE row without the 5 s bound, then moves the copy',
      setup: world,
      check: `
${open('holder', 'arm')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.call('holder', format('SELECT id::text FROM public.mcdo_stores WHERE id = %L FOR UPDATE', '${S1}'));
SELECT fx.send('arm', 'u7b', fx.recode_sql('${S1}', 'C1Z'));
SELECT fx.wait_blocked('arm', 'holder');
SELECT pg_sleep(6);
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', 'u7b');
${assert(`${out('u7b')} = 'ok'`, 'store-row wait: the recode must succeed once the holder commits (no 5 s bound)')}
${assert(`(SELECT ms FROM fx.out WHERE step = 'u7b') >= 6000`, 'store-row wait: it must have waited past 5 s')}
${assert(`fx.s_code('${S1}') = 'C1Z' AND fx.d_code('${D1}') = 'C1Z'`, 'store-row wait: the code and the copy moved together')}
${invOk('store-row wait')}`,
      expect: 'pass' },

    // ---- 8 -------------------------------------------------------------------------------------------------------------------------
    { name: '8. TWO SAVES to the same FREE detachment: the second waits on the unique index and returns detachment_taken (not an error)',
      setup: world,
      check: `
${hold(`fx.save_sql('${S2}', 'link', '${D3}')`, 's8', `fx.save_sql('${S3}', 'link', '${D3}')`)}
${assert(`${out('s8')} = 'ok' AND ${status('s8')} = 'detachment_taken' AND ${detail('s8')}::jsonb ->> 'taken_by_code' = 'C2'`, 'two saves: the second must answer detachment_taken naming S2')}
${assert(`fx.s_det('${S2}') = '${D3}' AND fx.d_code('${D3}') = 'C2' AND fx.s_det('${S3}') IS NULL AND (SELECT updated_at = '2020-01-01' FROM public.mcdo_stores WHERE id = '${S3}')`, 'two saves: S2 holds D3, S3 is untouched')}
${invOk('two saves')}`,
      expect: 'pass' },

    // ---- 9 -------------------------------------------------------------------------------------------------------------------------
    { name: '9. MULTI-ROW UNDO DELETE (holder) vs mcdo_link_store on one of the detachments: the invariant holds',
      setup: world9,
      check: `
${hold(`format('DELETE FROM public.mcdo_stores WHERE id = ANY (%L::uuid[]) RETURNING id::text', '{${S1},${S2},${S3}}')`, 'l9', `fx.link_sql('${D2}', '${S4}')`)}
${assert(`(${out('l9')} = 'ok' AND ${status('l9')} = 'ok' AND fx.s_det('${S4}') = '${D2}' AND fx.d_code('${D2}') = 'C4')
       OR (${out('l9')} = '40P01' AND fx.s_det('${S4}') IS NULL)`, 'delete vs link: the link succeeds after the delete, or dies whole as a deadlock victim')}
${assert(`NOT EXISTS (SELECT 1 FROM public.mcdo_stores WHERE id IN ('${S1}', '${S2}', '${S3}')) AND fx.d_code('${D1}') IS NULL AND fx.d_code('${D3}') IS NULL`, 'delete vs link: the three stores are gone and their copies cleared')}
${invOk('delete vs link')}`,
      expect: 'pass' },
    { name: '9. MULTI-ROW UNDO DELETE vs mcdo_link_store, link first: the delete waits on the moved store row; the invariant holds',
      setup: world9,
      check: `
${hold(`fx.link_sql('${D2}', '${S4}')`, 'd9', `format('DELETE FROM public.mcdo_stores WHERE id = ANY (%L::uuid[]) RETURNING id::text', '{${S1},${S2},${S3}}')`)}
${assert(`${out('d9')} = 'ok' OR ${out('d9')} = '40P01'`, 'link first: the delete succeeds, or dies whole as a deadlock victim')}
${assert(`CASE WHEN ${out('d9')} = 'ok' THEN NOT EXISTS (SELECT 1 FROM public.mcdo_stores WHERE id IN ('${S1}', '${S2}', '${S3}')) AND fx.d_code('${D1}') IS NULL AND fx.d_code('${D3}') IS NULL
       ELSE (SELECT count(*) FROM public.mcdo_stores WHERE id IN ('${S1}', '${S3}')) = 2 END`, 'link first: the delete took effect whole, or not at all')}
${assert(`fx.s_det('${S4}') = '${D2}' AND fx.d_code('${D2}') = 'C4'`, 'link first: D2 ends on S4 with its code')}
${invOk('link first')}`,
      expect: 'pass' },

    // ---- 10 ------------------------------------------------------------------------------------------------------------------------
    { name: '10. LEGACY late write: the old unlink\'s direct clear after a committed link, and blocked behind an uncommitted link, both end with the store\'s code',
      setup: world,
      check: `
${open('a', 'b', 'holder', 'arm')}
SELECT fx.call('b', fx.link_sql('${D2}', '${S2}'));
SELECT fx.exec('a', format('UPDATE public.detachments SET store_code = NULL WHERE id = %L', '${D2}'));
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.call('holder', fx.link_sql('${D3}', '${S3}'));
SELECT fx.send('arm', 'c10', format('UPDATE public.detachments SET store_code = NULL WHERE id = %L RETURNING id::text', '${D3}'));
SELECT fx.wait_blocked('arm', 'holder');
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', 'c10');
${assert(`${out('c10')} = 'ok'`, 'legacy write: the direct clear must complete (coerced, not refused)')}
${assert(`fx.d_code('${D2}') = 'C2' AND fx.d_code('${D3}') = 'C3' AND fx.s_det('${S2}') = '${D2}' AND fx.s_det('${S3}') = '${D3}'`, 'legacy write: both linked detachments keep their stores code')}
${invOk('legacy write')}`,
      expect: 'pass' },
    { name: '10. CONTROL: derive trigger dropped: the same late direct clears leave a linked detachment with a NULL copy',
      payload: wrap(MIG_NO_DERIVE),
      setup: world,
      check: `
${open('a', 'b', 'holder', 'arm')}
SELECT fx.call('b', fx.link_sql('${D2}', '${S2}'));
SELECT fx.exec('a', format('UPDATE public.detachments SET store_code = NULL WHERE id = %L', '${D2}'));
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.call('holder', fx.link_sql('${D3}', '${S3}'));
SELECT fx.send('arm', 'c10', format('UPDATE public.detachments SET store_code = NULL WHERE id = %L RETURNING id::text', '${D3}'));
SELECT fx.wait_blocked('arm', 'holder');
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', 'c10');
${verdict(`(fx.s_det('${S2}') = '${D2}' AND fx.d_code('${D2}') IS NULL) AND (fx.s_det('${S3}') = '${D3}' AND fx.d_code('${D3}') IS NULL)`, 'legacy write: linked detachments with a NULL copy', `coalesce(fx.d_code('${D2}'), 'null') || ' ' || coalesce(fx.d_code('${D3}'), 'null')`)}`,
      expectError: 'legacy write: linked detachments with a NULL copy' },

    // ---- 11 ------------------------------------------------------------------------------------------------------------------------
    // The arm runs the migration itself inside a session (fx.run_mig), so these two arms load a placeholder payload.
    { name: '11. REPAIR vs UNLINK: the migration waits for the in-flight unlink (LOCK TABLE) and repairs the final state: D1\'s copy ends NULL',
      payload: 'SELECT 1;',
      setup: world11,
      check: `
${open('x1', 'x2', 'h', 'arm')}
SELECT fx.call('x1', 'SELECT pg_advisory_lock(${PAUSE_KEY})::text');
SELECT fx.exec('x2', 'BEGIN');
SELECT fx.call('x2', format('SELECT id::text FROM public.detachments WHERE id = %L FOR UPDATE', '${D1}'));
SELECT fx.send('h', 'h11', fx.unlink_sql('${D1}', '${S1}'));
SELECT fx.wait_blocked('h', 'x1');
SELECT fx.send('arm', 'm11', $q$SELECT fx.run_mig('mig')$q$);
SELECT fx.wait_blocked_any('arm');
SELECT fx.call('x1', 'SELECT pg_advisory_unlock(${PAUSE_KEY})::text');
SELECT fx.finish('h', 'h11');
SELECT fx.exec('x2', 'COMMIT');
SELECT fx.finish('arm', 'm11');
${assert(`${out('h11')} = 'ok' AND ${status('h11')} = 'ok' AND ${out('m11')} = 'ok'`, 'repair vs unlink: both must finish')}
${assert(`fx.s_det('${S1}') IS NULL AND fx.d_code('${D1}') IS NULL`, 'repair vs unlink: S1 unlinked and D1s copy NULL (no stranded code)')}
${invOk('repair vs unlink')}`,
      expect: 'pass' },
    { name: '11. CONTROL: without either LOCK TABLE the repair works from the pre-unlink snapshot and strands S1\'s code on the unlinked D1',
      payload: 'SELECT 1;',
      setup: world11,
      check: `
${open('x1', 'x2', 'h', 'arm')}
SELECT fx.call('x1', 'SELECT pg_advisory_lock(${PAUSE_KEY})::text');
SELECT fx.exec('x2', 'BEGIN');
SELECT fx.call('x2', format('SELECT id::text FROM public.detachments WHERE id = %L FOR UPDATE', '${D1}'));
SELECT fx.send('h', 'h11', fx.unlink_sql('${D1}', '${S1}'));
SELECT fx.wait_blocked('h', 'x1');
SELECT fx.send('arm', 'm11', $q$SELECT fx.run_mig('mig_nolock')$q$);
SELECT fx.wait_blocked_any('arm');
SELECT fx.call('x1', 'SELECT pg_advisory_unlock(${PAUSE_KEY})::text');
SELECT fx.finish('h', 'h11');
SELECT fx.exec('x2', 'COMMIT');
SELECT fx.finish('arm', 'm11');
${verdict(`fx.s_det('${S1}') IS NULL AND fx.d_code('${D1}') = 'C1'`, 'repair vs unlink: S1 is unlinked but D1 carries its code', `coalesce(fx.s_det('${S1}')::text, 'null') || ' ' || coalesce(fx.d_code('${D1}'), 'null')`)}`,
      expectError: 'repair vs unlink: S1 is unlinked but D1 carries its code' },

    // ---- 12 ------------------------------------------------------------------------------------------------------------------------
    { name: '12. REPAIR vs a DIRECT detachment write: the migration waits for the in-flight write (LOCK TABLE detachments) and repairs it: D1 ends with C1',
      payload: 'SELECT 1;',
      setup: world,
      check: `
${open('a', 'arm')}
SELECT fx.exec('a', 'BEGIN');
SELECT fx.exec('a', format('UPDATE public.detachments SET store_code = NULL WHERE id = %L', '${D1}'));
SELECT fx.send('arm', 'm12', $q$SELECT fx.run_mig('mig')$q$);
SELECT fx.wait_blocked('arm', 'a');
SELECT fx.exec('a', 'COMMIT');
SELECT fx.finish('arm', 'm12');
${assert(`${out('m12')} = 'ok'`, 'repair vs direct write: the migration must finish')}
${assert(`fx.s_det('${S1}') = '${D1}' AND fx.d_code('${D1}') = 'C1'`, 'repair vs direct write: S1 still linked to D1 and D1 holds C1')}
${invOk('repair vs direct write')}`,
      expect: 'pass' },
    { name: '12. CONTROL: without the detachments LOCK TABLE the repair skips D1 and the late direct write leaves a linked detachment with a NULL copy',
      payload: 'SELECT 1;',
      setup: world,
      check: `
${open('a', 'arm')}
SELECT fx.exec('a', 'BEGIN');
SELECT fx.exec('a', format('UPDATE public.detachments SET store_code = NULL WHERE id = %L', '${D1}'));
SELECT fx.send('arm', 'm12', $q$SELECT fx.run_mig('mig_nodetlock')$q$);
SELECT fx.wait_blocked('arm', 'a');
SELECT fx.exec('a', 'COMMIT');
SELECT fx.finish('arm', 'm12');
${verdict(`fx.s_det('${S1}') = '${D1}' AND fx.d_code('${D1}') IS NULL`, 'repair vs direct write: D1 linked with a NULL copy', `coalesce(fx.s_det('${S1}')::text, 'null') || ' ' || coalesce(fx.d_code('${D1}'), 'null')`)}`,
      expectError: 'repair vs direct write: D1 linked with a NULL copy' },

    // ---- 13 ------------------------------------------------------------------------------------------------------------------------
    // An old-code store-only link (UPDATE mcdo_stores ... detachment_id, no copy write) is uncommitted when the migration runs. In BOTH arms the
    // migration ends up waiting on session a (the real one at LOCK TABLE mcdo_stores, the control at its first CREATE TRIGGER), so wait_blocked
    // proves the race happened either way; the verdict then shows whether the repair saw the link.
    { name: '13. REPAIR vs an old-code STORE-ONLY link: the migration waits for the in-flight write (LOCK TABLE mcdo_stores) and repairs it: D2 ends with C2',
      payload: 'SELECT 1;',
      setup: world,
      check: `
${open('a', 'arm')}
SELECT fx.exec('a', 'BEGIN');
SELECT fx.exec('a', format('UPDATE public.mcdo_stores SET detachment_id = %L WHERE id = %L', '${D2}', '${S2}'));
SELECT fx.send('arm', 'm13', $q$SELECT fx.run_mig('mig')$q$);
SELECT fx.wait_blocked('arm', 'a');
SELECT fx.exec('a', 'COMMIT');
SELECT fx.finish('arm', 'm13');
${assert(`${out('m13')} = 'ok'`, 'repair vs store-only link: the migration must finish')}
${assert(`fx.s_det('${S2}') = '${D2}' AND fx.d_code('${D2}') = 'C2'`, 'repair vs store-only link: S2 linked to D2 and D2 holds C2')}
${invOk('repair vs store-only link')}`,
      expect: 'pass' },
    { name: '13. CONTROL: without the mcdo_stores LOCK TABLE the repair misses the link and the migration ends with S2 linked to D2 and a NULL copy',
      payload: 'SELECT 1;',
      setup: world,
      check: `
${open('a', 'arm')}
SELECT fx.exec('a', 'BEGIN');
SELECT fx.exec('a', format('UPDATE public.mcdo_stores SET detachment_id = %L WHERE id = %L', '${D2}', '${S2}'));
SELECT fx.send('arm', 'm13', $q$SELECT fx.run_mig('mig_nostoreslock')$q$);
SELECT fx.wait_blocked('arm', 'a');
SELECT fx.exec('a', 'COMMIT');
SELECT fx.finish('arm', 'm13');
${assert(`${out('m13')} = 'ok'`, 'repair vs store-only link (control): the mutated migration must still finish, or the verdict below is vacuous')}
${verdict(`fx.s_det('${S2}') = '${D2}' AND fx.d_code('${D2}') IS NULL`, 'repair vs store-only link: S2 linked to D2 with a NULL copy', `coalesce(fx.s_det('${S2}')::text, 'null') || ' ' || coalesce(fx.d_code('${D2}'), 'null')`)}`,
      expectError: 'repair vs store-only link: S2 linked to D2 with a NULL copy' },
  ],
}
