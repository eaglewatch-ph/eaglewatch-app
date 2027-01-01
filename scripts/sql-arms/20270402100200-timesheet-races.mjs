// scripts/sql-arms/20270402100200-timesheet-races.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// EW #699: two people pressing at once on the timesheet (supabase/migrations/20270402100200_timesheet_writes.sql). One transaction of pgTAP cannot show these:
//   R1  the record is edited after the page was read: the save with the old stamp answers changed
//   R2  the record is edited while the save waits on a lock: changed; the facts are read after the last wait and `seen` comes from the same statement
//   R3  one guard and date saved as worked at two stores at once: one ok, one two_stores
//   R4  two saves of the same days in opposite order: no deadlock; one ok, one changed
//   R5  a save and merge_detachment of its store, in both orders: no deadlock, no lost day
//   R6  a check and a save at once, and a check at B with "This guard worked here" asked at A: exactly one ok
//   R7  a sound-off for the same guard and date while a save is open does not wait
//   R8  the SA's assignment ends while the save waits: 42501, no row
//   R9  a wait at A from a "here" answer is taken back while B saves its half of that answer: B is refused (waiting), the take-back waits for B's lock and
//       then puts both days back
//   R10 one batch id pressed for two half months at once: the second waits for the id, then 22023; a second session in REPEATABLE READ, its snapshot taken
//       before the wait, is refused for its isolation level
//   R11 one batch id and the same days pressed twice at once: both ok, only the one that waited says repeat, one set of history lines
//       (supabase/migrations/20270422100000_timesheet_save_says_repeat.sql, loaded after the writes migration)
// Every interleaving is forced: the holder commits only after the other session is SEEN waiting on it (or, for R7, seen finished), never after a fixed sleep,
// and each arm asserts what the waiter waited on.
//
// THE WORLD is the one the merge_detachment spec builds (20270119100200-merge-detachment-locks: every table and column the real merge body names, the real
// foreign keys to detachments), plus the columns and tables the three timesheet migrations read, the foreign keys from a sound-off and a time record to the
// guard and the store, and the real sound-off insert triggers (guard lock, store stamp, time record upsert). The merge body is the newest one, cut out of its
// migration with the later cover-up review patch applied. The timesheet migrations run as they are. Stubbed: shift arithmetic, the source-conflict and
// refusal writers and the flag recompute of the time record upsert (none of them locks a guard or a store).
import fs from 'node:fs'
import { id, slice } from './lib/kit.mjs'
import mergeLocks from './20270119100200-merge-detachment-locks.mjs'

const M = (name) => `supabase/migrations/${name}.sql`
const read = (name) => fs.readFileSync(M(name), 'utf8')
const WRITES = read('20270402100200_timesheet_writes')
const SAYS_REPEAT = read('20270422100000_timesheet_save_says_repeat')

// one function's text, from its CREATE line to the ';' after its dollar-quoted body
const fnOf = (file, name) => {
  const src = read(file)
  const at = src.search(new RegExp(`^create (or replace )?function public\\.${name}\\(`, 'im'))
  if (at < 0) throw new Error(`function ${name} not found in ${file}`)
  const rest = src.slice(at)
  const tag = /\bAS\s+(\$[a-z_]*\$)/i.exec(rest)
  const close = tag ? rest.indexOf(tag[1], tag.index + tag[0].length) : -1
  if (close < 0) throw new Error(`body of ${name} not found in ${file}`)
  return rest.slice(0, rest.indexOf(';', close + tag[1].length) + 1)
}

// merge_detachment as it is today: the newest full body, then the two text replacements of 20270307100000 (a missing anchor throws)
const mergeToday = () => {
  const from = mergeLocks.payloadFrom
  const patch = read('20270307100000_coverup_reviews_survive_rebuild')
  const text = (v) => {
    const m = new RegExp(`${v}\\s+text := \\$a\\$([\\s\\S]*?)\\$a\\$;`).exec(patch)
    if (!m) throw new Error(`merge patch text ${v} not found`)
    return m[1]
  }
  return ['2', '3'].reduce((body, n) => {
    const old = text(`v_a${n}`)
    if (body.split(old).length !== 2) throw new Error(`merge patch anchor v_a${n} is not in the body exactly once`)
    return body.replace(old, () => text(`v_n${n}`))
  }, slice(from.file, from.from, from.to))
}

// ── people, stores, days ─────────────────────────────────────────────────────
const CLIENT = id(7000), A = id(7001), B = id(7002), KEPT = id(7003), SHOP = id(7004)
const G = id(7101)
const SA_A = id(7201), SA_B = id(7202) // employee rows
const LOGIN_A = id(7901), LOGIN_B = id(7902)
const HALF = '2026-03-01', HALF_END = '2026-03-15'
const D1 = '2026-03-02', D2 = '2026-03-03', D3 = '2026-03-04'
const LATER = '2026-03-16' // the next half month, and a day in it

