// scripts/sql-arms/20270118120000-master-sheet-auto-pair-yields.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// #2808 proof for master_sheet_auto_pair (migration 20270118120000): the daily batch NEVER waits for anything while it holds a lock, so it can never be part of a
// deadlock cycle and never queues the staff writers behind it. Before it, the batch took LOCK TABLE detachments IN SHARE MODE and then WAITED for row locks (the
// candidate detachment FOR SHARE, link rows, the unique-index check behind an uncommitted link, the final runs lock): a staff writer holding one of those and
// then writing detachments (set_detachment_status, a rename, a manual link followed by a detachments write) closed a cycle and PostgreSQL could abort the STAFF side (40P01).
// One transaction cannot show that; each arm uses the dblink sessions of the gm-file-movement race kit.
// WORLD: the master sheet import-race world (spec 20261229100101) + two small helpers (fx.try_exec, fx.wait_sleeping). PAYLOAD: the migrations that define the function, in
// order (PR 1, PR 2, the auto pair, the hardening, the undo audit, this one). The sessions are the table owner (RLS is not modelled): the locks are what is proven.
// FIXED-FUNCTION arms run `ALTER FUNCTION .. SET lock_timeout = '30s'` first and give the batch session a statement deadline: a blocking wait then ends as 57014 at the
// deadline and FAILS the arm; the function's own 500 ms backstop can never turn a wait into a swallowed pass. Arms that exercise the retry loop (10 attempts x 0.5 s) get a deadline sized to it.
//   LA  s3 holds the contested detachment FOR UPDATE (set_detachment_status shape); the batch offers it (earlier sheet row) + a clean pair: it returns exactly the clean pair
//       without blocking; links and audit hold exactly that pair; s3's later UPDATE of detachments commits ok.
//   LB  CONTROL, the function as it was before this migration: the same schedule deadlocks (40P01), proves LA is not green by luck.
//   LC  s3 holds an uncommitted detachments UPDATE: the batch ends 55P03 on "detachments" after its retries, never queued; during its sleep a third session's UPDATE of
//       another detachment completes.
//   LD  s3 holds an uncommitted manual link (another sheet row, same detachment): 55P03 on master_sheet_links; in a retry sleep a third session gets ROW EXCLUSIVE on
//       detachments NOWAIT (the partial attempt released its SHARE); s3 then updates detachments and commits: no 40P01.
//   LE  s3 holds an uncommitted run insert: the batch ends 55P03 on master_sheet_runs up front; no link and no audit row written.
//   LF  s3 holds ACCESS EXCLUSIVE on the blocks table: 55P03 on master_sheet_auto_pair_blocks, no SHARE held while it waits.
//   LG  per-pair NOWAITs: s3 holds a pair's advisory key, s4 holds the link row of a linked namesake; the batch (those two + one clean pair) returns exactly the clean pair.
//   LH  (R1-B1) s3 holds profiles EXCLUSIVE (the foreign-key parent of a link insert): 55P03 on public.profiles up front, no detachments lock held while it sleeps, nothing written.
//   LI  (R1-B1) s3 holds auth.users EXCLUSIVE (audit_log.actor_id parent; the arm adds that foreign key, the world lacks it): the call ends ONCE at the 500 ms backstop, nothing written.
//   LJ  (R1-B1) a test trigger makes each link insert wait on a table s3 holds (an unreserved parent): the timeout is NOT swallowed per pair, the call ends once (the trigger bumps a sequence before it waits: exactly one bump, not a clock bound), nothing written.
import fs from 'node:fs'
import race from './20261108120000-gm-file-movement-race.mjs'
import ms from './20261229100101-master-sheet-import-race.mjs'
import { assert } from './lib/kit.mjs'

const mig = (f) => fs.readFileSync(`supabase/migrations/${f}`, 'utf8')
const base = `${mig('20261229100100_master_sheet_check.sql')}
BEGIN;\n${mig('20270101120000_master_sheet_multi_site_links.sql')}\nCOMMIT;
BEGIN;\n${mig('20270112100100_master_sheet_auto_pair.sql')}\nCOMMIT;
BEGIN;\n${mig('20270113110000_master_sheet_pair_hardening.sql')}\nCOMMIT;
BEGIN;\n${mig('20270116100400_master_sheet_pair_undo_audit.sql')}\nCOMMIT;`
const payload = `${base}\nBEGIN;\n${mig('20270118120000_master_sheet_auto_pair_yields.sql')}\nCOMMIT;`

