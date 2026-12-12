// scripts/sql-arms/20261129100000-mcdo-link-refusal-race.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// 20261129100000_mcdo_link_refusal_territory_lock_order.sql, part #2077 (design decision D13): mcdo_link_store answers 'detachment_taken' instead of
// failing with a raw 23505 when another store lands on the target detachment while the link is in flight. (The other part of that migration,
// #2078 sa_territory_apply's lock order, is proved against the REAL function in 20261121110000-sa-territory-apply-races.mjs, arms g0-g3.)
//
// WORLD AND HARNESS. This spec REUSES the world and the dblink harness of 20261127100000-mcdo-store-code-sync-race.mjs (its default export's
// `fixture`: detachments, mcdo_stores with the 1:1 partial unique index, mcdo_detachment_recon, the REAL unlink + link migrations of
// 20261124100000 / 20261125100000, and the fx.* helpers) and loads, as the payload, the REAL store-code sync migration (20261127100000: the
// triggers and mcdo_save_store) and then the REAL new migration, which replaces mcdo_link_store. So the link under test is the new definition; the
// fixture's older definition of it (20261125100000) is what the CONTROL arms run. That older spec keeps proving what it loaded (the older link: its
// arm 5 still sees the raw 23505, as a header note there says); this spec holds the new behaviour.
// World: S1 (C1) linked to D1 (copy C1, Eaglewatch); S2 (C2), S3 (C3), S4 (C4) free; D2, D3 free, no copy. Every arm ends with the
// INVARIANT (fx.inv(): every linked detachment's copy equals its store's code, no stray copy).
//
//   0  SMOKE: the payload loads (all three migrations, the new one with its own postcondition block); the link function carries the catch
//   1  Stores-save MOVE S1 D1 -> D2 (holder, uncommitted) then mcdo_link_store(D2, S3): the link waits on the unique index; once the save commits the
//      link returns detachment_taken NAMING S1 (code and name), S3 untouched (nothing written), S1 on D2, D1's copy cleared, invariant holds.
//   2  Two Reconcile links of different stores to the same FREE detachment: holder mcdo_link_store(D2, S3) uncommitted, then mcdo_link_store(D2, S4):
//      detachment_taken naming S3, S4 untouched.
//   3  The other order of 1: the link commits first (holder), the save then refuses naming S3 and writes nothing (the save's own D8 refusal, unchanged
//      by the new link; it proves the pair is symmetric).
//   1. CONTROL (the previous definition, 20261125100000): the same schedule ends in a raw 23505 on mcdo_stores_detachment_id_uq.
//   1. CONTROL (the new definition with its catch removed; the mutation hits exactly once): the same raw 23505. Together they show the catch is
//      what turns the error into the refusal, and that the arm really reaches the unique index.
import fs from 'node:fs'
import base from './20261127100000-mcdo-store-code-sync-race.mjs'

const NEW_MIG = fs.readFileSync('supabase/migrations/20261129100000_mcdo_link_refusal_territory_lock_order.sql', 'utf8')

