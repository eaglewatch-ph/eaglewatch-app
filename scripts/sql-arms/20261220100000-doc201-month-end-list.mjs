// replay-ok: assertions run only against a disposable fixture with synthetic rows; this does not generate migrations.
//
// 20261220100000_doc201_month_end_list (#2048): the nightly freeze also saves the month-end list. pgTAP (supabase/tests/doc201_month_end_list.test.sql) proves
// what ONE session can; this spec proves what needs TWO (pgTAP here has no dblink): the freeze's SHARE locks against a user's write, the yield that keeps a user's
// write from being killed by a deadlock, the fallback when the locks are never obtained, the busy repair, and that a night with nothing to freeze takes no table lock.
//
// THE WORLD. A minimal copy of the tables the freeze reads, the REAL doc201_expired_counts_asof (sliced from 20261108140200: the migration's postcondition compares
// its md5), and the migration itself as the payload (from the items table to its postconditions). Two guards in two detachments with one expired document each
// (G1 in D1, G2 in D2) and one guard (G3) whose membership depends on document_types.default_validity_months (an event with no issue date).
// Every arm freezes with p_today = 2026-12-02: Jan..Nov are marked, November (cutoff 2026-12-01) gets its list.
//
// HOW THE RACES ARE HELD. s1 starts first, s2 300 ms later. A freeze that has to be "in the middle" is held by a statement trigger on the items table that waits
// until the OTHER session is seen blocked on it (pg_blocking_pids), exactly as 20261006100000-share-token-one-live.mjs gates its race: if the other session never
// blocks (the lock it should wait on is missing), the trigger raises, the freeze's handler marks the month 'unavailable', and the arm's check fails.
import fs from 'node:fs'

// (kit.mjs is not imported: it holds a file read that never runs at import, which makes a spec uncacheable for the local result cache)
const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`

const MIG = 'supabase/migrations/20261220100000_doc201_month_end_list.sql'
const COUNTS_MIG = fs.readFileSync('supabase/migrations/20261108140200_doc201_expired_counts_issue_date.sql', 'utf8')
const cStart = COUNTS_MIG.indexOf('CREATE OR REPLACE FUNCTION public.doc201_expired_counts_asof(')
const cEnd = COUNTS_MIG.indexOf('\n$$;', cStart) + '\n$$;'.length
if (cStart < 0 || cEnd < cStart) throw new Error('the counts function was not found in 20261108140200')
const COUNTS_FN = COUNTS_MIG.slice(cStart, cEnd)

const D1 = '00000000-0000-4000-8000-0000000000d1'
const D2 = '00000000-0000-4000-8000-0000000000d2'
const G1 = '00000000-0000-4000-8000-0000000000a1'
const G2 = '00000000-0000-4000-8000-0000000000a2'
const G3 = '00000000-0000-4000-8000-0000000000a3'
const ACTOR = '00000000-0000-4000-8000-0000000000ff'

const fixture = `
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false $$;
CREATE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false $$;
CREATE FUNCTION public.is_undated_exit(p_end date, p_source text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$ SELECT false $$;
CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[]);
CREATE TABLE public.detachments (id uuid PRIMARY KEY, name text);
CREATE TABLE public.employees (id uuid PRIMARY KEY, guard_code text, full_name text, status text, detachment_id uuid, start_date date,
  license_expiry_date date, user_id uuid, linked_user_ids uuid[]);
CREATE TABLE public.detachment_supervisors (detachment_id uuid, employee_id uuid);
CREATE TABLE public.employee_employment_episodes (id bigserial PRIMARY KEY, employee_id uuid, start_date date, end_date date, exit_reason text, source text);
CREATE TABLE public.employees_status_audit (id bigserial PRIMARY KEY, employee_id uuid, old_status text, new_status text, changed_at timestamptz);
CREATE TABLE public.document_types (id uuid PRIMARY KEY, key text UNIQUE, default_validity_months int);
CREATE TABLE public.employee_document_records (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), employee_id uuid, document_type_id uuid, expiry_date date,
  pending_renewal_id uuid, UNIQUE (employee_id, document_type_id));