const CLIENT = 'c8c8c8c8-0000-4000-8000-000000000001'
const U1 = 'a9a9a9a9-0000-4000-8000-0000000000a1'
const D = (n) => `d9d9d9d9-0000-4000-8000-00000000010${n}`
const [DX, DM, DY, DZ, DN1, DN2] = [1, 2, 3, 4, 5, 6].map(D)
const RUN = 'e9e9e9e9-0000-4000-8000-0000000000a1'
const CLAIMS = JSON.stringify({ sub: U1, role: 'authenticated' })

const helpers = `
-- Run a statement on a dblink session and say how it ended: 'ok' or the SQLSTATE (dblink_exec, so a LOCK TABLE works).
CREATE FUNCTION fx.try_exec(p_label text, p_sql text) RETURNS text LANGUAGE plpgsql AS $f$
BEGIN PERFORM dblink_exec(p_label, p_sql); RETURN 'ok'; EXCEPTION WHEN OTHERS THEN RETURN SQLSTATE; END $f$;
-- Wait (bounded) until p_label's backend is inside pg_sleep: it is between two attempts and holds nothing. A batch that never sleeps means the race did not happen.
CREATE FUNCTION fx.wait_sleeping(p_label text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int;
BEGIN
  FOR i IN 1..400 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'gfm_' || p_label AND a.wait_event = 'PgSleep') THEN RETURN; END IF;
    PERFORM pg_sleep(0.02);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: % never slept between attempts', p_label;
END $f$;
`
const setup = `${ms.arms[0].setup}\n${helpers}`

// RUN is the newest successful read. RID-A / RID-B / RID-C are eligible, unlinked live rows (they sort in that order); DN1 'ls n' is linked to RID-L and
// DN2 'ls n (Annex)' is its unlinked namesake (the batch must lock DN1's link row before it may pair DN2).
const data = `INSERT INTO public.detachments (id, name, area, city, client_id, start_date) VALUES
  ('${DX}', 'ls x', 'NCR', 'Pgtap City', '${CLIENT}', '2025-01-01'), ('${DM}', 'ls m', 'NCR', 'Pgtap City', '${CLIENT}', '2025-01-01'),
  ('${DY}', 'ls y', 'NCR', 'Pgtap City', '${CLIENT}', '2025-01-01'), ('${DZ}', 'ls z', 'NCR', 'Pgtap City', '${CLIENT}', '2025-01-01'),
  ('${DN1}', 'ls n', 'NCR', 'Pgtap City', '${CLIENT}', '2025-01-01'), ('${DN2}', 'ls n (Annex)', 'NCR', 'Pgtap City', '${CLIENT}', '2025-01-01');
INSERT INTO public.master_sheet_runs (id, kind, trigger, triggered_by, outcome, started_at, finished_at)
  VALUES ('${RUN}', 'read', 'import', '${U1}', 'ok', now(), now());
INSERT INTO public.master_sheet_rows (run_id, row_number, sheet_row_id, is_live, name, data) VALUES
  ('${RUN}', 10, 'RID-A', true, 'Site A', '{"name":"Site A","status":"operational","isLive":true,"batch":16,"specs":{}}'),
  ('${RUN}', 11, 'RID-B', true, 'Site B', '{"name":"Site B","status":"operational","isLive":true,"batch":16,"specs":{}}'),
  ('${RUN}', 12, 'RID-C', true, 'Site C', '{"name":"Site C","status":"operational","isLive":true,"batch":16,"specs":{}}');
INSERT INTO public.master_sheet_links (sheet_row_id, detachment_id, paired_by) VALUES ('RID-L', '${DN1}', '${U1}');`
// the backstop in the function is 500 ms; the fixed-function arms widen it so a real wait is a 57014 at the session deadline, not a swallowed skip
const widen = `ALTER FUNCTION public.master_sheet_auto_pair(uuid, jsonb) SET lock_timeout = '30s';`