// Each mutation must hit exactly once, or a control could silently become the real migration (a vacuous control).
function mutate(sql, re, to, what) {
  const hits = sql.match(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))
  if (!hits || hits.length !== 1) throw new Error(`control "${what}": expected exactly one match for ${re}, got ${hits ? hits.length : 0}`)
  return sql.replace(re, () => to)
}
const NEW_NO_CATCH = mutate(NEW_MIG,
  /  EXCEPTION WHEN unique_violation THEN\n    GET STACKED DIAGNOSTICS v_cname = CONSTRAINT_NAME;[\s\S]*?RETURN jsonb_build_object\('status', 'detachment_taken'[^\n]*\n  END;\n/,
  '  END;\n', 'the unique_violation catch of mcdo_link_store')

const D1 = 'd9d9d9d9-0000-4000-8000-000000000001'
const D2 = 'd9d9d9d9-0000-4000-8000-000000000002'
const D3 = 'd9d9d9d9-0000-4000-8000-000000000003'
const S1 = '59595959-0000-4000-8000-000000000001'
const S2 = '59595959-0000-4000-8000-000000000002'
const S3 = '59595959-0000-4000-8000-000000000003'
const S4 = '59595959-0000-4000-8000-000000000004'
const CLIENT = 'c9c9c9c9-0000-4000-8000-000000000001'

// the world of the store-code-sync spec (before the payload loads, so the repair statement meets it and no trigger has fired)
const world = `
INSERT INTO public.detachments (id, name, client_id, store_code) VALUES ('${D1}', 'cs det 1', '${CLIENT}', 'C1'), ('${D2}', 'cs det 2', '${CLIENT}', NULL), ('${D3}', 'cs det 3', '${CLIENT}', NULL);
INSERT INTO public.mcdo_stores (id, store_code, store_name, detachment_id, agency, updated_at) VALUES
  ('${S1}', 'C1', 'cs store 1', '${D1}', 'Eaglewatch', '2020-01-01'),
  ('${S2}', 'C2', 'cs store 2', NULL, NULL, '2020-01-01'),
  ('${S3}', 'C3', 'cs store 3', NULL, NULL, '2020-01-01'),
  ('${S4}', 'C4', 'cs store 4', NULL, NULL, '2020-01-01');`

const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg} [%]', (SELECT string_agg(step || '=' || outcome || ':' || coalesce(left(detail, 160), ''), ' / ') FROM fx.out); END IF; END $t$;`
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

// a holder (uncommitted) and an arm that queues behind it
const hold = (holderSql, armStep, armSql) => `
${open('holder', 'arm')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.call('holder', ${holderSql});
SELECT fx.send('arm', '${armStep}', ${armSql});
SELECT fx.wait_blocked('arm', 'holder');
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', '${armStep}');`

// the schedule of arm 1 (and its controls): the save commits first, the link waits behind it on the unique index
const saveThenLink = hold(`fx.save_sql('${S1}', 'link', '${D2}')`, 'l1', `fx.link_sql('${D2}', '${S3}')`)
const rawError = (what) => verdict(`${out('l1')} = '23505' AND ${detail('l1')} LIKE '%mcdo_stores_detachment_id_uq%'`, what, `${out('l1')} || ' ' || coalesce(${detail('l1')}, 'null')`)

