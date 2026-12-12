// scripts/sql-arms/20270116100400-master-sheet-import-lock-order.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// #2807 lock-order proof for apply_master_sheet_import vs master_sheet_auto_pair (migration 20270116100400). Before it, the daily batch held the detachments table
// in SHARE mode and then waited for the link row of a linked namesake, while an import that had locked that link row waited for ROW EXCLUSIVE on detachments
// (its detachment UPDATE): a cycle, one of the two aborted with 40P01. The import now takes LOCK TABLE public.detachments IN ROW EXCLUSIVE MODE first, so it
// waits behind a running batch (and the batch behind a running import) while holding nothing. One transaction cannot show that; this spec uses two sessions
// plus a third that pauses the import after its link lock.
// WORLD: the master sheet import-race world (spec 20261229100101: gm-file-movement race kit + the master sheet tables), PAYLOAD: the migrations that define the
// functions, in order (PR 1, PR 2, the auto pair, the hardening, this one). The sessions are the table owner (RLS is not modelled): the locks are what is proven.
//   LA  s3 holds the detachment row the import will update; the import starts, locks its link row and waits on s3; the batch (a pair whose namesake is that
//       linked detachment) starts: it blocks on the IMPORT (the table lock). s3 commits: both finish ok, the import wrote, the pair is written.
//   LB  CONTROL: the same sequence on the functions as they were before this migration (no migration 20270116100400): the batch holds SHARE and waits for the
//       link row, the import waits for the table lock, and PostgreSQL aborts one of them with 40P01. Proves LA is not green by luck.
import fs from 'node:fs'
import race from './20261108120000-gm-file-movement-race.mjs'
import ms from './20261229100101-master-sheet-import-race.mjs'
import { assert } from './lib/kit.mjs'

const mig = (f) => fs.readFileSync(`supabase/migrations/${f}`, 'utf8')
const base = `${mig('20261229100100_master_sheet_check.sql')}
BEGIN;\n${mig('20270101120000_master_sheet_multi_site_links.sql')}\nCOMMIT;
BEGIN;\n${mig('20270112100100_master_sheet_auto_pair.sql')}\nCOMMIT;
BEGIN;\n${mig('20270113110000_master_sheet_pair_hardening.sql')}\nCOMMIT;`
const payload = `${base}\nBEGIN;\n${mig('20270116100400_master_sheet_pair_undo_audit.sql')}\nCOMMIT;`

const CLIENT = 'c8c8c8c8-0000-4000-8000-000000000001'
const U1 = 'a9a9a9a9-0000-4000-8000-0000000000a1'
const DA = 'd9d9d9d9-0000-4000-8000-000000000001'
const DX = 'd9d9d9d9-0000-4000-8000-000000000005'
const PV = 'e9e9e9e9-0000-4000-8000-0000000000b1'
const run = (n) => `e9e9e9e9-0000-4000-8000-0000000000a${n}`
const CLAIMS = JSON.stringify({ sub: U1, role: 'authenticated' })

// run(1) is the newest successful read (the import's fresh read and the batch's run); RID-A is linked to DA, RID-N is an unlinked live row.
// DX is "ms A (Annex)": its normalised name equals DA's, so the batch must lock DA's link row (a linked namesake) before it may pair RID-N -> DX.
const rows = (r) => `INSERT INTO public.master_sheet_rows (run_id, row_number, sheet_row_id, is_live, name, data) VALUES
  ('${r}', 10, 'RID-A', true, 'Site A', '{"name":"Site A","status":"operational","isLive":true,"batch":16,"specs":{}}'),
  ('${r}', 12, 'RID-N', true, 'Site N', '{"name":"Site N","status":"operational","isLive":true,"batch":16,"specs":{}}');`
const mkrun = (n, started) => `INSERT INTO public.master_sheet_runs (id, kind, trigger, triggered_by, outcome, started_at, finished_at)
  VALUES ('${run(n)}', 'read', 'import', '${U1}', 'ok', ${started}, now()); ${rows(run(n))}`
const data = `INSERT INTO public.detachments (id, name, area, city, client_id, start_date) VALUES
  ('${DA}', 'ms A', 'NCR', 'Pgtap City', '${CLIENT}', '2025-01-01'), ('${DX}', 'ms A (Annex)', 'NCR', 'Pgtap City', '${CLIENT}', '2025-01-01');
${mkrun(0, `now() - interval '10 minutes'`)}
INSERT INTO public.master_sheet_import_previews (id, run_id, created_by, items) VALUES ('${PV}', '${run(0)}', '${U1}', jsonb_build_array(
  jsonb_build_object('sheet_row_id','RID-A','detachment_id','${DA}','field','ojt_days','old',null,'new',5,'group',null)));
${mkrun(1, `now() + interval '1 second'`)}
INSERT INTO public.master_sheet_links (sheet_row_id, detachment_id, paired_by) VALUES ('RID-A', '${DA}', '${U1}');`
const applySql = `format('SELECT public.apply_master_sheet_import(%L, %L, %L::jsonb)::text', '${PV}', '${run(1)}', '[{"sheet_row_id":"RID-A","fields":["ojt_days"]}]')`
const pairSql = `format('SELECT public.master_sheet_auto_pair(%L, %L::jsonb)::text', '${run(1)}', '[{"sheet_row_id":"RID-N","detachment_id":"${DX}","detachment_name":"ms A (Annex)"}]')`
const as = (l) => `SELECT fx.conn('${l}', '${CLAIMS}');`
const out = (s) => `(SELECT outcome FROM fx.out WHERE step = '${s}')`
const sequence = `${data}
${as('s3')}
${as('imp')}
${as('ap')}
SELECT fx.exec('s3', 'BEGIN');
SELECT fx.call('s3', 'SELECT 1 FROM public.detachments WHERE id = ''${DA}'' FOR UPDATE');
SELECT fx.send('imp', 'imp', ${applySql});
SELECT fx.wait_blocked('imp', 's3');
SELECT fx.send('ap', 'ap', ${pairSql});
SELECT fx.wait_blocked('ap', 'imp');
SELECT fx.exec('s3', 'COMMIT');`

export default {
  fixture: race.fixture,
  template: race.template,
  payload,
  arms: [
    {
      name: 'LA. import paused after its link lock, a batch with a linked namesake starts: the batch waits on the import, no deadlock, both finish',
      setup: ms.arms[0].setup,
      check: `${sequence}
SELECT fx.finish('imp', 'imp');
SELECT fx.finish('ap', 'ap');
${assert(`${out('imp')} = 'ok'`, 'LA: the import must finish without a deadlock')}
${assert(`${out('ap')} = 'ok'`, 'LA: the batch must finish without a deadlock')}
${assert(`(SELECT ojt_days FROM public.detachments WHERE id = '${DA}') = 5`, 'LA: the import wrote')}
${assert(`EXISTS (SELECT 1 FROM public.master_sheet_links WHERE sheet_row_id = 'RID-N' AND detachment_id = '${DX}' AND auto_paired)`, 'LA: the batch wrote its pair after the import')}`,
      expect: 'pass',
    },
    {
      name: 'LB. control, before this migration: the same sequence deadlocks (40P01) and one of the two is aborted',
      setup: ms.arms[0].setup,
      payload: base,
      check: `${sequence}
SELECT fx.finish('imp', 'imp');
SELECT fx.finish('ap', 'ap');
${assert(`${out('imp')} = '40P01' OR ${out('ap')} = '40P01'`, 'LB: one session must be aborted as the deadlock victim')}`,
      expect: 'pass',
    },
  ],
}