// what the fixture of the merge spec does not hold: the columns and tables the timesheet reads, and the keys that make a sound-off lock its guard and store
const COUNTS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].flatMap((d) => [`${d}_ds_count`, `${d}_ns_count`])
const add = (table, columns) => `ALTER TABLE public.${table} ${columns.map((c) => `ADD COLUMN IF NOT EXISTS ${c}`).join(', ')};`
const WORLD = `
${add('detachments', ['start_date date', 'end_date date', 'area text', 'ds_count integer NOT NULL DEFAULT 0', 'ns_count integer NOT NULL DEFAULT 0', 'duty_ds_start time', 'duty_ds_end time', 'duty_ns_start time', 'duty_ns_end time', 'shift_cutoff_time time', 'dar_owns_hours_from date'])}
${add('employees', ['full_name text', 'linked_user_ids uuid[]', 'start_date date'])}
${add('dtr_entries', ['hours_rendered numeric', 'hours_worked numeric(5,2)', 'time_in timestamptz', 'time_out timestamptz', 'manually_edited_at timestamptz', 'is_extension boolean NOT NULL DEFAULT false', 'is_undertime boolean NOT NULL DEFAULT false', 'confirmed_by uuid', 'confirmed_at timestamptz', 'updated_at timestamptz NOT NULL DEFAULT now()', 'flag_type text', 'time_from_schedule boolean NOT NULL DEFAULT false'])}
${add('guard_soundoffs', ['hours_rendered numeric', 'filed_on_behalf boolean NOT NULL DEFAULT false', 'submitted_by uuid'])}
${add('idof_entries', ['post_type text', 'request_type text', 'start_date date', 'end_date date', 'hours_per_day numeric', ...COUNTS.map((c) => `${c} integer NOT NULL DEFAULT 0`)])}
${add('guard_movement_reports', ['effective_date date', 'applied_seq bigint', 'returned_at timestamptz', 'applied_to_status boolean'])}
${add('duty_extensions', ['relief_arrived boolean NOT NULL DEFAULT false', 'reason text'])}
${add('undertime_reports', ['relief_arrived boolean NOT NULL DEFAULT false', 'reason text'])}
${add('branch_guard_slots', ['guard_name text'])}
${add('dar_supervisor_coverage', ['covering_employee_id uuid', 'covering_from date', 'covering_until date', 'revoked_at timestamptz'])}
${add('detachment_merges', ['merged_at timestamptz NOT NULL DEFAULT now()', 'merge_txid bigint NOT NULL DEFAULT txid_current()'])}
${add('sa_coverup_reviews', ['id uuid NOT NULL DEFAULT gen_random_uuid()'])}
ALTER TABLE public.dtr_entries ADD FOREIGN KEY (guard_id) REFERENCES public.employees(id), ADD FOREIGN KEY (store_id) REFERENCES public.stores(id);
ALTER TABLE public.guard_soundoffs ADD FOREIGN KEY (guard_id) REFERENCES public.employees(id), ADD FOREIGN KEY (store_id) REFERENCES public.stores(id);
CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[] NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'active', admin_classifications text[] NOT NULL DEFAULT '{}', full_name text);
CREATE TABLE public.admin_section_restrictions (classification text NOT NULL, section_key text NOT NULL, restricted_action text NOT NULL DEFAULT 'all', PRIMARY KEY (classification, section_key));
CREATE TABLE public.sa_client_heads (employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE, client_id uuid NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE, PRIMARY KEY (employee_id, client_id));
CREATE TABLE public.store_group_names (client_id uuid NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE, store_group integer NOT NULL, name text NOT NULL, PRIMARY KEY (client_id, store_group));
CREATE TABLE public.detachment_closures (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, detachment_id uuid NOT NULL, closed_from date NOT NULL, closed_to date NOT NULL);
CREATE TABLE public.employees_status_audit (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE, changed_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.employee_edit_history (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, employee_id uuid NOT NULL, changed_at timestamptz NOT NULL DEFAULT clock_timestamp(), changes jsonb);
`

// the sound-off insert path: the real guard lock, store stamp and time record upsert; what they call that locks no guard or store is stubbed
const SOUNDOFF = `
CREATE FUNCTION public.dar_owns_hours(uuid, date) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false $$;
CREATE FUNCTION public.prescribed_hours_for_shift(uuid, date, text) RETURNS numeric LANGUAGE sql AS $$ SELECT NULL::numeric $$;
CREATE FUNCTION public.duty_end_for_shift(uuid, date, text) RETURNS timestamptz LANGUAGE sql AS $$ SELECT NULL::timestamptz $$;
CREATE FUNCTION public.dtr_is_extension(numeric, numeric, timestamptz, timestamptz, timestamptz) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
CREATE FUNCTION public.dtr_record_source_conflict(public.dtr_entries, text, text, timestamptz, timestamptz, numeric, text) RETURNS void LANGUAGE sql AS $$ SELECT $$;
CREATE FUNCTION public.dtr_log_soundoff_refusal(uuid, date, timestamptz, timestamptz, numeric, text) RETURNS void LANGUAGE sql AS $$ SELECT $$;
CREATE FUNCTION public.recompute_dtr_flags(uuid, date) RETURNS void LANGUAGE sql AS $$ SELECT $$;
SET check_function_bodies = off;
${fnOf('20260702190000_guard_soundoffs_soft_delete', 'soundoff_work_date')}
${fnOf('20270117100700_dayoff_replaces_cell_scope', 'apply_soundoff_to_dtr')}
${fnOf('20260603120001_dtr_workdate_pht_start_anchored', 'upsert_dtr_from_soundoff')}
${fnOf('20270105110100_guard_soundoff_one_store_db', 'guard_soundoffs_lock_guard')}
${fnOf('20270105110400_guard_soundoff_store_from_post', 'guard_soundoffs_store_from_post_mark')}
${fnOf('20270112100400_no_post_dayoff_home_store', 'guard_soundoffs_store_from_post')}
CREATE TRIGGER a0_guard_soundoff_lock_trg BEFORE INSERT ON public.guard_soundoffs FOR EACH ROW EXECUTE FUNCTION public.guard_soundoffs_lock_guard();
CREATE TRIGGER guard_soundoffs_store_from_post_0_trg BEFORE INSERT OR UPDATE OF detachment_id, type ON public.guard_soundoffs FOR EACH ROW EXECUTE FUNCTION public.guard_soundoffs_store_from_post_mark();
CREATE TRIGGER guard_soundoffs_store_from_post_trg BEFORE INSERT OR UPDATE OF detachment_id, type ON public.guard_soundoffs FOR EACH ROW EXECUTE FUNCTION public.guard_soundoffs_store_from_post();
CREATE TRIGGER trg_upsert_dtr AFTER INSERT ON public.guard_soundoffs FOR EACH ROW EXECUTE FUNCTION public.upsert_dtr_from_soundoff();
`

