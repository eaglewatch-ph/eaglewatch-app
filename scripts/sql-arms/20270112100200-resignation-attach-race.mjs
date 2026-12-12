// scripts/sql-arms/20270112100200-resignation-attach-race.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// Resignation records PR 2 (migration 20270112100200_resignation_scan_live.sql, follow-up #2733): a scan written onto a letter checks liveness INSIDE
// the write, under the same per-employee advisory lock the exit takes. The app's own liveness read is a separate statement; an exit that commits
// between it and the file write used to leave a scan on a letter that had just stopped being live.
//
// THE REAL CODE. The PAYLOAD is migration 20270108100300 (the filing, the lock, the epoch trigger) followed by the migration under test. The fixture is
// the sibling spec's (tables with real FKs, the dblink schedule helpers), plus the file_path column the guard watches.
//
//   a1   an exit (uncommitted: the epoch trigger holds the advisory lock) vs a raw file UPDATE of the letter (the app's attach statement): the attach waits
//        on the lock, then sees the committed exit and is REFUSED (22023 resignation_letter_not_live); no scan is stored.
//   a2   the file UPDATE (uncommitted, holds the letter row and the advisory lock) vs an exit: the exit waits, then completes; the scan was written while the
//        letter was still live; the exit then resolves the tag. No deadlock either way.
//   b1   (20270113100300, #2765) the app's attach writer doc201_letter_attach_file vs a wrapper letter edit that holds the employee row + the advisory lock
//        and has not yet touched the record row: the attach waits on the ADVISORY lock before taking any row lock, the edit completes (new generation), the
//        attach then answers 'stale' with nothing written. No 40P01.
//   b2   the reverse: the attach writer holds the advisory lock (paused before its UPDATE) vs a wrapper letter edit: the edit waits on the advisory lock,
//        the attach writes, the edit then completes. No 40P01, both stand.
//   cb1  CONTROL (the inversion #2765 names): b1's interleaving with the OLD direct UPDATE of file_path (record row first, advisory inside the trigger):
//        exactly one side loses with 40P01.
//   a3   CONTROL: without the guard (trigger dropped) the same exit-then-attach stores the scan on the ended letter: the proof depends on the guard.
import fs from 'node:fs'
import base from './20270108100300-resignation-tag-race.mjs'

const MIG = 'supabase/migrations/20270112100200_resignation_scan_live.sql'
const guard = fs.readFileSync(MIG, 'utf8')
if (!guard.includes('edr_resignation_scan_live')) throw new Error('migration does not look right')
const ATTACH_MIG = 'supabase/migrations/20270113100300_resignation_letter_attach.sql'
const attachWriter = fs.readFileSync(ATTACH_MIG, 'utf8')
if (!attachWriter.includes('doc201_letter_attach_file')) throw new Error('attach migration does not look right')

// the file columns the writer sets + the version token (the real edr_stamp_generation mints it when the expiry changes; the model does the same)
const fixtureWithFile = base.fixture.replace('expiry_date date, updated_by uuid,',
  'expiry_date date, file_path text, file_name text, file_size integer, mime_type text, updated_at timestamptz, file_generation uuid, generation uuid NOT NULL DEFAULT gen_random_uuid(), updated_by uuid,')
  + `
CREATE FUNCTION public.fx_mint_generation() RETURNS trigger LANGUAGE plpgsql AS $f$
BEGIN IF NEW.expiry_date IS DISTINCT FROM OLD.expiry_date THEN NEW.generation := gen_random_uuid(); END IF; RETURN NEW; END $f$;
CREATE TRIGGER fx_mint_generation BEFORE UPDATE ON public.employee_document_records FOR EACH ROW EXECUTE FUNCTION public.fx_mint_generation();
`
if (fixtureWithFile === base.fixture) throw new Error('fixture slice for file_path not found')

