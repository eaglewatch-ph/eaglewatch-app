// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// Arms for the one-time numbering of old Assignment Orders (#396, migration 20270310100100). The world is minimal; the counter table and its observe
// trigger come from the REAL 20270109100200, and the migration under test is the REAL file. Its undo statement is read from the file's own header.
import fs from 'node:fs'

const BASE = fs.readFileSync('supabase/migrations/20270109100200_gm_file_movement_assign_ao_control_no.sql', 'utf8')
const MIG = fs.readFileSync('supabase/migrations/20270310100100_ao_control_no_number_old_orders.sql', 'utf8')
const UNDO = MIG.match(/^-- undo> (.+)$/m)?.[1]
if (!UNDO) throw new Error('the undo statement was not found in the migration header')

const fixture = `
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false $$;
CREATE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false $$;
CREATE TABLE public.guard_movement_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), movement_type text NOT NULL, effective_date date, review_status text,
  ao_control_no text, notes text, created_at timestamptz NOT NULL DEFAULT now());
CREATE UNIQUE INDEX guard_movement_reports_ao_control_no_uidx ON public.guard_movement_reports (ao_control_no) WHERE ao_control_no IS NOT NULL;
CREATE TABLE public.guard_movement_audit (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), movement_id uuid, op text, old_row jsonb, new_row jsonb);
CREATE TABLE public.audit_log (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), action text NOT NULL, resource_type text, resource_id text, metadata jsonb NOT NULL DEFAULT '{}');
CREATE TABLE public.guard_request_postings (movement_id uuid);
CREATE TABLE public.licence_dayoff_released_lenders (lender_movement_id uuid);
`
const row = (n, type, day, status, no, at) =>
  `INSERT INTO public.guard_movement_reports (id, movement_type, effective_date, review_status, ao_control_no, created_at) VALUES ('00000000-0000-4000-8000-00000000000${n}', '${type}', ${day}, '${status}', ${no}, '${at}');`
// day 03-05: -1 is kept, -3 was issued and its order deleted. Rows 4 and 3 are filed in the opposite order to their ids.
const oldRows = `
${row(1, 'assignment_order', `'2031-03-05'`, 'acknowledged', `'31-03-05-1'`, '2031-01-01')}
${row(2, 'assignment_order', `'2031-03-05'`, 'acknowledged', `'31-03-05-3'`, '2031-01-02')}
DELETE FROM public.guard_movement_reports WHERE ao_control_no = '31-03-05-3';
${row(4, 'assignment_order', `'2031-03-05'`, 'cancelled', 'NULL', '2031-01-03')}
${row(3, 'for_ojt', `'2031-03-05'`, 'pending', 'NULL', '2031-01-04')}
${row(5, 'for_interview', `'2031-03-06'`, 'pending', 'NULL', '2031-01-05')}
${row(6, 'on_sick_leave', `'2031-03-05'`, 'pending', 'NULL', '2031-01-06')}
${row(7, 'assignment_order', `'1926-03-05'`, 'pending', 'NULL', '2031-01-07')}
`
const assert = (cond, msg) => `DO $a$ BEGIN IF NOT COALESCE((${cond}), false) THEN RAISE EXCEPTION '${msg}'; END IF; END $a$;`
const numbers = (want) => assert(
  `(SELECT string_agg(right(id::text, 1) || '=' || COALESCE(ao_control_no, '-'), ' ' ORDER BY id) FROM public.guard_movement_reports) = '${want}'`,
  `numbers must read ${want}`)
const NUMBERED = '1=31-03-05-1 3=31-03-05-5 4=31-03-05-4 5=31-03-06-1 6=- 7=-'
// runs the migration in a subtransaction that must end in exactly this error, so the check can then read what it left behind
const mustFail = (message) => `DO $w$ BEGIN
  EXECUTE $mig$${MIG}$mig$;
  RAISE EXCEPTION 'the migration did not fail';
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM <> '${message}' THEN RAISE; END IF;
END $w$;`

export default {
  fixture,
  payload: MIG,
  arms: [
    { name: 'old orders are numbered after the counter in filing order; earlier numbers, leaves and out-of-range dates are left alone',
      setup: BASE + oldRows,
      check: `${numbers(NUMBERED)}
${assert(`(SELECT last_seq FROM public.ao_control_no_days WHERE day = '2031-03-05') = 5`, 'the counter must read 5')}
${assert(`(SELECT count(*) FROM backups.ao_control_no_backfill_20270310) = 3`, 'the backup must hold the three numbered rows')}`,
      expect: 'pass' },
    { name: 'empty database (replay from zero): nothing happens, not even the backup', setup: BASE,
      check: assert(`to_regclass('backups.ao_control_no_backfill_20270310') IS NULL`, 'an empty database must not get a backup table'),
      expect: 'pass' },
    { name: 'a new number too long for the day counter to read stops the migration and changes nothing',
      setup: `${BASE}${row(3, 'assignment_order', `'2031-03-05'`, 'pending', 'NULL', '2031-01-03')}
INSERT INTO public.ao_control_no_days (day, last_seq) VALUES ('2031-03-05', 999999999);`,
      payload: mustFail('20270310100100: a new number cannot be read back by the day counter'),
      check: `${numbers('3=-')}
${assert(`(SELECT last_seq FROM public.ao_control_no_days WHERE day = '2031-03-05') = 999999999`, 'the counter must be as before')}
${assert(`to_regclass('backups.ao_control_no_backfill_20270310') IS NULL`, 'a stopped run must leave no backup table')}`,
      expect: 'pass' },
    { name: 'a second run changes nothing', setup: BASE + oldRows, inject: MIG,
      check: `${numbers(NUMBERED)}
${assert(`(SELECT count(*) FROM backups.ao_control_no_backfill_20270310) = 3`, 'the backup must still hold three rows')}`,
      expect: 'pass' },
    { name: 'the undo statement clears exactly the numbers given here and keeps one changed since', setup: BASE + oldRows,
      inject: `UPDATE public.guard_movement_reports SET ao_control_no = '31-03-06-9' WHERE right(id::text, 1) = '5';\n${UNDO}`,
      check: numbers('1=31-03-05-1 3=- 4=- 5=31-03-06-9 6=- 7=-'),
      expect: 'pass' },
  ],
}