const pairSql = (pairs) => `format('SELECT public.master_sheet_auto_pair(%L, %L::jsonb)::text', '${RUN}',
  '${JSON.stringify(pairs.map(([s, d, n]) => ({ sheet_row_id: s, detachment_id: d, detachment_name: n }))).replace(/'/g, "''")}')`
const as = (l, deadline) => `SELECT fx.conn('${l}', '${CLAIMS}');${deadline ? `\nSELECT fx.exec('${l}', 'SET statement_timeout = ${deadline}');` : ''}`
const out = (s) => `(SELECT outcome FROM fx.out WHERE step = '${s}')`
const detail = (s) => `(SELECT detail FROM fx.out WHERE step = '${s}')`
const ms_ = (s) => `(SELECT ms FROM fx.out WHERE step = '${s}')`
const A = ['RID-A', DX, 'ls x']
const B_M = ['RID-B', DM, 'ls m']
const autoLinks = `(SELECT coalesce(jsonb_agg(jsonb_build_array(l.sheet_row_id, l.detachment_id) ORDER BY l.sheet_row_id), '[]'::jsonb) FROM public.master_sheet_links l WHERE l.auto_paired)`
const auditPairs = `(SELECT coalesce(jsonb_agg(a.metadata -> 'pairs'), '[]'::jsonb) FROM public.audit_log a WHERE a.action = 'detachment.master_sheet.auto_pair')`
const pairJson = (s, d) => `'{"sheetRowId":"${s}","detachmentId":"${d}"}'::jsonb`
const noAudit = `NOT EXISTS (SELECT 1 FROM public.audit_log a WHERE a.action = 'detachment.master_sheet.auto_pair')`
// a third session that ends a retry sleep early would make a probe vacuous: the probe runs only while the batch sleeps, and the batch must still be running after it
const probe = (l, sql) => `SELECT fx.exec('${l}', 'BEGIN');
SELECT fx.wait_sleeping('ap');
CREATE TEMP TABLE probe_out AS SELECT '${l}'::text AS k, fx.try_exec('${l}', $p$${sql}$p$) AS v;
SELECT fx.exec('${l}', 'ROLLBACK');`

