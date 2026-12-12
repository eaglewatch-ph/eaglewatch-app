// scripts/sql-arms/20261229100101-master-sheet-import-race.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// Plan B3 race proof for apply_master_sheet_import / master_sheet_set_link (migration 20261229100100, then 20270101120000 = PR 2, several sites per sheet row). The functional proof (roles, typed values,
// every refusal) is supabase/tests/rls_master_sheet.test.sql; this spec holds what one transaction cannot show: two sessions.
// WORLD: the gm-file-movement race world (imported: clients, detachments, the dblink helpers fx.conn / fx.send / fx.wait_blocked / fx.finish)
// plus the few tables the master sheet code reads and this world lacks. PAYLOAD: PR 1's migration, ONE link seeded, then PR 2's migration as written. The sessions are the table owner
// (RLS is not modelled): the locks, claims and the definer function's own gate (profiles) are what is proven. Every wait is "until blocked".
//   MA  two applies of ONE preview with disjoint picks at once: exactly one wins, the other is refused as used, only the winner's field changed.
//   MB  unpair racing an apply: apply holds the link row, the unpair waits, then runs (apply wrote, link gone).
//   MB2 the reverse: the unpair holds the link row, the apply waits and then is stale; nothing is written to the old target.
//   MB3 the apply waits for a detachment lock; the batch is renumbered meanwhile: stale, nothing written (the batch is locked after the detachments).
//   MB6 the apply waits for a detachment lock; a newer successful read lands meanwhile: stale (supersession is re-checked after the locks).
//   MB7 the apply waits for the payroll batch row lock (after the detachment locks); a newer successful read lands meanwhile: stale (the re-check is after the last write).
//   MB8 the apply waits for the applier's profiles row (the log insert's applied_by FK, the last write); a newer successful read lands meanwhile: stale, rolled back.
//   MC  a fresh read older than the preview, and another user's fresh read, are stale; nothing changed.
//   MG  PR 2: the link seeded between the two migration loads survives the primary-key swap (same row, a non-null id, id is the key).
//   MP  PR 2: pair racing skip on an unlinked row: the pair holds the row, the skip waits, then is refused; exactly one link, no skip. MP2 the reverse.
//   MR  PR 2: a bulk pair (expected run = the newest read) waits on the detachment lock (the link insert's FK); a newer successful read lands meanwhile: the pair ends
//       master_sheet_run_stale and no link is left (the check after the last write). MR0 the control: no newer read, the same pair succeeds.
//   MI  PR 2: a pair called inside a REPEATABLE READ transaction is refused master_sheet_link_isolation and writes nothing (the guard before the advisory lock).
//   MD  PR 2 DEADLOCK: one row with two sites whose link ids sort opposite to their detachment ids; a THIRD session holds the link row that sorts second;
//       the import (both sites) blocks on it, then an unpair of the other site must block on the IMPORT (wait_blocked): a lock order other than
//       (sheet_row_id, id) would block the unpair on the third session instead and the arm fails. No deadlock; the apply wrote before the unpair.
//   MU  PR 2: the unpair wins: the import waits, then is stale; both sites, the log and the preview claim are untouched.
//   R1-R3 PR 2 recovery (the owner-run script of the PR body, copied below as RECOVERY): R1 an add_site transaction open when recovery starts: recovery
//       waits, then its index build fails loudly (23505) and nothing is kept; R2 an add_site after recovery committed fails 23505, the audit rows come
//       from DELETE .. RETURNING, PR 1's one-link-per-row read holds; R3 an add_site blocked behind the recovery lock fails 23505 after it commits.
import fs from 'node:fs'
import race from './20261108120000-gm-file-movement-race.mjs'
import { assert } from './lib/kit.mjs'

const pr1 = fs.readFileSync('supabase/migrations/20261229100100_master_sheet_check.sql', 'utf8')
const pr2 = fs.readFileSync('supabase/migrations/20270101120000_master_sheet_multi_site_links.sql', 'utf8')
const DS = 'd9d9d9d9-0000-4000-8000-000000000009'
// a link that exists BEFORE PR 2's migration runs (E6): the primary-key swap must carry it over unchanged
const seed = `INSERT INTO public.detachments (id, name, area, city, client_id, start_date) VALUES ('${DS}', 'ms seed', 'NCR', 'Pgtap City', 'c8c8c8c8-0000-4000-8000-000000000001', '2025-01-01');
INSERT INTO public.master_sheet_links (sheet_row_id, detachment_id) VALUES ('RID-SEED', '${DS}');`
const payload = `${pr1}\n${seed}\nBEGIN;\n${pr2}\nCOMMIT;`
const CLIENT = 'c8c8c8c8-0000-4000-8000-000000000001'
const U1 = 'a9a9a9a9-0000-4000-8000-0000000000a1'
const U2 = 'a9a9a9a9-0000-4000-8000-0000000000a2'
const DA = 'd9d9d9d9-0000-4000-8000-000000000001'
const DB = 'd9d9d9d9-0000-4000-8000-000000000002'
const PV = 'e9e9e9e9-0000-4000-8000-0000000000b1'
const PV2 = 'e9e9e9e9-0000-4000-8000-0000000000b2'
const BATCH = 'e9e9e9e9-0000-4000-8000-0000000000c1'
const DC = 'd9d9d9d9-0000-4000-8000-000000000003'
const DD = 'd9d9d9d9-0000-4000-8000-000000000004'
const PV3 = 'e9e9e9e9-0000-4000-8000-0000000000b3'
const LK = (n) => `f1f1f1f1-0000-4000-8000-00000000000${n}`
const run = (n) => `e9e9e9e9-0000-4000-8000-0000000000a${n}`
const CLAIMS = (u) => JSON.stringify({ sub: u, role: 'authenticated' })

