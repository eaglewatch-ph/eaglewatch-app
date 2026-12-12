// scripts/sql-arms/20270104100000-master-sheet-check-claim-publish-race.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// Plan C3 race proof for claim_master_sheet_check / publish_master_sheet_check (migration 20270104100000). The functional proof is the pgTAP
// file for the migration; this spec holds what one transaction cannot show: a publish of a run and a takeover (abandon) of the SAME run
// in two sessions. Both RPCs take pg_advisory_xact_lock(hashtext('master_sheet_check')) first and lock the run row, so exactly one wins.
// WORLD: the gm-file-movement race world (dblink helpers fx.conn / fx.send / fx.wait_blocked / fx.finish) plus the few tables the master sheet
// code reads and this world lacks. PAYLOAD: PR 1's migration, PR 2's, then this one. The sessions are the table owner (RLS is not modelled):
// the locks and the functions' own decisions are what is proven. Every wait is "until blocked", never a sleep that hopes.
//   CA  the publish holds the lock first (the run is still inside its claim, its read finished: outcome 'ok', as the publish now requires): the takeover waits, then finds the run published: it is NOT
//       abandoned, keeps its 'ok' outcome and no error, and the takeover starts a fresh claim.
//   CB  the takeover (claim after the 6-minute mark) commits first: the late publish waits, then is refused (claim_expired): the differences
//       table is exactly as it was, and the run stays abandoned.
//   CC  the read worker's finishing write (outcome 'running' -> 'ok') is in flight when the takeover starts: the takeover waits on the run row, then
//       finds the read finished: it keeps its 'ok' outcome AND its saved rows (a takeover that deleted the rows before locking the run left an 'ok' read with none).
//   CD  a row batch of the read is in flight (uncommitted) when the takeover starts: the takeover waits for the batch, then deletes its rows (a batch the
//       takeover's delete could not see would stay until the 30-day prune).
//   CE  prune / fail run in a REPEATABLE READ transaction are refused (their row delete would share the update's stale snapshot and miss a batch that committed during the wait).
import fs from 'node:fs'
import race from './20261108120000-gm-file-movement-race.mjs'
import { assert } from './lib/kit.mjs'

const pr1 = fs.readFileSync('supabase/migrations/20261229100100_master_sheet_check.sql', 'utf8')
const pr2 = fs.readFileSync('supabase/migrations/20270101120000_master_sheet_multi_site_links.sql', 'utf8')
const pr3 = fs.readFileSync('supabase/migrations/20270104100000_master_sheet_daily_check.sql', 'utf8')
const payload = `${pr1}\nBEGIN;\n${pr2}\nCOMMIT;\nBEGIN;\n${pr3}\nCOMMIT;`
const RUN = 'e9e9e9e9-0000-4000-8000-0000000000a1'
const OLD = 'e9e9e9e9-0000-4000-8000-0000000000a2'   // the run of an earlier published check, owner of the seeded open difference

const world = `
CREATE TABLE IF NOT EXISTS public.profiles (id uuid PRIMARY KEY, status text NOT NULL, roles text[] NOT NULL, admin_classifications text[] NOT NULL DEFAULT '{}');
CREATE TABLE IF NOT EXISTS public.admin_section_restrictions (classification text, section_key text, restricted_action text);
CREATE TABLE IF NOT EXISTS public.payroll_batches (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), batch_number int, active boolean NOT NULL DEFAULT true);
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
`

// clock_timestamp(), not now(): the setup transaction's now() is fixed, the age of the run must be real wall-clock age at the moment each RPC reads it.
const mkrun = (id, age) => `INSERT INTO public.master_sheet_runs (id, kind, trigger, outcome, check_outcome, started_at)
  VALUES ('${id}', 'check', 'cron', 'ok', 'running', clock_timestamp() - interval '${age}');`
// an earlier published check left one open difference; a late publish that wrongly went through would resolve it and add RID-NEW
const seedDiff = `INSERT INTO public.master_sheet_runs (id, kind, trigger, outcome, check_outcome, started_at, published_at)
  VALUES ('${OLD}', 'check', 'cron', 'ok', 'ok', clock_timestamp() - interval '1 day', clock_timestamp() - interval '1 day');
INSERT INTO public.master_sheet_differences (sheet_row_id, kind, field, sheet_value, app_value, first_seen_run, last_seen_run)
  VALUES ('RID-OLD', 'headcount', 'ds', '5', '4', '${OLD}', '${OLD}');`