const takeStamp = (key, login, store, half = HALF) =>
  `INSERT INTO public.stamps SELECT '${key}', public.timesheet_read('${login}', ARRAY['${store}']::uuid[], DATE '${half}') -> 0 ->> 'stamp' ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v;`
const stamp = (key) => `(SELECT v FROM public.stamps WHERE k = '${key}')`

const template = `
${fnOf('20261012200000_admin_tier_helpers', 'has_admin_tier_role')}
${fnOf('20261121100000_historical_served_stores', 'detachment_served_on')}
${fnOf('20260727170000_undated_exit_single_source', 'exit_backfill_date')}
${fnOf('20260727170000_undated_exit_single_source', 'is_undated_exit')}
${SOUNDOFF}
${mergeToday()}
${read('20270402100050_timesheet_tables')}
${read('20270402100100_timesheet_reads')}

INSERT INTO public.clients (id, name) VALUES ('${CLIENT}', 'Synthetic client');
INSERT INTO public.timesheet_clients (client_id) VALUES ('${CLIENT}');
INSERT INTO public.detachments (id, name, client_id) VALUES ('${A}', 'Store A', '${CLIENT}'), ('${B}', 'Store B', '${CLIENT}'), ('${KEPT}', 'Store Kept', '${CLIENT}');
INSERT INTO public.stores (id, name, detachment_id) VALUES ('${SHOP}', 'Shop A', '${A}');
INSERT INTO public.profiles (id, roles) VALUES ('${LOGIN_A}', ARRAY['sa']), ('${LOGIN_B}', ARRAY['sa']);
INSERT INTO public.employees (id, full_name, employee_type, status, user_id) VALUES ('${SA_A}', 'Assistant A', 'sa', 'on_duty', '${LOGIN_A}'), ('${SA_B}', 'Assistant B', 'sa', 'on_duty', '${LOGIN_B}');
INSERT INTO public.employees (id, full_name, employee_type, status, detachment_id) VALUES ('${G}', 'Guard One', 'guard', 'on_duty', '${A}');
INSERT INTO public.detachment_supervisors (detachment_id, employee_id, position) VALUES ('${A}', '${SA_A}', 'Security Assistant'), ('${B}', '${SA_B}', 'Security Assistant');
INSERT INTO public.dtr_entries (guard_id, detachment_id, work_date, status, shift, hours_worked, source) VALUES ('${G}', '${A}', DATE '${D1}', 'present', 'DS', 9, 'manual');

CREATE TABLE public.stamps (k text PRIMARY KEY, v text NOT NULL);
GRANT SELECT, INSERT, UPDATE ON public.stamps TO service_role;
GRANT SELECT, INSERT ON public.race_results TO service_role;
${takeStamp('A', LOGIN_A, A)}
`

// ── the calls ────────────────────────────────────────────────────────────────
const day = (date, { hours = 12, how = 'filled', reason = null, known_by = how === 'filled' ? 'visited' : null } = {}) =>
  ({ guard_id: G, work_date: date, kind: 'worked', shift: 'DS', hours, how, reason, known_by, note: null, over_order: false, expect_version: null })
let batch = 0
const save = (login, store, stampKey, days, half = HALF, press = id(8000 + ++batch)) =>
  `public.timesheet_save_days('${login}', '${store}', DATE '${half}', ${stamp(stampKey)}, '${JSON.stringify(days)}'::jsonb, '[]'::jsonb, '${press}')`
// G's record of D1 (9 hours) kept as the page showed it
const keepD1 = () => save(LOGIN_A, A, 'A', [day(D1, { hours: 9, how: 'kept' })])
const fill = (login, store, key, ...dates) => save(login, store, key, dates.map((d) => day(d)))

// run a call as the app does (service_role) and keep its reply, or its error, as session `s`
// A forced wait that gives up inside the call (the mid-save trigger, the facts gate) is raised again: stored, the case would only report a missing wait.
const record = (s, expr) => `SET ROLE service_role;
DO $e$ BEGIN
  BEGIN INSERT INTO public.race_results SELECT '${s}', (${expr})::text;
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'race did not happen%' THEN RAISE; END IF;
    INSERT INTO public.race_results VALUES ('${s}', SQLSTATE || ' ' || SQLERRM); END;
END $e$;
RESET ROLE;`
const merge = (s) => `DO $e$ BEGIN
  BEGIN PERFORM public.merge_detachment('${A}', '${KEPT}'); INSERT INTO public.race_results VALUES ('${s}', 'ok');
  EXCEPTION WHEN OTHERS THEN INSERT INTO public.race_results VALUES ('${s}', SQLSTATE || ' ' || SQLERRM); END;
END $e$;`