const A = 'e5a00000-0000-4000-b000-000000000001'
const CONN = (app) => `'dbname=arm user=postgres password=throwaway application_name=${app} options=-cstatement_timeout=30000'`
const q = (sql) => `$q$${sql}$q$`
const ACTIVATE = `ALTER TABLE public.document_types DISABLE TRIGGER document_types_resignation_guard;
UPDATE public.document_types SET is_active = true WHERE key = 'resignation_letter';
ALTER TABLE public.document_types ENABLE TRIGGER document_types_resignation_guard;`
const connect = `SELECT dblink_connect('holder', ${CONN('rs_holder')});
SELECT dblink_connect('arm', ${CONN('rs_arm')});`
const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg.replaceAll("'", "''")}'; END IF; END $t$;`
const out = (step) => `(SELECT outcome FROM fx.out WHERE step = '${step}')`
const holderStep = (kind, sql) => (kind === 'q' ? `SELECT fx.hold_q('holder', ${q(sql)});` : `SELECT dblink_exec('holder', ${q(sql)});`)
const race = (step, seed, holder, armExpr, tail) => `
${connect}
${seed}
SELECT dblink_exec('holder', 'BEGIN');
${holder}
SELECT fx.send_sql('${step}', 'arm', ${armExpr});
SELECT fx.wait_blocked('${step}', 'rs_arm');
SELECT dblink_exec('holder', 'COMMIT');
SELECT fx.finish('${step}', 'arm');
${tail}`
const FUTURE = 'current_date + 20'
const SEED = (n) => `SELECT fx.emp(${n}); SELECT public.doc201_manual_record_write_as(jsonb_build_object('op', 'insert', 'employee_id', fx.eid(${n}),
  'row', jsonb_build_object('document_type_id', fx.lt(), 'expiry_date', ${FUTURE}, 'updated_by', '${A}'::uuid)), '${A}'::uuid);`
const ATTACH = (n) => `UPDATE public.employee_document_records SET file_path = 'e/l/new.pdf' WHERE employee_id = fx.eid(${n})`
const EXIT = (n) => `UPDATE public.employees SET status = 'resigned' WHERE id = fx.eid(${n})`
// the app's attach: the generation is read when the statement text is built (before any competing edit commits)
const WRITER_SQL = (n) => `format('SELECT public.doc201_letter_attach_file(%L, %L, ''{"file_path":"e/l/w.pdf","file_name":"w.pdf","file_size":10,"mime_type":"application/pdf"}''::jsonb, %L, %L, %L)::text', fx.rid(${n}), fx.eid(${n}), (SELECT generation FROM public.employee_document_records WHERE employee_id = fx.eid(${n})), (SELECT filing_id FROM public.employee_document_records WHERE employee_id = fx.eid(${n})), '${A}'::uuid)`
// what the wrapper does before it writes the record: employee row (KEY SHARE) then the per-employee advisory lock
const PREFIX = (n) => [`SELECT 1::text FROM public.employees WHERE id = fx.eid(${n}) FOR KEY SHARE`, `SELECT public.resignation_lock(fx.eid(${n}))::text`]
const cycle = (step, seed, holderPrefix, armExpr, holderExpr, tail) => `
${connect}
${seed}
SELECT dblink_exec('holder', 'BEGIN');
${holderPrefix.map((p) => `SELECT fx.hold_q('holder', ${q(p)});`).join('\n')}
SELECT fx.send_sql('${step}', 'arm', ${armExpr});
SELECT fx.wait_blocked('${step}', 'rs_arm');
SELECT fx.hold_try('${step}_h', 'holder', ${holderExpr});
SELECT fx.hold_end('${step}_h', 'holder');
SELECT fx.finish('${step}', 'arm', 20);
${tail}`
const detail = (step) => `(SELECT detail FROM fx.out WHERE step = '${step}')`
const scan = (n) => `(SELECT file_path FROM public.employee_document_records WHERE employee_id = fx.eid(${n}))`