const world = `
CREATE TABLE IF NOT EXISTS public.profiles (id uuid PRIMARY KEY, status text NOT NULL, roles text[] NOT NULL, admin_classifications text[] NOT NULL DEFAULT '{}');
CREATE TABLE IF NOT EXISTS public.admin_section_restrictions (classification text, section_key text, restricted_action text);
CREATE TABLE IF NOT EXISTS public.payroll_batches (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), batch_number int, active boolean NOT NULL DEFAULT true);
-- The link RPC appends its pair / skip / unpair trail to audit_log (actor email from auth.users): the columns it writes, nothing more.
CREATE SCHEMA IF NOT EXISTS auth;
CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY, email text);
CREATE TABLE IF NOT EXISTS public.audit_log (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now(),
  actor_id uuid, actor_email text, actor_role text, action text NOT NULL, resource_type text, resource_id text, metadata jsonb);
ALTER TABLE public.detachments
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'operational', ADD COLUMN IF NOT EXISTS is_main_office boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS parent_detachment_id uuid, ADD COLUMN IF NOT EXISTS batch_id uuid, ADD COLUMN IF NOT EXISTS reliever_ratio text,
  ADD COLUMN IF NOT EXISTS min_years_experience numeric, ADD COLUMN IF NOT EXISTS height_req text, ADD COLUMN IF NOT EXISTS education_req text,
  ADD COLUMN IF NOT EXISTS uniform_type text, ADD COLUMN IF NOT EXISTS additional_req text, ADD COLUMN IF NOT EXISTS ojt_days integer;
CREATE OR REPLACE FUNCTION public.has_admin_tier_role(r text[]) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$ SELECT coalesce(r && ARRAY['super_admin', 'admin', 'department_manager']::text[], false) $$;
INSERT INTO public.profiles (id, status, roles) VALUES ('${U1}', 'active', ARRAY['admin', 'super_admin']), ('${U2}', 'active', ARRAY['admin', 'super_admin']);
-- fx.finish for a MULTI-statement send (the recovery script): drains every result, keeps the first error's SQLSTATE. (fx.finish reads one result only.)
CREATE OR REPLACE FUNCTION fx.finish_all(p_label text, p_step text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int; o text := 'ok'; d text; t0 timestamptz;
BEGIN
  FOR i IN 1..600 LOOP
    EXIT WHEN dblink_is_busy(p_label) = 0;
    PERFORM pg_sleep(0.05);
  END LOOP;
  SELECT s.t0 INTO t0 FROM fx.sent s WHERE s.step = p_step;
  FOR i IN 1..12 LOOP
    BEGIN
      PERFORM * FROM dblink_get_result(p_label) AS t(r text);
    EXCEPTION WHEN OTHERS THEN
      IF o = 'ok' THEN o := SQLSTATE; d := SQLERRM; END IF;
    END;
  END LOOP;
  INSERT INTO fx.out VALUES (p_step, o, d, round(extract(epoch FROM clock_timestamp() - t0) * 1000));
END $f$;
`
const rowsOf = (r) => `INSERT INTO public.master_sheet_rows (run_id, row_number, sheet_row_id, is_live, name, data) VALUES
  ('${r}', 10, 'RID-A', true, 'Site A', '{"name":"Site A","status":"operational","isLive":true,"batch":16,"specs":{}}'),
  ('${r}', 11, 'RID-B', true, 'Site B', '{"name":"Site B","status":"operational","isLive":true,"batch":16,"specs":{}}'),
  ('${r}', 12, 'RID-N', true, 'Site N', '{"name":"Site N","status":"operational","isLive":true,"batch":16,"specs":{}}');`
const mkrun = (n, user, started) => `INSERT INTO public.master_sheet_runs (id, kind, trigger, triggered_by, outcome, started_at, finished_at)
  VALUES ('${run(n)}', 'read', 'import', '${user}', 'ok', ${started}, now()); ${rowsOf(run(n))}`