CREATE TABLE public.employee_document_events (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), employee_id uuid, document_type_id uuid, kind text,
  old_expiry date, new_expiry date, new_issue_date date, created_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE public.doc201_expired_history_months (
  month     date        PRIMARY KEY CHECK (month = date_trunc('month', month)::date),
  frozen_at timestamptz NOT NULL DEFAULT now(),
  method    text        NOT NULL CHECK (method IN ('month-end', 'catch-up'))
);
CREATE TABLE public.doc201_expired_history_snapshots (
  month         date    NOT NULL REFERENCES public.doc201_expired_history_months(month) ON DELETE CASCADE,
  detachment_id uuid,
  doc_key       text    NOT NULL,
  expired_count integer NOT NULL CHECK (expired_count >= 0)
);
CREATE UNIQUE INDEX doc201_expired_history_snapshots_uq ON public.doc201_expired_history_snapshots
  (month, doc_key, coalesce(detachment_id, '00000000-0000-0000-0000-000000000000'::uuid));
CREATE TABLE public.cron_run_results (job_name text PRIMARY KEY, run_started_at timestamptz NOT NULL, run_finished_at timestamptz NOT NULL,
  returned int, skipped int, errors int NOT NULL, first_sqlstate text, updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.cron_run_result_history (job_name text NOT NULL, run_started_at timestamptz NOT NULL, run_finished_at timestamptz NOT NULL,
  returned int, skipped int, errors int NOT NULL, first_sqlstate text, updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (job_name, run_started_at));
CREATE TABLE public.race_results (who text, result text);
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;

${COUNTS_FN}
`

// the data: G1 (D1) and G2 (D2) have one expired neuro_psych record each; G3 (D1) has a valid drug_test record plus a renewal event with NO issue date,
// so with a 12-month validity the inferred issue date (2027-11-20 - 12 months = 2026-11-20) is before the cutoff (not outstanding) and with a 1-month validity
// (2027-10-20) after it (outstanding).
const setup = `
INSERT INTO public.detachments (id, name) VALUES ('${D1}', 'Arm D1'), ('${D2}', 'Arm D2');
INSERT INTO public.document_types (id, key, default_validity_months) VALUES
  ('00000000-0000-4000-8000-0000000000b1', 'neuro_psych', 12), ('00000000-0000-4000-8000-0000000000b2', 'drug_test', 12),
  ('00000000-0000-4000-8000-0000000000b3', 'nbi_clearance', 12), ('00000000-0000-4000-8000-0000000000b4', 'barangay_clearance', 12),
  ('00000000-0000-4000-8000-0000000000b5', 'police_clearance', 12), ('00000000-0000-4000-8000-0000000000b6', 'medical_cert', 12),
  ('00000000-0000-4000-8000-0000000000b7', 'chest_xray', 12), ('00000000-0000-4000-8000-0000000000b8', 'security_license', 12);
INSERT INTO public.employees (id, guard_code, full_name, status, detachment_id, start_date) VALUES
  ('${G1}', 'ARM001', 'Arm, One', 'on_duty', '${D1}', '2025-01-01'),
  ('${G2}', 'ARM002', 'Arm, Two', 'on_duty', '${D2}', '2025-01-01'),
  ('${G3}', 'ARM003', 'Arm, Three', 'on_duty', '${D1}', '2025-01-01');
INSERT INTO public.employee_employment_episodes (employee_id, start_date, end_date, exit_reason, source)
  SELECT id, '2025-01-01', NULL, NULL, 'manual' FROM public.employees;
INSERT INTO public.employee_document_records (employee_id, document_type_id, expiry_date) VALUES
  ('${G1}', '00000000-0000-4000-8000-0000000000b1', '2026-10-01'),
  ('${G2}', '00000000-0000-4000-8000-0000000000b1', '2026-10-01'),
  ('${G3}', '00000000-0000-4000-8000-0000000000b2', '2031-01-01');
INSERT INTO public.employee_document_events (employee_id, document_type_id, kind, old_expiry, new_expiry, new_issue_date, created_at) VALUES
  ('${G3}', '00000000-0000-4000-8000-0000000000b2', 'renewed', '2026-10-01', '2027-11-20', NULL, '2026-12-10 10:00:00+08');
`

const payloadFrom = { file: MIG, from: 'CREATE TABLE public.doc201_expired_history_items', to: '$verify_month_end_list$;' }

const FREEZE = `SELECT public.doc201_freeze_expired_history('2026-12-02');`

// ---- gates (superuser sessions; see the header) ---------------------------------------------------------------------------------
const poll = (cond, msg, tries = 200) => `
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..${tries} LOOP
    PERFORM pg_stat_clear_snapshot();
    IF ${cond} THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: ${msg}';
END $w$;`
const blockedOnMe = (app) => `EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = '${app}' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid)))`
const otherHolds = (app, rel, mode) => `EXISTS (SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
  WHERE a.application_name = '${app}' AND l.locktype = 'relation' AND l.relation = 'public.${rel}'::regclass AND l.mode = '${mode}' AND l.granted)`
const otherGone = (app) => `NOT EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = '${app}' AND a.pid <> pg_backend_pid())`
const resultPosted = `EXISTS (SELECT 1 FROM public.race_results)`

// holds the freeze in the middle of its items insert until s2 is seen blocked on it (statement trigger, so it fires once per attempt)
const holdFreeze = `
CREATE FUNCTION public.race_hold_items() RETURNS trigger LANGUAGE plpgsql AS $f$
DECLARE i int;
BEGIN
  FOR i IN 1..200 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF ${blockedOnMe('race_s2')} THEN RETURN NULL; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 never blocked on the freeze';