export default {
  fixture: race.fixture,
  template: race.template,
  payload,
  arms: [
    {
      name: 'LA. a contested detachment (row locked by a staff writer) is skipped, the clean pair is written, nothing blocks, the writer then commits',
      setup,
      check: `${data}
${widen}
${as('s3', 5000)}
${as('ap', 5000)}
SELECT fx.exec('s3', 'BEGIN');
SELECT fx.call('s3', 'SELECT 1::text FROM public.detachments WHERE id = ''${DX}'' FOR UPDATE');
SELECT fx.send('ap', 'ap', ${pairSql([A, B_M])});
SELECT fx.finish('ap', 'ap');
SELECT fx.exec('s3', 'UPDATE public.detachments SET ojt_days = 7 WHERE id = ''${DX}''');
SELECT fx.exec('s3', 'COMMIT');
${assert(`${out('ap')} = 'ok'`, 'LA: the batch must finish without blocking or a deadlock')}
${assert(`${detail('ap')}::jsonb = '[{"sheet_row_id":"RID-B","detachment_id":"${DM}"}]'::jsonb`, 'LA: the batch must return exactly the clean pair')}
${assert(`${autoLinks} = '[["RID-B","${DM}"]]'::jsonb`, 'LA: only the clean pair is linked')}
${assert(`${auditPairs} = jsonb_build_array(jsonb_build_array(${pairJson('RID-B', DM)}))`, 'LA: the audit holds exactly the clean pair')}
${assert(`(SELECT ojt_days FROM public.detachments WHERE id = '${DX}') = 7`, 'LA: the staff writer committed its update')}`,
      expect: 'pass',
    },
    {
      name: 'LB. control, before this migration: the same schedule deadlocks (40P01): the batch waits on the writer while holding the detachments table lock',
      setup,
      payload: base,
      check: `${data}
${as('s3')}
${as('ap')}
SELECT fx.exec('s3', 'BEGIN');
SELECT fx.call('s3', 'SELECT 1::text FROM public.detachments WHERE id = ''${DX}'' FOR UPDATE');
SELECT fx.send('ap', 'ap', ${pairSql([A, B_M])});
SELECT fx.wait_blocked('ap', 's3');
SELECT fx.send('s3', 's3u', 'UPDATE public.detachments SET ojt_days = 7 WHERE id = ''${DX}''');
SELECT fx.settle_deadlock('ap', 'ap', 's3', 's3u');
${assert(`${out('ap')} = '40P01' OR ${out('s3u')} = '40P01'`, 'LB: one session must be aborted as the deadlock victim')}`,
      expect: 'pass',
    },
    {
      name: 'LC. a staff UPDATE of detachments is uncommitted: the batch retries, ends 55P03 on detachments and never queues another writer',
      setup,
      check: `${data}
${widen}
${as('s3', 5000)}
${as('s4', 3000)}
${as('ap', 9000)}
SELECT fx.exec('s3', 'BEGIN');
SELECT fx.exec('s3', 'UPDATE public.detachments SET ojt_days = 3 WHERE id = ''${DY}''');
SELECT fx.send('ap', 'ap', ${pairSql([A, B_M])});
SELECT fx.wait_sleeping('ap');
SELECT fx.exec('s4', 'UPDATE public.detachments SET ojt_days = 4 WHERE id = ''${DZ}''');
SELECT fx.finish('ap', 'ap');
SELECT fx.exec('s3', 'COMMIT');
${assert(`${out('ap')} = '55P03' AND ${detail('ap')} LIKE '%public.detachments%'`, 'LC: the batch must end 55P03 on detachments')}
${assert(`${ms_('ap')} >= 4000`, 'LC: the batch must use its retry budget before it yields')}
${assert(`(SELECT ojt_days FROM public.detachments WHERE id = '${DZ}') = 4 AND (SELECT ojt_days FROM public.detachments WHERE id = '${DY}') = 3`, 'LC: both staff writes committed')}
${assert(`${autoLinks} = '[]'::jsonb AND ${noAudit}`, 'LC: nothing written by the yielded batch')}`,
      expect: 'pass',
    },
    {
      name: 'LD. a manual link on the same detachment is uncommitted: 55P03 on master_sheet_links, no table lock kept while it sleeps, the writer then finishes without a deadlock',
      setup,
      check: `${data}
${widen}
${as('s3', 5000)}
${as('s4', 3000)}
${as('ap', 9000)}
SELECT fx.exec('s3', 'BEGIN');
SELECT fx.exec('s3', 'INSERT INTO public.master_sheet_links (sheet_row_id, detachment_id, paired_by) VALUES (''RID-Z'', ''${DX}'', ''${U1}'')');
SELECT fx.send('ap', 'ap', ${pairSql([A, B_M])});
${probe('s4', 'LOCK TABLE public.detachments IN ROW EXCLUSIVE MODE NOWAIT')}
SELECT fx.finish('ap', 'ap');
SELECT fx.exec('s3', 'UPDATE public.detachments SET ojt_days = 7 WHERE id = ''${DX}''');
SELECT fx.exec('s3', 'COMMIT');
${assert(`(SELECT v FROM probe_out WHERE k = 's4') = 'ok'`, 'LD: a partly successful attempt must release the detachments lock before it sleeps')}
${assert(`${out('ap')} = '55P03' AND ${detail('ap')} LIKE '%master_sheet_links%'`, 'LD: the batch must end 55P03 on master_sheet_links')}
${assert(`${autoLinks} = '[]'::jsonb AND ${noAudit}`, 'LD: nothing written by the yielded batch')}
${assert(`(SELECT ojt_days FROM public.detachments WHERE id = '${DX}') = 7`, 'LD: the writer committed its update')}`,
      expect: 'pass',
    },
    {
      name: 'LE. a run insert is uncommitted: the runs lock is reserved up front, the batch ends 55P03 on master_sheet_runs and nothing is written',
      setup,
      check: `${data}
${widen}
${as('s3', 5000)}
${as('ap', 9000)}
SELECT fx.exec('s3', 'BEGIN');
SELECT fx.exec('s3', 'INSERT INTO public.master_sheet_runs (trigger, triggered_by, kind, outcome) VALUES (''import'', ''${U1}'', ''read'', ''running'')');
SELECT fx.send('ap', 'ap', ${pairSql([A, B_M])});
SELECT fx.finish('ap', 'ap');
SELECT fx.exec('s3', 'ROLLBACK');
${assert(`${out('ap')} = '55P03' AND ${detail('ap')} LIKE '%master_sheet_runs%'`, 'LE: the batch must end 55P03 on master_sheet_runs')}
${assert(`${autoLinks} = '[]'::jsonb AND ${noAudit}`, 'LE: no link and no audit row may be written')}`,
      expect: 'pass',
    },
    {
      name: 'LF. the blocks table is ACCESS EXCLUSIVE locked: the batch ends 55P03 on master_sheet_auto_pair_blocks and holds no detachments lock while it waits',
      setup,
      check: `${data}
${widen}
${as('s3', 5000)}
${as('s4', 3000)}
${as('ap', 9000)}
SELECT fx.exec('s3', 'BEGIN');
SELECT fx.exec('s3', 'LOCK TABLE public.master_sheet_auto_pair_blocks IN ACCESS EXCLUSIVE MODE');
SELECT fx.send('ap', 'ap', ${pairSql([A, B_M])});
${probe('s4', 'LOCK TABLE public.detachments IN ROW EXCLUSIVE MODE NOWAIT')}
SELECT fx.finish('ap', 'ap');
SELECT fx.exec('s3', 'COMMIT');
${assert(`(SELECT v FROM probe_out WHERE k = 's4') = 'ok'`, 'LF: the batch must hold no detachments lock between attempts')}
${assert(`${out('ap')} = '55P03' AND ${detail('ap')} LIKE '%master_sheet_auto_pair_blocks%'`, 'LF: the batch must end 55P03 on the blocks table')}
${assert(`${autoLinks} = '[]'::jsonb AND ${noAudit}`, 'LF: nothing written by the yielded batch')}`,
      expect: 'pass',
    },
    {
      name: 'LG. one pair is contested by an advisory key, one by a locked namesake link: both are skipped without waiting, the clean pair is written, the holders finish',
      setup,
      check: `${data}
${widen}
${as('s3', 5000)}
${as('s4', 5000)}
${as('ap', 5000)}
SELECT fx.exec('s3', 'BEGIN');
SELECT fx.call('s3', 'SELECT ''ok'' FROM (SELECT pg_advisory_xact_lock(hashtextextended(''master_sheet_link|RID-A'', 0))) k');
SELECT fx.exec('s4', 'BEGIN');
SELECT fx.call('s4', 'SELECT ''ok'' FROM public.master_sheet_links WHERE sheet_row_id = ''RID-L'' FOR UPDATE');
SELECT fx.send('ap', 'ap', ${pairSql([A, ['RID-B', DN2, 'ls n (Annex)'], ['RID-C', DM, 'ls m']])});
SELECT fx.finish('ap', 'ap');
SELECT fx.exec('s3', 'INSERT INTO public.master_sheet_links (sheet_row_id, detachment_id, paired_by) VALUES (''RID-A'', ''${DX}'', ''${U1}'')');
SELECT fx.exec('s3', 'COMMIT');
SELECT fx.exec('s4', 'DELETE FROM public.master_sheet_links WHERE sheet_row_id = ''RID-L''');
SELECT fx.exec('s4', 'COMMIT');
${assert(`${out('ap')} = 'ok'`, 'LG: the batch must finish without blocking')}
${assert(`${detail('ap')}::jsonb = '[{"sheet_row_id":"RID-C","detachment_id":"${DM}"}]'::jsonb`, 'LG: the batch must return exactly the clean pair')}
${assert(`${autoLinks} = '[["RID-C","${DM}"]]'::jsonb`, 'LG: only the clean pair is auto linked')}
${assert(`EXISTS (SELECT 1 FROM public.master_sheet_links WHERE sheet_row_id = 'RID-A' AND detachment_id = '${DX}' AND NOT auto_paired) AND NOT EXISTS (SELECT 1 FROM public.master_sheet_links WHERE sheet_row_id = 'RID-L')`, 'LG: the holders finished their own writes')}`,
      expect: 'pass',
    },
    {
      name: 'LH. profiles (the foreign-key parent of a link insert) is EXCLUSIVE locked: 55P03 on public.profiles up front, no detachments lock while it sleeps, nothing written',
      setup,
      check: `${data}
${widen}
${as('s3', 5000)}
${as('s4', 3000)}
${as('ap', 9000)}
SELECT fx.exec('s3', 'BEGIN');
SELECT fx.exec('s3', 'LOCK TABLE public.profiles IN EXCLUSIVE MODE');
SELECT fx.send('ap', 'ap', ${pairSql([A, B_M])});
${probe('s4', 'LOCK TABLE public.detachments IN ROW EXCLUSIVE MODE NOWAIT')}
SELECT fx.finish('ap', 'ap');
SELECT fx.exec('s3', 'COMMIT');
${assert(`(SELECT v FROM probe_out WHERE k = 's4') = 'ok'`, 'LH: the batch must hold no detachments lock between attempts')}
${assert(`${out('ap')} = '55P03' AND ${detail('ap')} LIKE '%public.profiles%'`, 'LH: the batch must end 55P03 on profiles')}
${assert(`${autoLinks} = '[]'::jsonb AND ${noAudit}`, 'LH: nothing written by the yielded batch')}`,
      expect: 'pass',
    },
    {
      name: 'LI. auth.users (the audit insert parent) is EXCLUSIVE locked: the call ends once at the lock-timeout backstop and writes nothing',
      setup,
      check: `${data}
ALTER TABLE public.audit_log ADD CONSTRAINT audit_log_actor_fk FOREIGN KEY (actor_id) REFERENCES auth.users(id);
${as('s3', 5000)}
${as('ap', 9000)}
SELECT fx.exec('s3', 'BEGIN');
SELECT fx.exec('s3', 'LOCK TABLE auth.users IN EXCLUSIVE MODE');
SELECT fx.send('ap', 'ap', ${pairSql([A, B_M])});
SELECT fx.finish('ap', 'ap');
SELECT fx.exec('s3', 'ROLLBACK');
${assert(`${out('ap')} = '55P03' AND ${detail('ap')} LIKE '%lock timeout%'`, 'LI: the call must end with the lock timeout')}
${assert(`${ms_('ap')} < 2500`, 'LI: the call must end once, not wait again per pair or per attempt')}
${assert(`${autoLinks} = '[]'::jsonb AND ${noAudit}`, 'LI: nothing written')}`,
      expect: 'pass',
    },
    {
      name: 'LJ. a link insert waits on a table nobody reserved: the lock timeout ends the whole call once, it is not swallowed pair after pair',
      setup,
      check: `${data}
CREATE TABLE public.fx_gate (x int);
CREATE SEQUENCE public.fx_gate_seq;
CREATE FUNCTION public.fx_gate_trg() RETURNS trigger LANGUAGE plpgsql AS $g$ BEGIN PERFORM nextval('public.fx_gate_seq'); LOCK TABLE public.fx_gate IN ACCESS SHARE MODE; RETURN NEW; END $g$;
CREATE TRIGGER fx_gate BEFORE INSERT ON public.master_sheet_links FOR EACH ROW EXECUTE FUNCTION public.fx_gate_trg();
${as('s3', 5000)}
${as('ap', 9000)}
SELECT fx.exec('s3', 'BEGIN');
SELECT fx.exec('s3', 'LOCK TABLE public.fx_gate IN ACCESS EXCLUSIVE MODE');
SELECT fx.send('ap', 'ap', ${pairSql([A, B_M])});
SELECT fx.finish('ap', 'ap');
SELECT fx.exec('s3', 'ROLLBACK');
${assert(`${out('ap')} = '55P03' AND ${detail('ap')} LIKE '%lock timeout%'`, 'LJ: the lock timeout must end the call')}
${assert(`(SELECT is_called AND last_value = 1 FROM public.fx_gate_seq)`, 'LJ: the trigger must have run exactly once (a sequence survives rollback), so the timeout was not swallowed and retried')}
${assert(`${autoLinks} = '[]'::jsonb AND ${noAudit}`, 'LJ: nothing written')}`,
      expect: 'pass',
    },
  ],
}