const items = `jsonb_build_array(
  jsonb_build_object('sheet_row_id','RID-A','detachment_id','${DA}','field','ojt_days','old',null,'new',5,'group',null),
  jsonb_build_object('sheet_row_id','RID-B','detachment_id','${DB}','field','ojt_days','old',null,'new',6,'group',null))`
// run(1) is created LAST: an apply is refused unless its read is the newest successful one (run 3 is older than the preview, run 4 is another user's)
// setup runs BEFORE the payload, so the data (it needs the migration's tables) is the first thing each check does
const setup = world
const dataNoLinks = `INSERT INTO public.detachments (id, name, area, city, client_id, start_date) VALUES
  ('${DA}', 'ms A', 'NCR', 'Pgtap City', '${CLIENT}', '2025-01-01'), ('${DB}', 'ms B', 'NCR', 'Pgtap City', '${CLIENT}', '2025-01-01');
${mkrun(0, U1, `now() - interval '10 minutes'`)}
INSERT INTO public.master_sheet_import_previews (id, run_id, created_by, items) VALUES ('${PV}', '${run(0)}', '${U1}', ${items});
${mkrun(3, U1, `now() - interval '1 hour'`)}
${mkrun(4, U2, `now() + interval '1 second'`)}
${mkrun(1, U1, `now() + interval '1 second'`)}`
const data = `${dataNoLinks}
INSERT INTO public.master_sheet_links (sheet_row_id, detachment_id, paired_by) VALUES ('RID-A', '${DA}', '${U1}'), ('RID-B', '${DB}', '${U1}');`

// RECOVERY: the owner-run script of the PR body (ids written into it by hand). ONE transaction: EXCLUSIVE lock (a pending add_site waits; an in-flight
// one cannot deadlock it), the extra links deleted, one audit row per DELETE .. RETURNING row, then the unique index that turns any later add_site
// into a 23505. Only after the commit (and the index-exists check) is the app reverted.
const recoveryBody = (ids) => `SET LOCAL lock_timeout = '30s';
LOCK TABLE public.master_sheet_links IN EXCLUSIVE MODE;
WITH gone AS (
  DELETE FROM public.master_sheet_links
   WHERE id = ANY (ARRAY[${ids.map((i) => `'${i}'`).join(', ')}]::uuid[])
  RETURNING id, sheet_row_id, detachment_id
)
INSERT INTO public.audit_log (actor_id, actor_email, actor_role, action, resource_type, resource_id, metadata)
SELECT NULL, NULL, 'system', 'detachment.master_sheet.pair', 'master_sheet', g.sheet_row_id,
       jsonb_build_object('op', 'unpair', 'sheetRowId', g.sheet_row_id, 'detachmentId', NULL::uuid, 'previousDetachmentId', g.detachment_id, 'source', 'recovery')
  FROM gone g;
CREATE UNIQUE INDEX master_sheet_links_one_link_per_row ON public.master_sheet_links (sheet_row_id);`
const recovery = (ids) => `BEGIN;\n${recoveryBody(ids)}\nCOMMIT;`
const q = (sql) => `$rec$${sql}$rec$`
const addSite = (row, det) => `'SELECT public.master_sheet_set_link(''add_site'', ''${row}'', ''${det}'', NULL)::text'`
const indexExists = `EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'master_sheet_links_one_link_per_row')`
// RID-A holds DA and DB (LK1 / LK2), RID-B holds DC (LK3); DD is free
const recData = `${dataNoLinks}
INSERT INTO public.detachments (id, name, area, city, client_id, start_date) VALUES
  ('${DC}', 'ms C', 'NCR', 'Pgtap City', '${CLIENT}', '2025-01-01'), ('${DD}', 'ms D', 'NCR', 'Pgtap City', '${CLIENT}', '2025-01-01');
INSERT INTO public.master_sheet_links (id, sheet_row_id, detachment_id, paired_by) VALUES
  ('${LK(1)}', 'RID-A', '${DA}', '${U1}'), ('${LK(2)}', 'RID-A', '${DB}', '${U1}'), ('${LK(3)}', 'RID-B', '${DC}', '${U1}');`
// two sites on RID-A whose LINK ids sort opposite to their DETACHMENT ids (the link of DB sorts first), and a preview naming both
const mdData = `${dataNoLinks}
INSERT INTO public.master_sheet_links (id, sheet_row_id, detachment_id, paired_by) VALUES ('${LK(1)}', 'RID-A', '${DB}', '${U1}'), ('${LK(2)}', 'RID-A', '${DA}', '${U1}');
INSERT INTO public.master_sheet_import_previews (id, run_id, created_by, items) VALUES ('${PV3}', '${run(0)}', '${U1}', jsonb_build_array(
  jsonb_build_object('sheet_row_id','RID-A','detachment_id','${DA}','field','ojt_days','old',null,'new',5,'group',null),
  jsonb_build_object('sheet_row_id','RID-A','detachment_id','${DB}','field','ojt_days','old',null,'new',6,'group',null)));`