export default {
  fixture: fixtureWithFile,
  payload: base.payload + '\n' + guard + '\n' + attachWriter,
  arms: [
    { name: 'SMOKE: the guard is bound; a scan on a live letter is stored',
      inject: ACTIVATE,
      check: `
${assert(`(SELECT count(*) FROM pg_trigger WHERE tgname = 'edr_resignation_scan_live' AND NOT tgisinternal) = 1`, 'smoke: the scan guard is not bound')}
${SEED(80)}
${ATTACH(80)};
${assert(`${scan(80)} = 'e/l/new.pdf'`, 'smoke: a scan on a live letter must be stored')}`,
      expect: 'pass' },

    { name: 'a1. RACE: an exit (uncommitted) vs a file write on the letter: the write waits for the exit lock, then is refused (22023); no scan stored',
      inject: ACTIVATE,
      check: race('a1', SEED(81), holderStep('x', EXIT(81)), `$q$${ATTACH(81)} RETURNING id::text$q$`, `
${assert(`${out('a1')} = '22023'`, 'a1: the file write must be refused with 22023 after the exit commits')}
${assert(`${scan(81)} IS NULL AND fx.epoch(81) = 1`, 'a1: no scan may be stored on the ended letter')}`),
      expect: 'pass' },

    { name: 'a2. RACE: a file write (uncommitted) vs an exit: the exit waits for the write, then completes; the scan was written while the letter was live; no deadlock',
      inject: ACTIVATE,
      check: race('a2', SEED(82), holderStep('x', ATTACH(82)), `$q$${EXIT(82)} RETURNING id::text$q$`, `
${assert(`${out('a2')} = 'ok'`, 'a2: the exit must complete (no deadlock, no timeout)')}
${assert(`${scan(82)} = 'e/l/new.pdf' AND fx.epoch(82) = 1 AND fx.open_tags(82) = 0`, 'a2: the scan stands (written while live) and the exit resolved the tag')}`),
      expect: 'pass' },

    { name: 'b1. RACE: a wrapper letter edit holding the advisory lock (record row not yet touched) vs the attach writer: the attach waits on the ADVISORY lock before any row lock, the edit completes, the attach answers stale; no 40P01',
      inject: ACTIVATE,
      check: cycle('b1', SEED(84), PREFIX(84), WRITER_SQL(84), `fx.w_upd(84, current_date + 30)`, `
${assert(`${out('b1_h')} = 'ok' AND ${out('b1')} = 'ok' AND ${detail('b1')} = 'stale'`, 'b1: the edit completes and the attach answers stale (no 40P01, no timeout)')}
${assert(`${scan(84)} IS NULL AND (SELECT expiry_date FROM public.employee_document_records WHERE employee_id = fx.eid(84)) = current_date + 30`, 'b1: the stale attach wrote nothing; the edit stands')}`),
      expect: 'pass' },

    { name: 'b2. RACE: the attach writer holding the advisory lock (paused before its UPDATE) vs a wrapper letter edit: the edit waits on the advisory lock, the attach writes, the edit then completes; no 40P01',
      inject: ACTIVATE,
      check: cycle('b2', SEED(85), PREFIX(85), `fx.w_upd(85, current_date + 30)`, WRITER_SQL(85), `
${assert(`${out('b2_h')} = 'ok' AND ${out('b2')} = 'ok' AND ${detail('b2_h')} = 'written'`, 'b2: the attach writes and the edit completes (no 40P01, no timeout)')}
${assert(`${scan(85)} = 'e/l/w.pdf' AND (SELECT expiry_date FROM public.employee_document_records WHERE employee_id = fx.eid(85)) = current_date + 30`, 'b2: the scan and the edit both stand')}`),
      expect: 'pass' },

    { name: 'cb1. CONTROL: the OLD direct UPDATE of file_path (record row first, advisory inside the trigger) vs the same wrapper edit: exactly one side loses with 40P01 (the inversion #2765 names)',
      inject: ACTIVATE,
      check: cycle('cb1', SEED(86), PREFIX(86), `$q$${ATTACH(86)} RETURNING id::text$q$`, `fx.w_upd(86, current_date + 30)`, `
DO $t$ BEGIN IF NOT ((${out('cb1')} = '40P01') <> (${out('cb1_h')} = '40P01') AND ${out('cb1')} IN ('ok', '40P01') AND ${out('cb1_h')} IN ('ok', '40P01')) THEN RAISE EXCEPTION 'cb1: exactly one side must lose with 40P01: arm [%], holder [%]', ${out('cb1')}, ${out('cb1_h')}; END IF; END $t$;`),
      expect: 'pass' },

    { name: 'a3. CONTROL: without the guard an attach after the exit stores the scan on the ended letter',
      inject: `${ACTIVATE}
DROP TRIGGER edr_resignation_scan_live ON public.employee_document_records;`,
      check: `
${SEED(83)}
${EXIT(83)};
${ATTACH(83)};
${assert(`${scan(83)} IS NULL`, 'a3: the scan landed on the ended letter')}`,
      expectError: 'a3: the scan landed on the ended letter' },
  ],
}