const diffs = `'[{"sheet_row_id":"RID-NEW","detachment_id":null,"kind":"headcount","field":"ds","sheet_value":"7","app_value":"6","contributors":null}]'`
const publish = `format('SELECT public.publish_master_sheet_check(%L, %L::jsonb)::text', '${RUN}', ${diffs})`
const claim = `'SELECT public.claim_master_sheet_check(''cron'', NULL)::text'`

const as = (l) => `SELECT fx.conn('${l}', NULL);`
const begin = (l) => `SELECT fx.exec('${l}', 'BEGIN');`
const commit = (l) => `SELECT fx.exec('${l}', 'COMMIT');`
const out = (s) => `(SELECT outcome FROM fx.out WHERE step = '${s}')`
const detail = (s) => `(SELECT detail FROM fx.out WHERE step = '${s}')`
const openDiff = (rid) => `(SELECT count(*) FROM public.master_sheet_differences WHERE sheet_row_id = '${rid}' AND resolved_at IS NULL)`

export default {
  fixture: race.fixture,
  template: race.template,
  payload,
  arms: [
    {
      name: 'CA. the publish holds the lock first: the takeover waits, then finds the run published (not abandoned) and starts a fresh claim',
      setup: world,
      // 5 min 56 s old: inside the claim when the publish reads it, past the 6-minute mark (6 min 0.5 s) when the takeover reads it after the pause
      check: `${seedDiff}
${mkrun(RUN, '5 minutes 56 seconds')}
${as('s1')}
${as('s2')}
${begin('s1')}
SELECT fx.call('s1', ${publish});
SELECT pg_sleep(4.5);
SELECT fx.send('s2', 'cl', ${claim});
SELECT fx.wait_blocked('s2', 's1');
${commit('s1')}
SELECT fx.finish('s2', 'cl');
${assert(`${out('cl')} = 'ok'`, 'CA: the takeover must run after the publish commits')}
${assert(`(SELECT check_outcome FROM public.master_sheet_runs WHERE id = '${RUN}') = 'ok' AND (SELECT error_kind IS NULL FROM public.master_sheet_runs WHERE id = '${RUN}') AND (SELECT published_at IS NOT NULL FROM public.master_sheet_runs WHERE id = '${RUN}')`, 'CA: a publish that held the lock first must leave the run published; an interleave that abandoned a just-published run would leave it failed / abandoned')}
${assert(`${detail('cl')} IS NOT NULL AND ${detail('cl')} <> '${RUN}'`, 'CA: with nothing left running the takeover must start a fresh claim (a new id), not return NULL and not reuse the published run')}
${assert(`${openDiff('RID-NEW')} = 1 AND ${openDiff('RID-OLD')} = 0`, 'CA: the publish must have written its differences and resolved the earlier one')}`,
      expect: 'pass',
    },
    {
      name: 'CB. the takeover commits first: the late publish waits, then is refused as expired; the differences are untouched and the run stays abandoned',
      setup: world,
      check: `${seedDiff}
${mkrun(RUN, '7 minutes')}
${as('s1')}
${as('s2')}
${begin('s1')}
SELECT fx.call('s1', ${claim});
SELECT fx.send('s2', 'pub', ${publish});
SELECT fx.wait_blocked('s2', 's1');
${commit('s1')}
SELECT fx.finish('s2', 'pub');
${assert(`${out('pub')} = 'ok' AND ${detail('pub')} LIKE '%"published": false%' AND ${detail('pub')} LIKE '%claim_expired%'`, 'CB: a publish that lost to the takeover must be refused as expired, not published and not an error')}
${assert(`(SELECT check_outcome FROM public.master_sheet_runs WHERE id = '${RUN}') = 'failed' AND (SELECT error_kind FROM public.master_sheet_runs WHERE id = '${RUN}') = 'abandoned' AND (SELECT published_at IS NULL FROM public.master_sheet_runs WHERE id = '${RUN}')`, 'CB: an interleave that published an already-abandoned run would leave it published / ok')}
${assert(`${openDiff('RID-OLD')} = 1 AND ${openDiff('RID-NEW')} = 0 AND (SELECT count(*) FROM public.master_sheet_differences) = 1`, 'CB: the refused publish must not touch the differences table (no new row, the earlier difference not resolved)')}`,
      expect: 'pass',
    },
    {
      name: 'CC. the worker finishes its read while the takeover starts: the read stays ok and keeps its rows; only the check is abandoned',
      setup: world,
      check: `INSERT INTO public.master_sheet_runs (id, kind, trigger, outcome, check_outcome, started_at)
  VALUES ('${RUN}', 'check', 'cron', 'running', 'running', clock_timestamp() - interval '7 minutes');
INSERT INTO public.master_sheet_rows (run_id, row_number, sheet_row_id, is_live, name, data)
  VALUES ('${RUN}', 1, 'RID-1', true, 'One', '{}'::jsonb), ('${RUN}', 2, 'RID-2', true, 'Two', '{}'::jsonb);
${as('s1')}
${as('s2')}
${begin('s1')}
SELECT fx.exec('s1', 'UPDATE public.master_sheet_runs SET outcome = ''ok'', finished_at = now(), row_count = 2 WHERE id = ''${RUN}'' AND outcome = ''running''');
SELECT fx.send('s2', 'cl', ${claim});
SELECT fx.wait_blocked('s2', 's1');
${commit('s1')}
SELECT fx.finish('s2', 'cl');
${assert(`${out('cl')} = 'ok'`, 'CC: the takeover must run after the worker commits')}
${assert(`(SELECT outcome FROM public.master_sheet_runs WHERE id = '${RUN}') = 'ok' AND (SELECT count(*) FROM public.master_sheet_rows WHERE run_id = '${RUN}') = 2`, 'CC: a read the worker finished must stay ok with its rows; a takeover that deleted the rows before locking the run leaves an ok read with no rows')}
${assert(`(SELECT check_outcome FROM public.master_sheet_runs WHERE id = '${RUN}') = 'failed' AND (SELECT error_kind FROM public.master_sheet_runs WHERE id = '${RUN}') = 'abandoned'`, 'CC: the expired check itself must still be abandoned')}`,
      expect: 'pass',
    },
    {
      name: 'CD. a row batch is in flight when the takeover starts: the takeover waits for it and the batch\'s rows are deleted with the abandoned read',
      setup: world,
      check: `INSERT INTO public.master_sheet_runs (id, kind, trigger, outcome, check_outcome, started_at)
  VALUES ('${RUN}', 'check', 'cron', 'running', 'running', clock_timestamp() - interval '7 minutes');
${as('s1')}
${as('s2')}
${begin('s1')}
SELECT fx.exec('s1', 'INSERT INTO public.master_sheet_rows (run_id, row_number, sheet_row_id, is_live, name, data) VALUES (''${RUN}'', 1, ''RID-1'', true, ''One'', ''{}''::jsonb)');
SELECT fx.send('s2', 'cl', ${claim});
SELECT fx.wait_blocked('s2', 's1');
${commit('s1')}
SELECT fx.finish('s2', 'cl');
${assert(`${out('cl')} = 'ok'`, 'CD: the takeover must run after the in-flight batch commits')}
${assert(`(SELECT outcome FROM public.master_sheet_runs WHERE id = '${RUN}') = 'failed' AND (SELECT count(*) FROM public.master_sheet_rows WHERE run_id = '${RUN}') = 0`, 'CD: a batch the takeover could not see (no lock on the run, or the delete sharing the update snapshot) would survive on an abandoned read')}`,
      expect: 'pass',
    },
    {
      name: 'CE. prune and fail_master_sheet_read refuse a REPEATABLE READ transaction',
      setup: world,
      check: `${as('s1')}
SELECT fx.exec('s1', 'BEGIN ISOLATION LEVEL REPEATABLE READ');
SELECT fx.send('s1', 'pr', 'SELECT public.prune_master_sheet_runs(30)::text');
SELECT fx.finish('s1', 'pr');
SELECT fx.exec('s1', 'ROLLBACK');
SELECT fx.exec('s1', 'BEGIN ISOLATION LEVEL REPEATABLE READ');
SELECT fx.send('s1', 'fl', format('SELECT public.fail_master_sheet_read(%L, ''x'', ''unknown'')::text', '${RUN}'));
SELECT fx.finish('s1', 'fl');
${assert(`${out('pr')} = 'P0001' AND ${detail('pr')} LIKE '%master_sheet_check_isolation%'`, 'CE: a REPEATABLE READ prune must be refused')}
${assert(`${out('fl')} = 'P0001' AND ${detail('fl')} LIKE '%master_sheet_check_isolation%'`, 'CE: a REPEATABLE READ fail must be refused')}`,
      expect: 'pass',
    },
  ],
}