// ── forcing the interleaving ─────────────────────────────────────────────────
// Every forced wait below polls this often, 0.1 s apart (about 30 s). A loop ends as soon as what it waits for is seen, so a normal run is no slower; the window
// is only for a session that starts late on a busy machine. The session cap (sessionTimeoutMs, at the end) is raised to fit two such waits in a row.
const POLLS = 300
// the other session starts only once the first one sits in a wait loop of this file (pg_sleep)
const sleeping = (who) => `DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..${POLLS} LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = '${who}' AND a.wait_event = 'PgSleep') THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race setup: ${who} never reached its wait';
END $g$;`
// the holder goes on once race_s2 is seen waiting on a lock it holds (the wait event is kept) or has already finished ('done')
const untilBlockedBody = `FOR i IN 1..${POLLS} LOOP
    PERFORM pg_stat_clear_snapshot();
    SELECT a.wait_event INTO v FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND a.wait_event_type = 'Lock' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid));
    IF v IS NULL AND EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2') THEN v := 'done'; END IF;
    EXIT WHEN v IS NOT NULL;
    PERFORM pg_sleep(0.1);
  END LOOP;
  IF v IS NULL THEN
    PERFORM pg_stat_clear_snapshot();
    RAISE EXCEPTION 'race did not happen: s2 neither waited for s1 nor finished (s2: %)',
      coalesce((SELECT concat_ws(' ', a.state, a.wait_event_type, a.wait_event) FROM pg_stat_activity a WHERE a.application_name = 'race_s2' LIMIT 1), 'not connected');
  END IF;
  INSERT INTO public.race_results VALUES ('wait', v);`
const untilBlocked = `DO $w$ DECLARE i int; v text; BEGIN
  ${untilBlockedBody}
END $w$;`
// s1 takes its locks (`hold`), waits for s2 to run into them, does `then` and commits
const race = ({ hold, then = '', other }) => ({ s1: `BEGIN;\n${hold}\n${untilBlocked}\n${then}\nCOMMIT;`, s2: `${sleeping('race_s1')}\n${other}` })
// s1 stops INSIDE its save, between the first day row and the second, until s2 waits on it: both sessions are then in the middle of their work. BEFORE, not
// AFTER: an AFTER row trigger runs when the whole statement is done, so one INSERT of two rows would not be paused between them.
const midSave = `CREATE FUNCTION public.race_mid_save() RETURNS trigger LANGUAGE plpgsql AS $f$ DECLARE i int; v text; n int; BEGIN
  IF current_setting('application_name') <> 'race_s1' THEN RETURN NEW; END IF;
  n := coalesce(nullif(current_setting('race.rows', true), ''), '0')::int + 1;
  PERFORM set_config('race.rows', n::text, true);
  IF n = 2 THEN
    ${untilBlockedBody}
  END IF;
  RETURN NEW;
END $f$;
CREATE TRIGGER race_mid_save BEFORE INSERT ON public.timesheet_days FOR EACH ROW EXECUTE FUNCTION public.race_mid_save();`
const midRace = (first, other) => ({ s1: `BEGIN;\n${first}\nCOMMIT;`, s2: `${sleeping('race_s1')}\n${other}` })

// what another save of the same store and half month holds
const storeLock = `SELECT pg_advisory_xact_lock(hashtextextended('timesheet:${A}:${HALF}', 0));`
// what an employee writer that changes a key holds; a save takes this row FOR KEY SHARE before it reads
const guardRow = `SELECT 1 FROM public.employees WHERE id = '${G}' FOR UPDATE;`
const editRecord = `UPDATE public.dtr_entries SET hours_worked = 10, manually_edited_at = now() WHERE guard_id = '${G}' AND work_date = DATE '${D1}';`