export default {
  fixture: base.fixture,
  payload: `${base.payload}\n${NEW_MIG}`,
  arms: [
    { name: 'SMOKE: the payload loads (store-code sync, then the new migration); the link function carries the unique_violation catch; grants unchanged',
      setup: world,
      check: `
${assert(`(SELECT prosrc LIKE '%EXCEPTION WHEN unique_violation%' AND prosrc LIKE '%mcdo_stores_detachment_id_uq%' AND prosrc LIKE '%detachment_taken%' FROM pg_proc WHERE oid = 'public.mcdo_link_store(uuid,uuid,uuid)'::regprocedure)`, 'smoke: mcdo_link_store must be the new definition')}
${assert(`NOT has_function_privilege('anon', 'public.mcdo_link_store(uuid,uuid,uuid)', 'EXECUTE') AND NOT has_function_privilege('authenticated', 'public.mcdo_link_store(uuid,uuid,uuid)', 'EXECUTE') AND has_function_privilege('service_role', 'public.mcdo_link_store(uuid,uuid,uuid)', 'EXECUTE')`, 'smoke: EXECUTE must stay service_role only')}
${assert(`NOT (SELECT prosecdef FROM pg_proc WHERE oid = 'public.mcdo_link_store(uuid,uuid,uuid)'::regprocedure)`, 'smoke: the link function must stay SECURITY INVOKER')}
${invOk('smoke')}`,
      expect: 'pass' },

    // ---- 1 -------------------------------------------------------------------------------------------------------------------------
    { name: '1. MOVE vs LINK, save first: the link waits on the unique index, then answers detachment_taken naming S1 and writes nothing',
      setup: world,
      check: `
${saveThenLink}
${assert(`${out('l1')} = 'ok' AND ${status('l1')} = 'detachment_taken' AND ${detail('l1')}::jsonb ->> 'taken_by_code' = 'C1' AND ${detail('l1')}::jsonb ->> 'taken_by_name' = 'cs store 1'`, 'save first: the link must answer detachment_taken naming S1 (code and name)')}
${assert(`fx.s_det('${S1}') = '${D2}' AND fx.d_code('${D2}') = 'C1' AND fx.d_code('${D1}') IS NULL`, 'save first: S1 on D2 with S1s code, the copy of D1 cleared')}
${assert(`fx.s_det('${S3}') IS NULL AND (SELECT updated_at = '2020-01-01' AND agency IS NULL FROM public.mcdo_stores WHERE id = '${S3}')`, 'save first: S3 is untouched (the refusal wrote nothing)')}
${invOk('save first')}`,
      expect: 'pass' },
    { name: '1. CONTROL: the previous definition (20261125100000) ends in a raw 23505 on mcdo_stores_detachment_id_uq',
      payload: base.payload,
      setup: world,
      check: `
${saveThenLink}
${rawError('save first: the link failed with a raw 23505 on mcdo_stores_detachment_id_uq')}`,
      expectError: 'save first: the link failed with a raw 23505 on mcdo_stores_detachment_id_uq' },
    { name: '1. CONTROL: the new definition with the unique_violation catch removed (one hit) ends in the same raw 23505',
      payload: `${base.payload}\n${NEW_NO_CATCH}`,
      setup: world,
      check: `
${saveThenLink}
${rawError('save first, no catch: the link failed with a raw 23505 on mcdo_stores_detachment_id_uq')}`,
      expectError: 'save first, no catch: the link failed with a raw 23505 on mcdo_stores_detachment_id_uq' },

    // ---- 2 -------------------------------------------------------------------------------------------------------------------------
    { name: '2. TWO LINKS to the same free detachment: the second waits on the unique index and answers detachment_taken naming S3',
      setup: world,
      check: `
${hold(`fx.link_sql('${D2}', '${S3}')`, 'l2', `fx.link_sql('${D2}', '${S4}')`)}
${assert(`${out('l2')} = 'ok' AND ${status('l2')} = 'detachment_taken' AND ${detail('l2')}::jsonb ->> 'taken_by_code' = 'C3' AND ${detail('l2')}::jsonb ->> 'taken_by_name' = 'cs store 3'`, 'two links: the second must answer detachment_taken naming S3')}
${assert(`fx.s_det('${S3}') = '${D2}' AND fx.d_code('${D2}') = 'C3' AND fx.s_det('${S4}') IS NULL AND (SELECT updated_at = '2020-01-01' AND agency IS NULL FROM public.mcdo_stores WHERE id = '${S4}')`, 'two links: S3 holds D2, S4 is untouched')}
${invOk('two links')}`,
      expect: 'pass' },
    { name: '2. CONTROL: the previous definition: the second link fails with a raw 23505',
      payload: base.payload,
      setup: world,
      check: `
${hold(`fx.link_sql('${D2}', '${S3}')`, 'l1', `fx.link_sql('${D2}', '${S4}')`)}
${rawError('two links: the second link failed with a raw 23505 on mcdo_stores_detachment_id_uq')}`,
      expectError: 'two links: the second link failed with a raw 23505 on mcdo_stores_detachment_id_uq' },

    // ---- 3 -------------------------------------------------------------------------------------------------------------------------
    { name: '3. MOVE vs LINK, link first: the link commits whole, the save refuses naming S3 and writes nothing',
      setup: world,
      check: `
${hold(`fx.link_sql('${D2}', '${S3}')`, 's3', `fx.save_sql('${S1}', 'link', '${D2}')`)}
${assert(`${out('s3')} = 'ok' AND ${status('s3')} = 'detachment_taken' AND ${detail('s3')}::jsonb ->> 'taken_by_code' = 'C3'`, 'link first: the save must answer detachment_taken naming S3')}
${assert(`fx.s_det('${S1}') = '${D1}' AND fx.d_code('${D1}') = 'C1' AND fx.s_det('${S3}') = '${D2}' AND fx.d_code('${D2}') = 'C3'`, 'link first: S1 stays on D1, S3 holds D2')}
${invOk('link first')}`,
      expect: 'pass' },
  ],
}