END $f$;
CREATE TRIGGER race_hold_items BEFORE INSERT ON public.doc201_expired_history_items FOR EACH STATEMENT EXECUTE FUNCTION public.race_hold_items();`

const NOV = `month = '2026-11-01'`
const novComplete = `
${assert(`(SELECT detail_status FROM public.doc201_expired_history_months WHERE ${NOV}) = 'complete'`, 'November list must be complete')}
${assert(`(SELECT count(*) FROM public.doc201_expired_history_items WHERE ${NOV}) = (SELECT sum(expired_count) FROM public.doc201_expired_history_snapshots WHERE ${NOV})`, 'items must add up to the saved counts')}
${assert(`(SELECT count(*) FROM public.doc201_expired_history_months) = 11`, 'Jan..Nov must be marked')}
${assert(`(SELECT errors FROM public.cron_run_results WHERE job_name = 'doc201-freeze-expired-history') = 0`, 'the run result must say errors = 0')}`
const itemDet = (g) => `(SELECT detachment_id FROM public.doc201_expired_history_items WHERE ${NOV} AND employee_id = '${g}')`
const hasItem = (g) => `EXISTS (SELECT 1 FROM public.doc201_expired_history_items WHERE ${NOV} AND employee_id = '${g}')`

const lockSeven = (mode) => `LOCK TABLE public.employees, public.employee_document_records, public.detachments, public.employee_employment_episodes,
  public.employees_status_audit, public.employee_document_events, public.document_types IN ${mode} MODE;`

export default {
  fixture,
  payloadFrom,
  arms: [
    // [catches: a user's write killed by 40P01 / November list lost] B holds a lock the freeze needs LATER in its list (records), the freeze holds one B then wants
    // (employees SHARE): a cycle. The freeze yields at 500 ms (below the 1 s deadlock_timeout), B's UPDATE goes through, the freeze retries and saves the list.
    { name: 'a user write that would deadlock with the freeze is never killed: the freeze yields, B commits, November is complete',
      setup,
      race: {
        s1: `BEGIN;
          UPDATE public.employee_document_records SET expiry_date = '2026-09-15' WHERE employee_id = '${G2}';
          ${poll(blockedOnMe('race_s2'), 's2 (the freeze) never blocked on s1')}
          UPDATE public.employees SET full_name = 'Arm, Two (edited)' WHERE id = '${G2}';
          COMMIT;`,
        s2: `${poll(otherHolds('race_s1', 'employee_document_records', 'RowExclusiveLock'), 's1 never held the records lock')}
          BEGIN; ${FREEZE} COMMIT;`,
      },
      check: `${novComplete}
        ${assert(`(SELECT full_name FROM public.employees WHERE id = '${G2}') = 'Arm, Two (edited)'`, 'the write of B must have committed')}`,
      expect: 'pass' },

    // The plan's literal case: B changes the licence column in an open transaction, the freeze starts, B then inserts its event. The freeze waits for B, B is not
    // blocked by the freeze, both finish, November is complete.
    { name: 'a writer with an open transaction on employees: the freeze waits for it, the writer inserts its event and commits, November is complete',
      setup,
      race: {
        s1: `BEGIN;
          UPDATE public.employees SET license_expiry_date = '2026-09-01' WHERE id = '${G1}';
          ${poll(blockedOnMe('race_s2'), 's2 (the freeze) never blocked on s1')}
          INSERT INTO public.employee_document_events (employee_id, document_type_id, kind, old_expiry, new_expiry, new_issue_date, created_at)
            VALUES ('${G1}', '00000000-0000-4000-8000-0000000000b8', 'renewed', '2026-08-01', '2027-09-01', '2026-12-05', '2026-12-10 10:00:00+08');
          COMMIT;`,
        s2: `${poll(otherHolds('race_s1', 'employees', 'RowExclusiveLock'), 's1 never held the employees lock')}
          BEGIN; ${FREEZE} COMMIT;`,
      },
      check: `${novComplete}
        ${assert(`EXISTS (SELECT 1 FROM public.employee_document_events WHERE employee_id = '${G1}' AND kind = 'renewed')`, 'the event of B must have committed')}`,
      expect: 'pass' },

    // [catches: members change between the two inserts] The freeze is held inside its items insert; a count-preserving swap of the two guards' detachments must
    // wait for it, so the saved list keeps the detachments the counts were taken under.
    { name: 'a count-preserving swap of two guards\' detachments waits for the freeze: the list keeps the detachments the counts used',
      setup,
      inject: holdFreeze,
      race: {
        s1: `BEGIN; ${FREEZE} COMMIT;`,
        s2: `${poll(otherHolds('race_s1', 'employees', 'ShareLock'), 's1 never took its SHARE lock on employees')}
          BEGIN;
          UPDATE public.employees SET detachment_id = CASE id WHEN '${G1}' THEN '${D2}'::uuid WHEN '${G2}' THEN '${D1}'::uuid END WHERE id IN ('${G1}', '${G2}');
          COMMIT;`,
      },
      check: `${novComplete}
        ${assert(`${itemDet(G1)} = '${D1}' AND ${itemDet(G2)} = '${D2}'`, 'the list must keep the detachments of the counts (G1 in D1, G2 in D2)')}
        ${assert(`(SELECT detachment_id FROM public.employees WHERE id = '${G1}') = '${D2}'`, 'the swap must have been applied after the freeze')}`,
      expect: 'pass' },

    // [catches: the missed table] document_types decides event-based membership (validity months): it must be locked too.
    { name: 'a change of document_types.default_validity_months that would change membership waits for the freeze',
      setup,
      inject: holdFreeze,
      race: {
        s1: `BEGIN; ${FREEZE} COMMIT;`,
        s2: `${poll(otherHolds('race_s1', 'document_types', 'ShareLock'), 's1 never took its SHARE lock on document_types')}
          BEGIN; UPDATE public.document_types SET default_validity_months = 1 WHERE key = 'drug_test'; COMMIT;`,
      },
      check: `${novComplete}
        ${assert(`NOT ${hasItem(G3)}`, 'G3 must not be listed: the counts were taken under the 12-month validity')}
        ${assert(`(SELECT default_validity_months FROM public.document_types WHERE key = 'drug_test') = 1`, 'the validity change must have been applied after the freeze')}`,
      expect: 'pass' },

    // [catches: a fallback that loses the counts or leaves NULL] A conflicting lock held for the whole freeze: 10 attempts fail, the counts are still frozen, the
    // month is unavailable with DL002, the run result says so, and lock_timeout is back where it was.
    { name: 'locks never obtained: counts frozen, November unavailable (DL002), run result written, lock_timeout restored',
      setup,
      race: {
        s1: `BEGIN;
          LOCK TABLE public.employees IN ROW EXCLUSIVE MODE;
          ${poll(blockedOnMe('race_s2'), 's2 (the freeze) never blocked on s1')}
          ${poll(otherGone('race_s2'), 's2 never finished', 450)}
          COMMIT;`,
        s2: `${poll(otherHolds('race_s1', 'employees', 'RowExclusiveLock'), 's1 never held the employees lock')}
          SET lock_timeout = '7s';
          BEGIN;
          ${FREEZE}
          ${assert(`current_setting('lock_timeout') = '7s'`, 'lock_timeout must be back at 7s')}
          COMMIT;`,
      },
      check: `
        ${assert(`(SELECT count(*) FROM public.doc201_expired_history_months) = 11`, 'every month must still be marked')}
        ${assert(`(SELECT detail_status FROM public.doc201_expired_history_months WHERE ${NOV}) = 'unavailable'`, 'November must be unavailable')}
        ${assert(`(SELECT count(*) FROM public.doc201_expired_history_snapshots WHERE ${NOV}) = 2`, 'the November counts must be saved (D1 and D2, one neuro_psych each)')}
        ${assert(`(SELECT count(*) FROM public.doc201_expired_history_items) = 0`, 'no items')}
        ${assert(`(SELECT errors || ':' || first_sqlstate FROM public.cron_run_results WHERE job_name = 'doc201-freeze-expired-history') = '1:DL002'`, 'the run result must say errors = 1, DL002')}`,
      expect: 'pass' },

    // The repair never waits on the freeze: busy (nothing changed) while the advisory lock is held; the same call works once it is free.
    { name: 'the repair answers busy while another session holds the freeze\'s advisory lock, and rebuilds once it is free',
      setup,
      inject: `INSERT INTO public.doc201_expired_history_months (month, method, detail_status) VALUES ('2026-11-01', 'month-end', 'unavailable');
        INSERT INTO public.doc201_expired_history_snapshots (month, detachment_id, doc_key, expired_count)
          SELECT '2026-11-01', det_id, doc_key, expired_count FROM public.doc201_expired_counts_asof('2026-12-01') WHERE expired_count > 0;`,
      race: {
        s1: `BEGIN;
          SELECT pg_advisory_xact_lock(hashtext('doc201_freeze_expired_history'));
          ${poll(resultPosted, 's2 never answered', 150)}
          COMMIT;`,
        s2: `${poll(`EXISTS (SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE a.application_name = 'race_s1' AND l.locktype = 'advisory' AND l.granted)`, 's1 never held the advisory lock')}
          INSERT INTO public.race_results SELECT 's2', public.doc201_rebuild_expired_items('2026-11-01', '${ACTOR}');`,
      },
      check: `
        ${assert(`(SELECT result FROM public.race_results WHERE who = 's2') = 'busy'`, 'the repair must answer busy')}
        ${assert(`(SELECT detail_status || ':' || (detail_rebuilt_at IS NULL)::text FROM public.doc201_expired_history_months WHERE ${NOV}) = 'unavailable:true'`, 'nothing may change while busy')}
        ${assert(`public.doc201_rebuild_expired_items('2026-11-01', '${ACTOR}') = 'rebuilt'`, 'the same call must rebuild once the lock is free')}
        ${assert(`(SELECT detail_status || ':' || detail_rebuilt_by::text FROM public.doc201_expired_history_months WHERE ${NOV}) = 'complete:${ACTOR}'`, 'complete, rebuilt by the actor')}
        ${assert(`(SELECT count(*) FROM public.doc201_expired_history_items WHERE ${NOV}) = 2`, 'the two outstanding documents must be listed')}`,
      expect: 'pass' },

    // [catches: a nightly job blocked every night by a long writer] A night with no November-or-later month to freeze takes no table lock at all.
    { name: 'a night with nothing from November to freeze takes no table lock: it finishes while the seven tables are held in SHARE ROW EXCLUSIVE',
      setup,
      race: {
        s1: `BEGIN;
          ${lockSeven('SHARE ROW EXCLUSIVE')}
          ${poll(resultPosted, 's2 never finished', 300)}
          COMMIT;`,
        s2: `${poll(otherHolds('race_s1', 'employee_document_events', 'ShareRowExclusiveLock'), 's1 never held its locks')}
          SET statement_timeout = '8s';
          INSERT INTO public.race_results SELECT 's2', public.doc201_freeze_expired_history('2026-11-15')::text;`,
      },
      check: `
        ${assert(`(SELECT result FROM public.race_results WHERE who = 's2') = '10'`, 'Jan..Oct must be frozen')}
        ${assert(`(SELECT count(*) FROM public.doc201_expired_history_items) = 0`, 'no items before November')}
        ${assert(`(SELECT returned || ':' || errors FROM public.cron_run_results WHERE job_name = 'doc201-freeze-expired-history') = '10:0'`, 'the run result must be written')}`,
      expect: 'pass' },
  ],
}