const bothPicks = `[{"sheet_row_id":"RID-A","detachment_id":"${DA}","fields":["ojt_days"]},{"sheet_row_id":"RID-A","detachment_id":"${DB}","fields":["ojt_days"]}]`
const applyBoth = `format('SELECT public.apply_master_sheet_import(%L, %L, %L::jsonb)::text', '${PV3}', '${run(1)}', '${bothPicks}')`
const unpairB = `'SELECT public.master_sheet_set_link(''unpair'', ''RID-A'', ''${DB}'', NULL)::text'`

const picks = (sid) => `[{"sheet_row_id":"${sid}","fields":["ojt_days"]}]`
const applySql = (fresh, sid) => `format('SELECT public.apply_master_sheet_import(%L, %L, %L::jsonb)::text', '${PV}', '${run(fresh)}', '${picks(sid)}')`
const as = (l, u = U1) => `SELECT fx.conn('${l}', '${CLAIMS(u)}');`
const begin = (l) => `SELECT fx.exec('${l}', 'BEGIN');`
const commit = (l) => `SELECT fx.exec('${l}', 'COMMIT');`
const out = (s) => `(SELECT outcome FROM fx.out WHERE step = '${s}')`
const detail = (s) => `(SELECT detail FROM fx.out WHERE step = '${s}')`
const days = (d) => `(SELECT ojt_days FROM public.detachments WHERE id = '${d}')`
const consumed = `(SELECT consumed_at IS NOT NULL FROM public.master_sheet_import_previews WHERE id = '${PV}')`