// ── the assertions ───────────────────────────────────────────────────────────
const is = (query, want, label) => `DO $t$ DECLARE v text; BEGIN
  v := (${query})::text;
  IF v IS DISTINCT FROM '${want}' THEN RAISE EXCEPTION '${label}: wanted ${want}, got %', coalesce(v, 'nothing'); END IF;
END $t$;`
const outcome = (s) => `SELECT outcome FROM public.race_results WHERE session = '${s}'`
// status and why of a reply; an error stays as it is
const answered = (s, want) => is(`SELECT CASE WHEN outcome LIKE '{%' THEN concat_ws(' ', outcome::jsonb ->> 'status', outcome::jsonb ->> 'why') ELSE outcome END FROM public.race_results WHERE session = '${s}'`, want, `the reply of ${s}`)
const answeredOneOf = (s, ...wants) => is(`SELECT CASE WHEN concat_ws(' ', outcome::jsonb ->> 'status', outcome::jsonb ->> 'why') IN (${wants.map((w) => `'${w}'`).join(', ')}) THEN 'yes' ELSE outcome END FROM public.race_results WHERE session = '${s}'`, 'yes', `the reply of ${s}`)
const waitedOn = (...events) => is(`SELECT CASE WHEN outcome IN (${events.map((e) => `'${e}'`).join(', ')}) THEN 'yes' ELSE outcome END FROM public.race_results WHERE session = 'wait'`, 'yes', `s2 did not wait on ${events.join(' or ')}`)
const ROW_LOCK = ['transactionid', 'tuple']
const storeName = `CASE detachment_id WHEN '${A}' THEN 'A' WHEN '${B}' THEN 'B' WHEN '${KEPT}' THEN 'Kept' END`
const daysAre = (want) => is(`SELECT coalesce(string_agg(concat_ws(' ', ${storeName}, work_date, kind, trim_scale(hours)), ', ' ORDER BY detachment_id, work_date), '') FROM public.timesheet_days`, want, 'the saved days')
const logLines = (want) => is(`SELECT count(*) FROM public.timesheet_log WHERE guard_id IS NOT NULL`, want, 'the history lines')
const nothingSaved = `${daysAre('')}\n${logLines(0)}`
const movedIs = (date, want) => is(`SELECT e ->> 'moved' FROM jsonb_array_elements(public.timesheet__facts('${A}', DATE '${HALF}') -> 'days') e WHERE e ->> 'work_date' = '${date}'`, want, `moved of the saved day ${date}`)

// ── R2: a gate between the facts statement and the writes (a test-only patch of the live function; a missing anchor fails the arm) ──
const patchSave = (pattern, to, label) => `DO $p$ DECLARE d text; n text; BEGIN
  SELECT pg_get_functiondef(p.oid) INTO d FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'timesheet_save_days';
  n := regexp_replace(d, $re$${pattern}$re$, $to$${to}$to$, 'g');
  IF n IS NOT DISTINCT FROM d THEN RAISE EXCEPTION '${label}: anchor not found in timesheet_save_days'; END IF;
  EXECUTE n;
END $p$;`
const factsGate = `CREATE FUNCTION public.race_gate() RETURNS void LANGUAGE plpgsql AS $g$ DECLARE i int; BEGIN
  FOR i IN 1..${POLLS} LOOP
    IF EXISTS (SELECT 1 FROM public.race_results WHERE session = 'edit') THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: the edit never committed';
END $g$;
${patchSave('(v_facts\\s*:=\\s*public\\.timesheet__facts\\([^;]*;)', '\\1 PERFORM public.race_gate();', 'the gate')}`
const secondStatement = patchSave('public\\.timesheet__seen\\(\\s*v_facts', 'public.timesheet__seen(public.timesheet__facts(p_detachment, p_half_start)', 'the control')
// s2 saves and stops at the gate; s1 then edits the record and commits; s2 goes on
const editAfterFacts = { s1: `${sleeping('race_s2')}\nBEGIN;\n${editRecord}\nINSERT INTO public.race_results VALUES ('edit', 'done');\nCOMMIT;`, s2: record('s2', keepD1()) }

// ── R6: check, and "This guard worked here" ──────────────────────────────────
// Store B has one guard-day: G's record of D2 (G's own store is A). `takeStamp` after it, both sides read the same world.
const recordAtB = `INSERT INTO public.dtr_entries (guard_id, detachment_id, work_date, status, shift, hours_worked, source) VALUES ('${G}', '${B}', DATE '${D2}', 'present', 'DS', 12, 'manual');
${takeStamp('A', LOGIN_A, A)}
${takeStamp('B', LOGIN_B, B)}`
const checkB = `public.timesheet_check_store('${LOGIN_B}', '${B}', DATE '${HALF}', ${stamp('B')}, '${JSON.stringify([day(D2, { how: 'record' })])}'::jsonb, '${JSON.stringify({ [D2]: { ds: { n: 1, h: 12 }, ns: { n: 0, h: 0 } } })}'::jsonb)`
const saveB = () => save(LOGIN_B, B, 'B', [day(D2, { hours: 11, how: 'changed', reason: 'wrong_entry' })])
const askA = `public.timesheet_ask('${LOGIN_A}', '${A}', DATE '${HALF}', ${stamp('A')}, 'two_stores', '${G}', DATE '${D2}', NULL, NULL, NULL, '[]'::jsonb)`
const periodBIs = (want) => is(`SELECT coalesce((SELECT status FROM public.timesheet_periods WHERE detachment_id = '${B}' AND half_start = DATE '${HALF}'), 'none')`, want, 'the half month of B')
const requests = (want) => is(`SELECT count(*) FROM public.timesheet_requests`, want, 'the requests')