export default {
  fixture: race.fixture,
  template: race.template,
  payload,
  arms: [
    {
      name: 'MA. two applies of one preview with disjoint picks: one wins, the other is refused as used, only the winner changed a field',
      setup,
      check: `${data}
${as('s1')}
${as('s2')}
${begin('s1')}
SELECT fx.call('s1', ${applySql(1, 'RID-A')});
SELECT fx.send('s2', 'ap', ${applySql(1, 'RID-B')});
SELECT fx.wait_blocked('s2', 's1');
${commit('s1')}
SELECT fx.finish('s2', 'ap');
${assert(`${out('ap')} = 'P0001' AND ${detail('ap')} LIKE '%master_sheet_import_used%'`, 'MA: the second apply must be refused as used')}
${assert(`${days(DA)} = 5 AND ${days(DB)} IS NULL`, 'MA: only the winner field may change')}
${assert(`${consumed}`, 'MA: the preview is used')}`,
      expect: 'pass',
    },
    {
      name: 'MB. an unpair racing an apply: the apply holds the link row, the unpair waits, then runs; the apply wrote and the link is gone',
      setup,
      check: `${data}
${as('s1')}
${as('s2')}
${begin('s1')}
SELECT fx.call('s1', ${applySql(1, 'RID-A')});
SELECT fx.send('s2', 'un', 'SELECT public.master_sheet_set_link(''unpair'', ''RID-A'', ''${DA}'', NULL)::text');
SELECT fx.wait_blocked('s2', 's1');
${commit('s1')}
SELECT fx.finish('s2', 'un');
${assert(`${out('un')} = 'ok'`, 'MB: the unpair must run after the apply commits')}
${assert(`${days(DA)} = 5`, 'MB: the apply wrote before the unpair')}
${assert(`NOT EXISTS (SELECT 1 FROM public.master_sheet_links WHERE sheet_row_id = 'RID-A')`, 'MB: the link is gone')}`,
      expect: 'pass',
    },
    {
      name: 'MB2. the unpair holds the link row, the apply waits and is then stale: nothing is written to the old target',
      setup,
      check: `${data}
${as('s1')}
${as('s2')}
${begin('s1')}
SELECT fx.call('s1', 'SELECT public.master_sheet_set_link(''unpair'', ''RID-A'', ''${DA}'', NULL)::text');
SELECT fx.send('s2', 'ap', ${applySql(1, 'RID-A')});
SELECT fx.wait_blocked('s2', 's1');
${commit('s1')}
SELECT fx.finish('s2', 'ap');
${assert(`${out('ap')} = 'P0001' AND ${detail('ap')} LIKE '%master_sheet_import_stale%'`, 'MB2: the apply must be stale after the unpair committed')}
${assert(`${days(DA)} IS NULL`, 'MB2: nothing may be written to the old target')}
${assert(`NOT ${consumed}`, 'MB2: a refused apply leaves the preview unused')}`,
      expect: 'pass',
    },
    {
      name: 'MB3. an apply that waits for the detachment lock finds the batch renumbered meanwhile: stale, nothing written',
      setup,
      check: `${data}
INSERT INTO public.payroll_batches (id, batch_number, active) VALUES ('${BATCH}', 16, true);
INSERT INTO public.master_sheet_import_previews (id, run_id, created_by, items) VALUES ('${PV2}', '${run(0)}', '${U1}', jsonb_build_array(
  jsonb_build_object('sheet_row_id','RID-A','detachment_id','${DA}','field','batch_id','old',null,'new','${BATCH}','group',null)));
${as('s1')}
${as('s2')}
${begin('s1')}
SELECT fx.call('s1', 'SELECT 1 FROM public.detachments WHERE id = ''${DA}'' FOR UPDATE');
SELECT fx.send('s2', 'ap', format('SELECT public.apply_master_sheet_import(%L, %L, %L::jsonb)::text', '${PV2}', '${run(1)}', '[{"sheet_row_id":"RID-A","fields":["batch_id"]}]'));
SELECT fx.wait_blocked('s2', 's1');
UPDATE public.payroll_batches SET batch_number = 17 WHERE id = '${BATCH}';
${commit('s1')}
SELECT fx.finish('s2', 'ap');
${assert(`${out('ap')} = 'P0001' AND ${detail('ap')} LIKE '%master_sheet_import_stale%'`, 'MB3: a batch renumbered during the wait must be stale')}
${assert(`(SELECT batch_id FROM public.detachments WHERE id = '${DA}') IS NULL`, 'MB3: the batch must not be written')}`,
      expect: 'pass',
    },
    {
      name: 'MB6. an apply that waits for the detachment lock finds a newer successful read meanwhile: stale, nothing written',
      setup,
      check: `${data}
${as('s1')}
${as('s2')}
${begin('s1')}
SELECT fx.call('s1', 'SELECT 1 FROM public.detachments WHERE id = ''${DA}'' FOR UPDATE');
SELECT fx.send('s2', 'ap', ${applySql(1, 'RID-A')});
SELECT fx.wait_blocked('s2', 's1');
${mkrun(5, U1, `now() + interval '2 seconds'`)}
${commit('s1')}
SELECT fx.finish('s2', 'ap');
${assert(`${out('ap')} = 'P0001' AND ${detail('ap')} LIKE '%master_sheet_import_stale%'`, 'MB6: a read superseded during the wait must be stale')}
${assert(`${days(DA)} IS NULL AND NOT ${consumed}`, 'MB6: nothing written, the preview is unused')}`,
      expect: 'pass',
    },
    {
      name: 'MB7. an apply that waits for the payroll batch lock finds a newer successful read meanwhile: stale, nothing written',
      setup,
      check: `${data}
INSERT INTO public.payroll_batches (id, batch_number, active) VALUES ('${BATCH}', 16, true);
INSERT INTO public.master_sheet_import_previews (id, run_id, created_by, items) VALUES ('${PV2}', '${run(0)}', '${U1}', jsonb_build_array(
  jsonb_build_object('sheet_row_id','RID-A','detachment_id','${DA}','field','batch_id','old',null,'new','${BATCH}','group',null)));
${as('s1')}
${as('s2')}
${begin('s1')}
SELECT fx.call('s1', 'SELECT 1 FROM public.payroll_batches WHERE id = ''${BATCH}'' FOR UPDATE');
SELECT fx.send('s2', 'ap', format('SELECT public.apply_master_sheet_import(%L, %L, %L::jsonb)::text', '${PV2}', '${run(1)}', '[{"sheet_row_id":"RID-A","fields":["batch_id"]}]'));
SELECT fx.wait_blocked('s2', 's1');
${mkrun(5, U1, `now() + interval '2 seconds'`)}
${commit('s1')}
SELECT fx.finish('s2', 'ap');
${assert(`${out('ap')} = 'P0001' AND ${detail('ap')} LIKE '%master_sheet_import_stale%'`, 'MB7: a read superseded during the batch lock wait must be stale')}
${assert(`(SELECT batch_id FROM public.detachments WHERE id = '${DA}') IS NULL AND NOT EXISTS (SELECT 1 FROM public.master_sheet_import_previews WHERE id = '${PV2}' AND consumed_at IS NOT NULL)`, 'MB7: nothing written, the preview is unused')}`,
      expect: 'pass',
    },
    {
      name: 'MB8. an apply that waits for the applier profile row (the log insert) finds a newer successful read meanwhile: stale, rolled back',
      setup,
      check: `${data}
${as('s1')}
${as('s2')}
${begin('s1')}
-- the newer read is U2's: a run row by U1 would itself wait on U1's profile row (its triggered_by FK)
SELECT fx.call('s1', 'SELECT 1 FROM public.profiles WHERE id = ''${U1}'' FOR UPDATE');
SELECT fx.send('s2', 'ap', ${applySql(1, 'RID-A')});
SELECT fx.wait_blocked('s2', 's1');
${mkrun(5, U2, `now() + interval '2 seconds'`)}
${commit('s1')}
SELECT fx.finish('s2', 'ap');
${assert(`${out('ap')} = 'P0001' AND ${detail('ap')} LIKE '%master_sheet_import_stale%'`, 'MB8: a read superseded during the log insert wait must be stale')}
${assert(`${days(DA)} IS NULL AND NOT ${consumed} AND NOT EXISTS (SELECT 1 FROM public.master_sheet_import_log)`, 'MB8: nothing written, no log row, the preview is unused')}`,
      expect: 'pass',
    },
    {
      name: 'MC. a fresh read older than the preview, and another user\'s fresh read, are stale; nothing changes',
      setup,
      check: `${data}
${as('s1')}
SELECT fx.send('s1', 'old', ${applySql(3, 'RID-A')});
SELECT fx.finish('s1', 'old');
SELECT fx.send('s1', 'other', ${applySql(4, 'RID-A')});
SELECT fx.finish('s1', 'other');
${assert(`${out('old')} = 'P0001' AND ${detail('old')} LIKE '%master_sheet_import_stale%'`, 'MC: an older read must be stale')}
${assert(`${out('other')} = 'P0001' AND ${detail('other')} LIKE '%master_sheet_import_stale%'`, 'MC: a read of another user must be stale')}
${assert(`${days(DA)} IS NULL AND ${days(DB)} IS NULL AND NOT ${consumed}`, 'MC: nothing changed, the preview is unused')}`,
      expect: 'pass',
    },

    {
      name: 'MG. the link seeded between the two migration loads survives the primary-key swap: same row, a non-null id, id is now the key, sheet_row_id is not',
      setup,
      check: `${assert(`(SELECT count(*) FROM public.master_sheet_links WHERE sheet_row_id = 'RID-SEED' AND detachment_id = '${DS}' AND id IS NOT NULL) = 1`, 'MG: the seeded link must survive with an id')}
${assert(`(SELECT count(*) FROM public.master_sheet_links) = 1`, 'MG: nothing else appeared or vanished')}
${assert(`(SELECT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey) WHERE i.indisprimary AND i.indrelid = 'public.master_sheet_links'::regclass) = 'id'`, 'MG: id is the primary key')}
${assert(`EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.master_sheet_links'::regclass AND contype = 'u' AND conname = 'master_sheet_links_detachment_id_key')`, 'MG: a site still belongs to at most one sheet row')}`,
      expect: 'pass',
    },
    {
      name: 'MP. pair racing skip on an unlinked row: the pair holds the row, the skip waits and is then refused; one link, no skip',
      setup,
      check: `${data}
INSERT INTO public.detachments (id, name, area, city, client_id, start_date) VALUES ('${DC}', 'ms C', 'NCR', 'Pgtap City', '${CLIENT}', '2025-01-01');
${as('s1')}
${as('s2')}
${begin('s1')}
SELECT fx.call('s1', 'SELECT public.master_sheet_set_link(''pair'', ''RID-N'', ''${DC}'', NULL)::text');
SELECT fx.send('s2', 'sk', 'SELECT public.master_sheet_set_link(''skip'', ''RID-N'', NULL, ''no site'')::text');
SELECT fx.wait_blocked('s2', 's1');
${commit('s1')}
SELECT fx.finish('s2', 'sk');
${assert(`${out('sk')} = 'P0001' AND ${detail('sk')} LIKE '%master_sheet_link_exists%'`, 'MP: the skip must be refused after the pair committed')}
${assert(`(SELECT count(*) FROM public.master_sheet_links WHERE sheet_row_id = 'RID-N') = 1 AND NOT EXISTS (SELECT 1 FROM public.master_sheet_links WHERE sheet_row_id = 'RID-N' AND detachment_id IS NULL)`, 'MP: exactly one link (the site), no skip')}`,
      expect: 'pass',
    },
    {
      name: 'MP2. skip racing pair on an unlinked row: the skip holds the row, the pair waits and is then refused; one skip, no site',
      setup,
      check: `${data}
INSERT INTO public.detachments (id, name, area, city, client_id, start_date) VALUES ('${DC}', 'ms C', 'NCR', 'Pgtap City', '${CLIENT}', '2025-01-01');
${as('s1')}
${as('s2')}
${begin('s1')}
SELECT fx.call('s1', 'SELECT public.master_sheet_set_link(''skip'', ''RID-N'', NULL, ''no site'')::text');
SELECT fx.send('s2', 'pr', 'SELECT public.master_sheet_set_link(''pair'', ''RID-N'', ''${DC}'', NULL)::text');
SELECT fx.wait_blocked('s2', 's1');
${commit('s1')}
SELECT fx.finish('s2', 'pr');
${assert(`${out('pr')} = 'P0001' AND ${detail('pr')} LIKE '%master_sheet_link_exists%'`, 'MP2: the pair must be refused after the skip committed')}
${assert(`(SELECT count(*) FROM public.master_sheet_links WHERE sheet_row_id = 'RID-N') = 1 AND NOT EXISTS (SELECT 1 FROM public.master_sheet_links WHERE sheet_row_id = 'RID-N' AND detachment_id IS NOT NULL)`, 'MP2: exactly one link (the skip), no site')}`,
      expect: 'pass',
    },
    {
      name: 'MR0. control: a bulk pair whose expected run is still the newest read succeeds',
      setup,
      check: `${data}
INSERT INTO public.detachments (id, name, area, city, client_id, start_date) VALUES ('${DC}', 'ms C', 'NCR', 'Pgtap City', '${CLIENT}', '2025-01-01');
${as('s1')}
SELECT fx.send('s1', 'pr', format('SELECT public.master_sheet_set_link(''pair'', ''RID-N'', ''${DC}'', NULL, %L)::text', '${run(1)}'));
SELECT fx.finish('s1', 'pr');
${assert(`${out('pr')} = 'ok'`, 'MR0: the pair must succeed while its read is the newest')}
${assert(`(SELECT count(*) FROM public.master_sheet_links WHERE sheet_row_id = 'RID-N' AND detachment_id = '${DC}') = 1`, 'MR0: the link exists')}`,
      expect: 'pass',
    },
    {
      name: 'MR. a bulk pair that waits for the detachment lock finds a newer successful read meanwhile: stale, no link',
      setup,
      check: `${data}
INSERT INTO public.detachments (id, name, area, city, client_id, start_date) VALUES ('${DC}', 'ms C', 'NCR', 'Pgtap City', '${CLIENT}', '2025-01-01');
${as('s1')}
${as('s2')}
${begin('s1')}
SELECT fx.call('s1', 'SELECT 1 FROM public.detachments WHERE id = ''${DC}'' FOR UPDATE');
SELECT fx.send('s2', 'pr', format('SELECT public.master_sheet_set_link(''pair'', ''RID-N'', ''${DC}'', NULL, %L)::text', '${run(1)}'));
SELECT fx.wait_blocked('s2', 's1');
${mkrun(5, U1, `now() + interval '2 seconds'`)}
${commit('s1')}
SELECT fx.finish('s2', 'pr');
${assert(`${out('pr')} = 'P0001' AND ${detail('pr')} LIKE '%master_sheet_run_stale%'`, 'MR: a read superseded during the wait must make the pair stale')}
${assert(`NOT EXISTS (SELECT 1 FROM public.master_sheet_links WHERE sheet_row_id = 'RID-N')`, 'MR: the stale pair must leave no link')}`,
      expect: 'pass',
    },
    {
      name: 'MI. a pair inside a REPEATABLE READ transaction is refused before anything is written',
      setup,
      check: `${data}
INSERT INTO public.detachments (id, name, area, city, client_id, start_date) VALUES ('${DC}', 'ms C', 'NCR', 'Pgtap City', '${CLIENT}', '2025-01-01');
${as('s1')}
SELECT fx.exec('s1', 'BEGIN ISOLATION LEVEL REPEATABLE READ');
SELECT fx.send('s1', 'pr', 'SELECT public.master_sheet_set_link(''pair'', ''RID-N'', ''${DC}'', NULL)::text');
SELECT fx.finish('s1', 'pr');
${assert(`${out('pr')} = 'P0001' AND ${detail('pr')} LIKE '%master_sheet_link_isolation%'`, 'MI: a repeatable-read caller must be refused')}
${assert(`NOT EXISTS (SELECT 1 FROM public.master_sheet_links WHERE sheet_row_id = 'RID-N')`, 'MI: no link is written')}`,
      expect: 'pass',
    },
    {
      name: 'MD. deadlock arm: a third session holds the link row that sorts second; the import blocks on it, an unpair of the other site blocks on the IMPORT; no deadlock, the apply wrote first',
      setup,
      check: `${mdData}
${as('s3')}
${as('imp')}
${as('un')}
${begin('s3')}
SELECT fx.call('s3', 'SELECT 1 FROM public.master_sheet_links WHERE id = ''${LK(2)}'' FOR UPDATE');
SELECT fx.send('imp', 'imp', ${applyBoth});
SELECT fx.wait_blocked('imp', 's3');
SELECT fx.send('un', 'un', ${unpairB});
SELECT fx.wait_blocked('un', 'imp');
${commit('s3')}
SELECT fx.finish('imp', 'imp');
SELECT fx.finish('un', 'un');
${assert(`${out('imp')} = 'ok'`, 'MD: the import must finish without a deadlock')}
${assert(`${out('un')} = 'ok'`, 'MD: the unpair must finish after the import, without a deadlock')}
${assert(`${days(DA)} = 5 AND ${days(DB)} = 6`, 'MD: the apply wrote both sites before the unpair ran')}
${assert(`(SELECT count(*) FROM public.master_sheet_import_log WHERE preview_id = '${PV3}') = 2`, 'MD: one log row per site')}
${assert(`NOT EXISTS (SELECT 1 FROM public.master_sheet_links WHERE detachment_id = '${DB}') AND EXISTS (SELECT 1 FROM public.master_sheet_links WHERE detachment_id = '${DA}')`, 'MD: only the unpaired site lost its link')}`,
      expect: 'pass',
    },
    {
      name: 'MU. the unpair wins: the import waits and is then stale; both sites, the log and the preview claim are untouched',
      setup,
      check: `${mdData}
${as('s1')}
${as('imp')}
${begin('s1')}
SELECT fx.call('s1', ${unpairB});
SELECT fx.send('imp', 'imp', ${applyBoth});
SELECT fx.wait_blocked('imp', 's1');
${commit('s1')}
SELECT fx.finish('imp', 'imp');
${assert(`${out('imp')} = 'P0001' AND ${detail('imp')} LIKE '%master_sheet_import_stale%'`, 'MU: the import must be stale after the unpair committed')}
${assert(`${days(DA)} IS NULL AND ${days(DB)} IS NULL`, 'MU: neither site may be written')}
${assert(`NOT EXISTS (SELECT 1 FROM public.master_sheet_import_log) AND (SELECT consumed_at IS NULL FROM public.master_sheet_import_previews WHERE id = '${PV3}')`, 'MU: no log row and the preview claim is rolled back')}
${assert(`(SELECT count(*) FROM public.master_sheet_links WHERE sheet_row_id = 'RID-A') = 1`, 'MU: only the unpaired link is gone')}`,
      expect: 'pass',
    },
    {
      name: 'R1. recovery started while an add_site transaction is open: it waits, then its index build fails loudly (23505) and nothing is kept',
      setup,
      check: `${recData}
${as('s1')}
${as('s2')}
${begin('s1')}
SELECT fx.call('s1', ${addSite('RID-B', DD)});
SELECT fx.send('s2', 'rec', ${q(recovery([LK(2)]))});
SELECT fx.wait_blocked('s2', 's1');
${commit('s1')}
SELECT fx.finish_all('s2', 'rec');
SELECT fx.exec('s2', 'ROLLBACK');
${assert(`${out('rec')} = '23505'`, 'R1: the index build must fail loudly on the row the add_site extended')}
${assert(`EXISTS (SELECT 1 FROM public.master_sheet_links WHERE id = '${LK(2)}') AND NOT ${indexExists}`, 'R1: the failed recovery kept nothing (the link is back, no index)')}
${assert(`NOT EXISTS (SELECT 1 FROM public.audit_log WHERE metadata ->> 'source' = 'recovery') AND (SELECT count(*) FROM public.master_sheet_links WHERE sheet_row_id = 'RID-B') = 2`, 'R1: no recovery audit row; the committed add_site stays')}`,
      expect: 'pass',
    },
    {
      name: 'R2. after recovery committed: an add_site fails 23505, the audit rows come from DELETE .. RETURNING, PR 1\'s one-link-per-row read holds',
      setup,
      check: `${recData}
${recovery([LK(2)])}
${as('s1')}
SELECT fx.send('s1', 'late', ${addSite('RID-A', DD)});
SELECT fx.finish('s1', 'late');
${assert(`${indexExists}`, 'R2: the post-commit check: the unique index exists')}
${assert(`${out('late')} = '23505'`, 'R2: a late add_site must fail with a unique violation')}
${assert(`(SELECT count(*) FROM public.master_sheet_links WHERE sheet_row_id = 'RID-A') = 1 AND NOT EXISTS (SELECT 1 FROM public.master_sheet_links WHERE id = '${LK(2)}')`, 'R2: the chosen extra link is gone, the other stays')}
${assert(`(SELECT count(*) FROM public.audit_log WHERE metadata ->> 'source' = 'recovery' AND actor_role = 'system' AND metadata ->> 'previousDetachmentId' = '${DB}' AND resource_id = 'RID-A') = 1 AND (SELECT count(*) FROM public.audit_log WHERE metadata ->> 'source' = 'recovery') = 1`, 'R2: exactly one audit row, for the link that was actually deleted')}
${assert(`(SELECT max(c) FROM (SELECT count(*) AS c FROM public.master_sheet_links GROUP BY sheet_row_id) x) <= 1`, 'R2: the PR 1 preview query sees at most one link per row')}`,
      expect: 'pass',
    },
    {
      name: 'R3. an add_site blocked behind the recovery lock fails 23505 after the recovery commits',
      setup,
      check: `${recData}
${as('s1')}
${as('s2')}
${begin('s1')}
SELECT fx.exec('s1', ${q(recoveryBody([LK(2)]))});
SELECT fx.send('s2', 'late', ${addSite('RID-B', DD)});
SELECT fx.wait_blocked('s2', 's1');
${commit('s1')}
SELECT fx.finish('s2', 'late');
${assert(`${out('late')} = '23505'`, 'R3: the add_site that waited behind the recovery must fail after it commits')}
${assert(`${indexExists} AND (SELECT count(*) FROM public.master_sheet_links WHERE sheet_row_id = 'RID-B') = 1`, 'R3: the index exists and the late site was not linked')}`,
      expect: 'pass',
    },
  ],
}