// ── R9: the other half of a "here" answer ────────────────────────────────────
// The two days a "here" answer leaves when the hours wait: A's worked day above the order, B's "worked elsewhere", one batch, their history lines and the
// request. Then the take-back at A, which puts both back and so needs B's lock as well.
const HERE_BATCH = id(8900), HERE_ASK = id(8901)
const hereWaiting = `INSERT INTO public.dtr_entries (guard_id, detachment_id, work_date, status, shift, hours_worked, source) VALUES ('${G}', '${B}', DATE '${D2}', 'present', 'DS', 9, 'manual');
INSERT INTO public.timesheet_days (detachment_id, guard_id, work_date, kind, shift, hours, how, reason, needs, seen, batch_id, saved_by) VALUES
  ('${A}', '${G}', DATE '${D2}', 'worked', 'DS', 12.5, 'changed', 'two_stores', ARRAY['over_order'], '{"record": null, "elsewhere": []}', '${HERE_BATCH}', '${LOGIN_A}'),
  ('${B}', '${G}', DATE '${D2}', 'other_store', NULL, NULL, 'changed', 'two_stores', '{}', '{"record": null, "elsewhere": []}', '${HERE_BATCH}', '${LOGIN_A}');
INSERT INTO public.timesheet_log (actor, action, detachment_id, half_start, batch_id, guard_id, work_date, new)
SELECT '${LOGIN_A}', 'answer:here', t.detachment_id, DATE '${HALF}', t.batch_id, t.guard_id, t.work_date, to_jsonb(t) FROM public.timesheet_days t;
INSERT INTO public.timesheet_requests (id, detachment_id, half_start, kind, work_date, shift, with_days, asked_by) VALUES ('${HERE_ASK}', '${A}', DATE '${HALF}', 'over_order', DATE '${D2}', 'DS', true, '${LOGIN_A}');
${takeStamp('B', LOGIN_B, B)}`
const saveHalfAtB = () => save(LOGIN_B, B, 'B', [{ ...day(D2, { how: 'kept' }), kind: 'other_store', shift: null, hours: null, expect_version: 1 }])
const takeBackAtA = `public.timesheet_take_back('${LOGIN_A}', '${HERE_ASK}')`

// ── R10: one batch id, two half months ───────────────────────────────────────
const ONE_ID = id(8950)

// ── R7: what a sound-off does while the save is open ─────────────────────────
// the real insert path (Start, then End), then the row locks a sound-off writer or an employee / store edit takes beside it: none of them may wait for the save
const soundOff = `DO $e$ BEGIN
  BEGIN
    INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${G}', '${A}', 'DS', 'start', TIMESTAMPTZ '${D2} 07:00+08');
    INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at, hours_rendered) VALUES ('${G}', '${A}', 'DS', 'end', TIMESTAMPTZ '${D2} 19:00+08', 12);
    PERFORM 1 FROM public.employees WHERE id = '${G}' FOR SHARE;
    PERFORM 1 FROM public.employees WHERE id = '${G}' FOR NO KEY UPDATE;
    PERFORM 1 FROM public.detachments WHERE id = '${A}' FOR NO KEY UPDATE;
    INSERT INTO public.race_results VALUES ('s2', 'ok');
  EXCEPTION WHEN OTHERS THEN INSERT INTO public.race_results VALUES ('s2', SQLSTATE || ' ' || SQLERRM); END;
END $e$;`

const endAssignment = `DELETE FROM public.detachment_supervisors WHERE detachment_id = '${A}' AND employee_id = '${SA_A}';`
const freshA = takeStamp('A', LOGIN_A, A)
const saveD1First = `SELECT ${keepD1()};\n${freshA}`

const arms = [
  {
    name: 'FIXTURE: the three migrations are in and the SA of A reads the store: level, the guard on the list, the record',
    check: `${is(`SELECT concat_ws(' ', r ->> 'level', r ->> 'can_write', r -> 'facts' -> 'roster' -> 0 ->> 'guard_id', r -> 'facts' -> 'records' -> 0 ->> 'hours_worked', length(r ->> 'stamp')) FROM (SELECT public.timesheet_read('${LOGIN_A}', ARRAY['${A}']::uuid[], DATE '${HALF}') -> 0 AS r) x`,
      `sa true ${G} 9.00 32`, 'the read')}`,
    expect: 'pass',
  },

  // ── R1, R2: the record moves under the page ────────────────────────────────
  {
    name: 'R1: the record edit commits after the read; the save with the old stamp answers changed and writes nothing',
    race: {
      s1: `${takeStamp('r1', LOGIN_A, A)}
DO $w$ DECLARE i int; BEGIN FOR i IN 1..${POLLS} LOOP
  IF EXISTS (SELECT 1 FROM public.race_results WHERE session = 'edit') THEN RETURN; END IF; PERFORM pg_sleep(0.1);
END LOOP; RAISE EXCEPTION 'race did not happen: the edit never committed'; END $w$;
${record('s1', save(LOGIN_A, A, 'r1', [day(D1, { hours: 9, how: 'kept' })]))}`,
      s2: `DO $w$ DECLARE i int; BEGIN FOR i IN 1..${POLLS} LOOP
  IF EXISTS (SELECT 1 FROM public.stamps WHERE k = 'r1') THEN RETURN; END IF; PERFORM pg_sleep(0.1);
END LOOP; RAISE EXCEPTION 'race did not happen: s1 never read'; END $w$;
BEGIN; ${editRecord} INSERT INTO public.race_results VALUES ('edit', 'done'); COMMIT;`,
    },
    check: `${answered('s1', 'changed')}\n${nothingSaved}`,
    expect: 'pass',
  },
  ...[['the lock of the store and half month', storeLock, ['advisory']], ['the guard row', guardRow, ROW_LOCK]].map(([what, hold, events]) => ({
    name: `R2: the record edit commits while the save waits on ${what}; changed, nothing written (the facts are read after the wait)`,
    race: race({ hold, then: editRecord, other: record('s2', keepD1()) }),
    check: `${waitedOn(...events)}\n${answered('s2', 'changed')}\n${nothingSaved}`,
    expect: 'pass',
  })),
  {
    name: 'R2: the edit commits between the facts statement and the write: saved, and it says moved (seen comes from the facts the stamp was compared with)',
    inject: factsGate,
    race: editAfterFacts,
    check: `${answered('s2', 'ok')}\n${daysAre(`A ${D1} worked 9`)}\n${movedIs(D1, 'true')}`,
    expect: 'pass',
  },
  {
    name: 'R2 CONTROL (a copy that builds seen in a second statement): the same edit, and the day is saved with moved = false although its hours came from the old record (the bug)',
    inject: `${factsGate}\n${secondStatement}`,
    race: editAfterFacts,
    check: `${answered('s2', 'ok')}\n${daysAre(`A ${D1} worked 9`)}\n${movedIs(D1, 'false')}`,
    expect: 'pass',
  },

  // ── R3, R4: two saves ──────────────────────────────────────────────────────
  {
    name: 'R3: one guard and date saved as worked at two stores at once: the second waits on the first row, then one ok, one two_stores',
    inject: `INSERT INTO public.timesheet_guards (detachment_id, guard_id, from_date, to_date, added_by) VALUES ('${B}', '${G}', DATE '${HALF}', DATE '${HALF_END}', '${LOGIN_B}');
${freshA}
${takeStamp('B', LOGIN_B, B)}`,
    race: race({ hold: record('s1', fill(LOGIN_A, A, 'A', D2)), other: record('s2', fill(LOGIN_B, B, 'B', D2)) }),
    check: `${waitedOn(...ROW_LOCK)}\n${answered('s1', 'ok')}\n${answered('s2', 'two_stores')}\n${daysAre(`A ${D2} worked 12`)}\n${logLines(1)}`,
    expect: 'pass',
  },
  {
    name: 'R4: two saves of the same two days in opposite order, the first held between its rows: the second waits for the store, no 40P01, one ok, one changed',
    inject: midSave,
    race: midRace(record('s1', fill(LOGIN_A, A, 'A', D2, D3)), record('s2', fill(LOGIN_A, A, 'A', D3, D2))),
    check: `${waitedOn('advisory')}\n${answered('s1', 'ok')}\n${answered('s2', 'changed')}\n${daysAre(`A ${D2} worked 12, A ${D3} worked 12`)}\n${logLines(2)}`,
    expect: 'pass',
  },

  // ── R5: a store merge ──────────────────────────────────────────────────────
  {
    name: 'R5: a save is between its rows when the store is merged away: the merge waits, both finish, every day is at the kept store',
    inject: `${saveD1First}\n${midSave}`,
    race: midRace(record('s1', fill(LOGIN_A, A, 'A', D2, D3)), merge('s2')),
    check: `${waitedOn(...ROW_LOCK)}\n${answered('s1', 'ok')}\n${is(outcome('s2'), 'ok', 'the merge')}
${daysAre(`Kept ${D1} worked 9, Kept ${D2} worked 12, Kept ${D3} worked 12`)}
${is(`SELECT count(*) FROM public.detachments WHERE id = '${A}'`, 0, 'the merged store')}`,
    expect: 'pass',
  },
  {
    name: 'R5: the merge holds its locks when the save arrives: the save waits, then answers changed and writes nothing; the day saved before is at the kept store',
    inject: saveD1First,
    race: race({ hold: merge('s1'), other: record('s2', fill(LOGIN_A, A, 'A', D2, D3)) }),
    check: `${waitedOn(...ROW_LOCK)}\n${is(outcome('s1'), 'ok', 'the merge')}\n${answered('s2', 'changed')}\n${daysAre(`Kept ${D1} worked 9`)}\n${logLines(1)}`,
    expect: 'pass',
  },

  // ── R6: a check ────────────────────────────────────────────────────────────
  {
    name: 'R6: a check is in flight, a save of the same store arrives: it waits, then changed; the store is checked',
    inject: recordAtB,
    race: race({ hold: record('s1', checkB), other: record('s2', saveB()) }),
    check: `${waitedOn('advisory')}\n${answered('s1', 'ok')}\n${answered('s2', 'changed')}\n${daysAre(`B ${D2} worked 12`)}\n${periodBIs('checked')}`,
    expect: 'pass',
  },
  {
    name: 'R6: a save is in flight, the check arrives: it waits, then changed; the store is not checked',
    inject: recordAtB,
    race: race({ hold: record('s1', saveB()), other: record('s2', checkB) }),
    check: `${waitedOn('advisory')}\n${answered('s1', 'ok')}\n${answered('s2', 'changed')}\n${daysAre(`B ${D2} worked 11`)}\n${periodBIs('none')}`,
    expect: 'pass',
  },
  {
    name: 'R6: a check at B is in flight, "This guard worked here" is asked at A about its day: the question waits for B, then changed; no request',
    inject: recordAtB,
    race: race({ hold: record('s1', checkB), other: record('s2', askA) }),
    check: `${waitedOn('advisory')}\n${answered('s1', 'ok')}\n${answered('s2', 'changed')}\n${requests(0)}\n${periodBIs('checked')}`,
    expect: 'pass',
  },
  {
    name: 'R6: "This guard worked here" is in flight at A, the check of B arrives: it waits, then does not check; the request is there',
    inject: recordAtB,
    race: race({ hold: record('s1', askA), other: record('s2', checkB) }),
    check: `${waitedOn('advisory')}\n${answered('s1', 'ok')}\n${answeredOneOf('s2', 'changed', 'refused waiting')}\n${requests(1)}\n${periodBIs('none')}\n${daysAre('')}`,
    expect: 'pass',
  },

  // ── R7, R8 ─────────────────────────────────────────────────────────────────
  {
    name: 'R7: while a save is open, a sound-off for the same guard and date is written without waiting; the saved day then says moved',
    race: race({ hold: record('s1', fill(LOGIN_A, A, 'A', D2)), other: soundOff }),
    check: `${is(`SELECT outcome FROM public.race_results WHERE session = 'wait'`, 'done', 'the sound-off waited for the save')}\n${answered('s1', 'ok')}\n${is(outcome('s2'), 'ok', 'the sound-off')}
${is(`SELECT concat_ws(' ', status, source, trim_scale(hours_rendered)) FROM public.dtr_entries WHERE guard_id = '${G}' AND work_date = DATE '${D2}'`, 'present soundoff 12', 'the time record')}
${movedIs(D2, 'true')}`,
    expect: 'pass',
  },
  ...[['the lock of the store and half month', storeLock, ['advisory']], ['the guard row', guardRow, ROW_LOCK]].map(([what, hold, events]) => ({
    name: `R8: the SA's assignment to the store ends while the save waits on ${what}: 42501, no row`,
    race: race({ hold, then: endAssignment, other: record('s2', keepD1()) }),
    check: `${waitedOn(...events)}\n${answered('s2', '42501 timesheet_not_allowed')}\n${nothingSaved}`,
    expect: 'pass',
  })),

  // ── R9: the other store of a "here" answer ─────────────────────────────────
  {
    name: 'R9: B saves its half of a "here" answer while the wait at A is taken back: B is refused (waiting), the take-back waits for B\'s lock, then both days go',
    inject: hereWaiting,
    race: race({ hold: record('s1', saveHalfAtB()), other: record('s2', takeBackAtA) }),
    check: `${waitedOn('advisory')}\n${answered('s1', 'refused waiting')}\n${answered('s2', 'ok')}\n${daysAre('')}`,
    expect: 'pass',
  },

  // ── R10: a batch id names one press ────────────────────────────────────────
  {
    name: 'R10: one batch id pressed for two half months at once: the second waits for the id, then 22023; only the first is written',
    inject: takeStamp('later', LOGIN_A, A, LATER),
    race: race({ hold: record('s1', save(LOGIN_A, A, 'A', [day(D2)], HALF, ONE_ID)), other: record('s2', save(LOGIN_A, A, 'later', [day(LATER)], LATER, ONE_ID)) }),
    check: `${waitedOn('advisory')}\n${answered('s1', 'ok')}\n${answered('s2', '22023 timesheet_save_days: a batch belongs to one press')}
${daysAre(`A ${D2} worked 12`)}\n${logLines(1)}`,
    expect: 'pass',
  },
  {
    // the SELECT takes the snapshot, so after the wait s2 would not see the first press's history lines and would write the second half month under the same id
    name: 'R10: the same with the second session in REPEATABLE READ: refused for its isolation level; only the first is written',
    inject: takeStamp('later', LOGIN_A, A, LATER),
    race: race({
      hold: record('s1', save(LOGIN_A, A, 'A', [day(D2)], HALF, ONE_ID)),
      other: `BEGIN ISOLATION LEVEL REPEATABLE READ;\nSELECT count(*) FROM public.timesheet_log;\n${record('s2', save(LOGIN_A, A, 'later', [day(LATER)], LATER, ONE_ID))}\nCOMMIT;`,
    }),
    check: `${waitedOn('advisory')}\n${answered('s1', 'ok')}\n${answered('s2', '22023 timesheet: a write needs a read committed transaction')}
${daysAre(`A ${D2} worked 12`)}\n${logLines(1)}`,
    expect: 'pass',
  },

  // ── R11: the same press twice ──────────────────────────────────────────────
  {
    name: 'R11: one batch id and the same days pressed twice at once: the second waits for the id, both answer ok, only the second says repeat; one set of history lines',
    race: race({
      hold: record('s1', save(LOGIN_A, A, 'A', [day(D2), day(D3)], HALF, ONE_ID)),
      other: record('s2', save(LOGIN_A, A, 'A', [day(D2), day(D3)], HALF, ONE_ID)),
    }),
    check: `${waitedOn('advisory')}\n${answered('s1', 'ok')}\n${answered('s2', 'ok')}
${is(`SELECT string_agg(concat_ws(' ', session, coalesce(outcome::jsonb ->> 'repeat', 'fresh')), ', ' ORDER BY session) FROM public.race_results WHERE session IN ('s1', 's2')`, 's1 fresh, s2 true', 'who says repeat')}
${daysAre(`A ${D2} worked 12, A ${D3} worked 12`)}\n${logLines(2)}`,
    expect: 'pass',
  },
]

export default {
  fixture: `${mergeLocks.fixture}\n${WORLD}`,
  template,
  payload: `${WRITES}\n${SAYS_REPEAT}`,
  arms,
  // a session can wait through two windows in a row (its own start and the other session's); the runner's 60 s cap would kill it first and hide what it was doing
  sessionTimeoutMs: 120_000,
}
