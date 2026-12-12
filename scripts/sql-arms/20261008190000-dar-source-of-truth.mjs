// -- replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// sql-arms: DAR is the source of truth at DAR sites (20261008190000).
// Run: npm run verify:sql-arms -- scripts/sql-arms/20261008190000-dar-source-of-truth.mjs
import fs from 'node:fs'

const payload = fs.readFileSync('supabase/migrations/20261008190000_dar_source_of_truth.sql', 'utf8')
const liveDefs = fs.readFileSync('scripts/sql-arms/fixtures/20261008-dar-source-live-defs.sql', 'utf8')

const D1 = 'd0000000-0000-4000-8000-0000000000d1' // DAR site, owned from 2026-10-01
const D2 = 'd0000000-0000-4000-8000-0000000000d2' // plain site
const D3 = 'd0000000-0000-4000-8000-0000000000d3' // DAR enabled, not switched over (NULL date)
const G1 = 'a0000000-0000-4000-8000-000000000001'
const G2 = 'a0000000-0000-4000-8000-000000000002'
const P1 = 'b0000000-0000-4000-8000-000000000001'
const P2 = 'b0000000-0000-4000-8000-000000000002'
const U1 = 'c0000000-0000-4000-8000-000000000001' // admin
const U2 = 'c0000000-0000-4000-8000-000000000002' // SA
const U3 = 'c0000000-0000-4000-8000-000000000003' // supervisor
const D4 = 'd0000000-0000-4000-8000-0000000000d4' // backfill/idempotency only: already has a date
const D5 = 'd0000000-0000-4000-8000-0000000000d5' // backfill only: amended DAR in the window

// md5(prosrc) of the 12 live functions on the e2e-ci stack (== prod 2026-10-08).
const LIVE_MD5 = {
  apply_soundoff_to_dtr: 'fc115f3905d3f3a256b25cac1124ef6f',
  dar_apply_entry_to_dtr: '67b3318073b745f4cac96a5ff9aa4edd',
  dar_code_propagates_to_dtr: 'c92a0ad8c5a21b4c92d005d343731e80',
  dar_reconcile_orphan_dtr: '5c9f8428d7a1dcb985f4d725dd9e5c30',
  dtr_note_incoming_source: '8b28338de58ead8a98a741d4a9429d6c',
  dtr_record_source_conflict: '11c2eae7e83133dfd84dba32b449b65e',
  recompute_dtr_flags: '983f5fb33b2a24442c9aad6ab57cb59a',
  rederive_dtr_cell: 'a6095facbecb9346c5eb12c184b4dd22',
  soundoff_work_date: 'efe2e25b2663ced782a707cdc6a3542e',
  trg_recompute_dtr_flags: 'c189200c9c2311487220f49d80ce1615',
  upsert_dtr_from_dar: '6a2b841a2fd59b2d39171e149933d884',
  upsert_dtr_from_soundoff: '85ad264bb97af1f70089ffb64e7fecae',
}

const fixture = `
CREATE SCHEMA IF NOT EXISTS auth;
GRANT USAGE ON SCHEMA auth, public TO authenticated, anon, service_role;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT NULLIF(NULLIF(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub', '')::uuid $$;
GRANT EXECUTE ON FUNCTION auth.uid() TO authenticated, anon, service_role;
CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[] NOT NULL DEFAULT '{}');
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT true $$;
GRANT EXECUTE ON FUNCTION public.is_active_user() TO authenticated;
CREATE TABLE public.employees (id uuid PRIMARY KEY, full_name text);
CREATE TABLE public.detachments (
  id uuid PRIMARY KEY, name text, is_dar_enabled boolean NOT NULL DEFAULT false,
  dar_enabled_at timestamptz, dar_enabled_by_user_id uuid);
CREATE TABLE public.dar_status_codes (code text PRIMARY KEY, counts_as_present boolean NOT NULL,
  dtr_status text, propagates_to_dtr boolean NOT NULL);
INSERT INTO public.dar_status_codes VALUES
  ('present',true,'present',true),('AUGMENT',true,'present',true),('day_off',false,'day_off',true),
  ('VL',false,'leave',true),('AWOL',false,'absent',true),('BORROWED',false,NULL,false);
CREATE TABLE public.dtr_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), guard_id uuid NOT NULL, store_id uuid,
  work_date date NOT NULL, time_in timestamptz, time_out timestamptz, hours_worked numeric,
  status text, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  hours_rendered numeric, is_extension boolean DEFAULT false, confirmed_by uuid, confirmed_at timestamptz,
  detachment_id uuid, manually_edited_by uuid, manually_edited_at timestamptz, edit_reason_code text,
  edit_reason_detail text, flag_type text, shift text, is_undertime boolean DEFAULT false,
  source text NOT NULL DEFAULT 'soundoff', time_from_schedule boolean NOT NULL DEFAULT false,
  source_conflict_at timestamptz, UNIQUE (guard_id, work_date));
CREATE TABLE public.dtr_source_conflicts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), guard_id uuid NOT NULL, work_date date NOT NULL,
  detachment_id uuid, from_source text NOT NULL, to_source text NOT NULL, resolution text NOT NULL,
  was_manually_edited boolean NOT NULL DEFAULT false, prior_time_in timestamptz, prior_time_out timestamptz,
  prior_hours_worked numeric, prior_status text, prior_updated_at timestamptz, new_time_in timestamptz,
  new_time_out timestamptz, new_hours_worked numeric, new_status text, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.guard_soundoffs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), guard_id uuid NOT NULL, store_id uuid, detachment_id uuid,
  shift text, type text NOT NULL, submitted_at timestamptz NOT NULL, hours_rendered numeric,
  updated_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz);
CREATE TABLE public.dar_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), detachment_id uuid NOT NULL, post_id uuid NOT NULL,
  work_date date NOT NULL, shift text NOT NULL, guard_id uuid, time_in timestamptz, time_out timestamptz,
  status_code text NOT NULL, signed_by_supervisor_id uuid, signed_at timestamptz, unmanned_reason text,
  photo_urls text[] NOT NULL DEFAULT '{}', notes text, draft_or_submitted text NOT NULL DEFAULT 'draft',
  updated_at timestamptz NOT NULL DEFAULT now(), created_at timestamptz NOT NULL DEFAULT now(),
  updated_by_user_id uuid, time_from_schedule boolean NOT NULL DEFAULT false,
  UNIQUE (detachment_id, work_date, post_id, shift));
-- Session-role grants so authenticated-role arms exercise the real guards (fixture tables have no RLS).
GRANT SELECT, INSERT, UPDATE, DELETE ON public.detachments, public.dtr_entries, public.dar_entries, public.guard_soundoffs TO authenticated;
GRANT SELECT ON public.profiles, public.employees, public.dar_status_codes, public.dtr_source_conflicts TO authenticated;
-- Stubs for helpers the live bodies call but this test does not exercise.
CREATE FUNCTION public.prescribed_hours_for_shift(uuid, date, text) RETURNS numeric LANGUAGE sql STABLE AS $$ SELECT 12::numeric $$;
CREATE FUNCTION public.duty_end_for_shift(uuid, date, text) RETURNS timestamptz LANGUAGE sql STABLE AS $$ SELECT NULL::timestamptz $$;
CREATE FUNCTION public.dtr_is_extension(numeric, numeric, timestamptz, timestamptz, timestamptz) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$ SELECT false $$;
-- NULL = "nothing authorised that day" → recompute_dtr_flags never flags duplicates,
-- but still runs its site-wide UPDATE (the lock graph is what the races need).
CREATE FUNCTION public.authorized_guards_on_date(uuid, date) RETURNS integer LANGUAGE sql STABLE AS $$ SELECT NULL::integer $$;
${liveDefs}
CREATE TRIGGER trg_upsert_dtr AFTER INSERT ON public.guard_soundoffs FOR EACH ROW EXECUTE FUNCTION public.upsert_dtr_from_soundoff();
-- LIVE flag trigger (definition copied from the Step 1 listing): every hour/status write
-- re-flags EVERY cell at (detachment_id, work_date) — the site-wide lock Decision 16 is about.
CREATE TRIGGER trg_dtr_recompute_flags AFTER INSERT OR UPDATE OF time_in, time_out, hours_worked, hours_rendered, status, is_extension, is_undertime, detachment_id
  ON public.dtr_entries FOR EACH ROW EXECUTE FUNCTION public.trg_recompute_dtr_flags();
CREATE TRIGGER upsert_dtr_from_dar_trg AFTER INSERT OR DELETE OR UPDATE ON public.dar_entries FOR EACH ROW EXECUTE FUNCTION public.upsert_dtr_from_dar();
CREATE FUNCTION public.dar_entries_touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at := clock_timestamp(); RETURN NEW; END $$;
CREATE TRIGGER dar_entries_touch_updated_at_trg BEFORE UPDATE ON public.dar_entries FOR EACH ROW EXECUTE FUNCTION public.dar_entries_touch_updated_at();
INSERT INTO auth.users VALUES ('${U1}'),('${U2}'),('${U3}');
INSERT INTO public.profiles VALUES ('${U1}', ARRAY['admin']),('${U2}', ARRAY['sa']),('${U3}', ARRAY['supervisor']);
INSERT INTO public.employees VALUES ('${G1}','Ana Reyes'),('${G2}','Ben Cruz');
INSERT INTO public.detachments (id, name, is_dar_enabled) VALUES ('${D1}','DAR Site',false),('${D2}','Plain Site',false),('${D3}','Enabled Not Switched',false),
  ('${D4}','Has A Date',false),('${D5}','Amended Filer',false);
`

const asUser = (uid) => `SET ROLE authenticated; SELECT set_config('request.jwt.claims', '{"role":"authenticated","sub":"${uid}"}', false);`
const asService = `RESET ROLE; SELECT set_config('request.jwt.claims', '{"role":"service_role"}', false);`
const asOwner = `RESET ROLE; SELECT set_config('request.jwt.claims', '', false);`

// NULL must fail: assert IS TRUE, never NOT (cond).
const expect = (cond, msg) =>
  `DO $e$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg.replace(/'/g, "''")}'; END IF; END $e$;`
const rows = (tbl, where, n) => expect(`(SELECT count(*) FROM ${tbl} WHERE ${where}) = ${n}`, `expected ${n} row(s) in ${tbl} where ${where.replace(/'/g, '')}`)

// D1: enrolled atomically with a past start (2026-10-01) — one UPDATE that turns
// DAR on AND supplies the date, so the stamp keeps it and no in-effect date is moved.
// D3: enabled with NULL date and no history — set a future start, then clear it
// (a not-yet-effective date clears without writing history).
const world = `
${asOwner}
UPDATE public.detachments SET is_dar_enabled = true, dar_owns_hours_from = DATE '2026-10-01' WHERE id = '${D1}';
UPDATE public.detachments SET is_dar_enabled = true, dar_owns_hours_from = DATE '2099-01-01' WHERE id = '${D3}';
UPDATE public.detachments SET dar_owns_hours_from = NULL WHERE id = '${D3}';
${expect(`(SELECT dar_owns_hours_from FROM public.detachments WHERE id='${D1}') = DATE '2026-10-01'`, 'world: D1 not enrolled from 2026-10-01')}
${expect(`(SELECT is_dar_enabled AND dar_owns_hours_from IS NULL FROM public.detachments WHERE id='${D3}')`, 'world: D3 not enabled-with-NULL')}
${expect(`(SELECT count(*) FROM public.detachment_dar_hours_history) = 0`, 'world: unexpected history rows')}
`
// The backfill/idempotency arms need a pre-set date BEFORE the payload runs, so they add
// the column themselves (the migration's ADD COLUMN IF NOT EXISTS then no-ops).
const addCol = 'ALTER TABLE public.detachments ADD COLUMN dar_owns_hours_from date;'
const phtToday = "(now() AT TIME ZONE 'Asia/Manila')::date"
const darRow = (det, post, ageDays, state) => `INSERT INTO public.dar_entries (detachment_id, post_id, work_date, shift, guard_id, status_code, draft_or_submitted, unmanned_reason)
      VALUES ('${det}','${post}', ${phtToday} - ${ageDays}, 'DS', NULL, 'present', '${state}', 'x');`
// Legacy cells are written BEFORE enrolment: write at a plain site's date, then
// enrol that site atomically from that date (owner path).
const enrolFrom = (det, day) => `${asOwner}
UPDATE public.detachments SET is_dar_enabled = true, dar_owns_hours_from = DATE '${day}' WHERE id = '${det}';
${expect(`public.dar_owns_hours('${det}', DATE '${day}')`, `enrolFrom: ${day} not owned`)}`

const WAIT_FOR_S2 = `
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2'
               AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 never blocked on s1';
END $w$;`
// s2 starts only once s1 has an xid (granted transactionid lock) AND is sleeping in its
// wait loop — i.e. s1's writes are DONE. The harness's 300 ms head start is not a
// guarantee (verify-sql-arms.mjs:347); same idea as 20261005150000's S2_GATE (Decision 21).
const S2_GATE = `DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a JOIN pg_locks l ON l.pid = a.pid
               WHERE a.application_name = 'race_s1' AND a.wait_event = 'PgSleep'
                 AND l.locktype = 'transactionid' AND l.granted) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never finished its writes';
END $g$;`
const darInsertS1 = (day) => `BEGIN;
  INSERT INTO public.dar_entries (detachment_id, post_id, work_date, shift, guard_id, status_code, time_in, time_out, draft_or_submitted)
  VALUES ('${D1}','${P1}','${day}','DS','${G1}','present','${day} 08:00+08','${day} 20:00+08','submitted');
  ${WAIT_FOR_S2}
  COMMIT;`
const START_RACE   = { s1: darInsertS1('2026-10-05'), s2: `${S2_GATE} INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${G1}','${D2}','DS','start','2026-10-05 06:30+08');` }
const DAY_OFF_RACE = { s1: darInsertS1('2026-10-06'), s2: `${S2_GATE} INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${G1}','${D2}','DS','day_off','2026-10-06 07:00+08');` }
// Two identical refusals at an owned site (path (a): no upsert, so nothing but the
// logger's own FOR UPDATE serialises them). s1 holds the cell lock until s2 blocks on it.
const REFUSE_SQL = `SELECT public.apply_soundoff_to_dtr('${G1}', NULL, '${D1}', 'DS', 'start', '2026-10-05 09:10+08', NULL);`
const REFUSAL_RACE = { s1: `BEGIN; ${REFUSE_SQL} ${WAIT_FOR_S2} COMMIT;`, s2: `${S2_GATE} ${REFUSE_SQL}` }
// CONTROL for the logger's FOR UPDATE (Decision 22): the migration's logger, minus the
// lock, installed AFTER the migration (in inject) so the textual postcondition does not
// trip first. s2 still blocks — on the recorder's cell UPDATE, after inserting its own
// audit row — so the race happens and ends with 2 kept_prior rows.
const loggerSrc = payload.slice(
  payload.indexOf('CREATE OR REPLACE FUNCTION public.dtr_log_soundoff_refusal('),
  payload.indexOf('REVOKE EXECUTE ON FUNCTION public.dtr_log_soundoff_refusal('))
const LOGGER_NO_LOCK = loggerSrc.replace('\n   FOR UPDATE;', ';')
if (!loggerSrc.startsWith('CREATE OR REPLACE FUNCTION') || LOGGER_NO_LOCK === loggerSrc) {
  throw new Error('logger control: anchor drifted — update loggerSrc / the FOR UPDATE needle')
}
const pin = (g, day) => rows('public.dtr_entries', `guard_id='${g}' AND work_date='${day}' AND confirmed_by='${U1}'`, 1)
const T = (day, hm) => `'${day} ${hm}+08'::timestamptz`
const DAR_CELL = (g, day) => `INSERT INTO public.dar_entries (detachment_id, post_id, work_date, shift, guard_id, status_code, time_in, time_out, draft_or_submitted)
  VALUES ('${D1}','${g === G1 ? P1 : P2}','${day}','DS','${g}','present','${day} 08:00+08','${day} 20:00+08','submitted');`
const PRE_FIX = `ALTER TABLE public.detachments ADD COLUMN dar_owns_hours_from date;
  CREATE TABLE public.detachment_dar_hours_history (detachment_id uuid, owned_from date, owned_until date);`

// ── Task 4: resolve / sessions / postcondition shared snippets ──────────────
// G1 at D1 on 2026-10-05: DAR 08:00–20:00; sound-off 08:00–22:00 → out differs by 2h.
const CONFLICT_WORLD = `
INSERT INTO public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, status_code, time_in, time_out, draft_or_submitted)
VALUES ('e0000000-0000-4000-8000-0000000000aa','${D1}','${P1}','2026-10-05','DS','${G1}','present','2026-10-05 08:00+08','2026-10-05 20:00+08','submitted');
INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${G1}','${D1}','DS','start','2026-10-05 08:00+08');
INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at, hours_rendered) VALUES ('${G1}','${D1}','DS','end','2026-10-05 22:00+08', 14);`
const DAR_AA = `'e0000000-0000-4000-8000-0000000000aa'::uuid`
const EXPECTED = `jsonb_build_object('cell_updated_at', (SELECT updated_at FROM public.dtr_entries WHERE guard_id='${G1}' AND work_date='2026-10-05'), 'start_at','2026-10-05 08:00+08','end_at','2026-10-05 22:00+08','is_day_off',false,'hours',14)`
const resolve = (choice, expected = EXPECTED, det = D1, dar = DAR_AA, note = 'NULL') =>
  `SELECT public.resolve_dtr_conflict('${G1}', DATE '2026-10-05', '${det}', ${dar}, '${choice}', '${U1}', ${expected}, ${note});`
// A second open conflict at the SAME site/date: G2 on post P2, DAR 08:00–20:00, sound-off 08:00–22:00.
const CONFLICT_WORLD_G2 = `
INSERT INTO public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, status_code, time_in, time_out, draft_or_submitted)
VALUES ('e0000000-0000-4000-8000-0000000000ab','${D1}','${P2}','2026-10-05','DS','${G2}','present','2026-10-05 08:00+08','2026-10-05 20:00+08','submitted');
INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${G2}','${D1}','DS','start','2026-10-05 08:00+08');
INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at, hours_rendered) VALUES ('${G2}','${D1}','DS','end','2026-10-05 22:00+08', 14);`
// The token is evaluated as the call's argument, i.e. BEFORE the RPC waits on any lock —
// exactly like a real panel that loaded before the other write.
const resolveFor = (g, darId, choice) => `SELECT public.resolve_dtr_conflict('${g}', DATE '2026-10-05', '${D1}', '${darId}'::uuid, '${choice}', '${U1}',
  jsonb_build_object('cell_updated_at', (SELECT updated_at FROM public.dtr_entries WHERE guard_id='${g}' AND work_date='2026-10-05'),
                     'start_at','2026-10-05 08:00+08','end_at','2026-10-05 22:00+08','is_day_off',false,'hours',14), NULL);`
// s2 must be seen WAITING on an advisory lock (not merely blocked on a row) — that is
// the serialisation Decision 16 adds. Dropping the lock makes this raise.
const WAIT_FOR_S2_ADVISORY = `
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
               WHERE a.application_name = 'race_s2' AND l.locktype = 'advisory' AND NOT l.granted) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 never waited on the resolve lock';
END $w$;`
// Two use_soundoff resolves for DIFFERENT guards at one site/date. Without the advisory
// lock they lock-cycle through trg_dtr_recompute_flags (each one's flag recompute
// UPDATEs the other's cell).
const RESOLVE_RACE = {
  s1: `BEGIN; ${resolveFor(G1, 'e0000000-0000-4000-8000-0000000000aa', 'use_soundoff')} ${WAIT_FOR_S2_ADVISORY} COMMIT;`,
  s2: `${S2_GATE} ${resolveFor(G2, 'e0000000-0000-4000-8000-0000000000ab', 'use_soundoff')}`,
}
// An ordinary DAR save of G2 (its flag recompute locks G1's cell too) holds its
// transaction open; a keep_dar resolve for G1 queues behind it, then succeeds: the flag
// recompute never touches updated_at, so the resolve is NOT falsely stale.
const SAVE_THEN_RESOLVE_RACE = {
  s1: `BEGIN; UPDATE public.dar_entries SET time_out = '2026-10-05 21:00+08', draft_or_submitted = 'amended' WHERE id = 'e0000000-0000-4000-8000-0000000000ab'; ${WAIT_FOR_S2} COMMIT;`,
  s2: `${S2_GATE} ${resolveFor(G1, 'e0000000-0000-4000-8000-0000000000aa', 'keep_dar')}`,
}
// CONTROL for the resolve advisory lock (Decision 16): the migration's resolver minus the
// lock statement, installed AFTER the migration (in inject) so the textual postcondition
// does not trip first. Two resolves for different guards at one site/date then either
// deadlock through trg_dtr_recompute_flags or s2 is never seen waiting on an advisory lock.
const resolveSrc = payload.slice(
  payload.indexOf('CREATE OR REPLACE FUNCTION public.resolve_dtr_conflict('),
  payload.indexOf('REVOKE EXECUTE ON FUNCTION public.resolve_dtr_conflict('))
const RESOLVE_NO_LOCK = resolveSrc.replace(/  PERFORM pg_advisory_xact_lock\([^;]*\);\n/, '')
if (!resolveSrc.startsWith('CREATE OR REPLACE FUNCTION') || RESOLVE_NO_LOCK === resolveSrc) {
  throw new Error('resolve control: anchor drifted — update resolveSrc / the advisory-lock needle')
}
// Postcondition arm: strip ONE of the three "dar-owned refusal" upserts' WHERE from the
// first apply_soundoff_to_dtr upsert; the migration must refuse with exactly 1 problem.
const STRIP_FROM = "    WHERE NOT public.dar_owns_hours(public.dtr_entries.detachment_id, public.dtr_entries.work_date);\n    GET DIAGNOSTICS v_rows = ROW_COUNT;"
const STRIPPED = payload.replace(STRIP_FROM, "    ;\n    GET DIAGNOSTICS v_rows = ROW_COUNT;")
if (STRIPPED === payload) throw new Error('postcondition arm: anchor drifted — update STRIP_FROM')

export default {
  fixture,
  payload,
  arms: [
    { name: 'fixture is the LIVE prod bodies (md5, all 12 functions)', payload: '', check: `
      ${Object.entries(LIVE_MD5).map(([fn, h]) => expect(`(SELECT count(*) FROM pg_proc WHERE proname='${fn}') = 1 AND (SELECT md5(prosrc) FROM pg_proc WHERE proname='${fn}') = '${h}'`, `${fn} fixture is not the live body`)).join('\n      ')}`,
      expect: 'pass' },
    { name: 'admin toggling DAR on stamps today', check: `
      ${asUser(U1)}
      UPDATE public.detachments SET is_dar_enabled = true WHERE id = '${D2}';
      ${expect(`(SELECT dar_owns_hours_from FROM public.detachments WHERE id='${D2}') = (now() AT TIME ZONE 'Asia/Manila')::date`, 'enable did not stamp today')}`,
      expect: 'pass' },
    { name: 'enabling with an explicitly supplied start date keeps that date (owner/service path)', check: `
      ${asService}
      UPDATE public.detachments SET is_dar_enabled = true, dar_owns_hours_from = DATE '2030-01-01' WHERE id = '${D2}';
      ${expect(`(SELECT dar_owns_hours_from FROM public.detachments WHERE id='${D2}') = DATE '2030-01-01'`, 'enable overwrote a supplied start date')}`,
      expect: 'pass' },
    { name: 're-saving is_dar_enabled = true on an enrolled site keeps its date', check: `${world} ${asUser(U1)}
      UPDATE public.detachments SET is_dar_enabled = true WHERE id = '${D1}';
      ${expect(`(SELECT dar_owns_hours_from FROM public.detachments WHERE id='${D1}') = DATE '2026-10-01'`, 're-saving true changed the date')}
      ${rows('public.detachment_dar_hours_history', 'true', 0)}`,
      expect: 'pass' },
    { name: 'an enabled-with-NULL site re-saved is_dar_enabled = true keeps NULL and writes no history (admin session AND service role)', check: `${world}
      ${asUser(U1)}
      UPDATE public.detachments SET is_dar_enabled = true WHERE id = '${D3}';
      ${asOwner}
      ${expect(`(SELECT is_dar_enabled AND dar_owns_hours_from IS NULL FROM public.detachments WHERE id='${D3}')`, 'admin re-save of true stamped an enabled-with-NULL site')}
      ${asService}
      UPDATE public.detachments SET is_dar_enabled = true WHERE id = '${D3}';
      ${asOwner}
      ${expect(`(SELECT is_dar_enabled AND dar_owns_hours_from IS NULL FROM public.detachments WHERE id='${D3}')`, 'service re-save of true stamped an enabled-with-NULL site')}
      ${rows('public.detachment_dar_hours_history', 'true', 0)}`,
      expect: 'pass' },
    { name: 'SA cannot switch DAR on/off', check: `${asUser(U2)} UPDATE public.detachments SET is_dar_enabled = true WHERE id = '${D2}';`,
      expectError: 'Only an admin can switch DAR on or off' },
    { name: 'SA cannot switch an enrolled site OFF, and no history row is written', check: `${world}
      ${asUser(U2)}
      DO $x$ BEGIN
        BEGIN
          UPDATE public.detachments SET is_dar_enabled = false WHERE id = '${D1}';
          RAISE EXCEPTION 'SA switched an enrolled site off';
        EXCEPTION WHEN insufficient_privilege THEN
          IF SQLERRM <> 'Only an admin can switch DAR on or off.' THEN RAISE EXCEPTION 'wrong refusal: %', SQLERRM; END IF;
        END;
      END $x$;
      ${asOwner}
      ${expect(`(SELECT is_dar_enabled AND dar_owns_hours_from = DATE '2026-10-01' FROM public.detachments WHERE id='${D1}')`, 'refused switch-off still changed the site')}
      ${rows('public.detachment_dar_hours_history', 'true', 0)}`,
      expect: 'pass' },
    { name: 'anon cannot change the date', check: `${world} ${asOwner}
      GRANT SELECT, UPDATE ON public.detachments TO anon;
      SET ROLE anon; SELECT set_config('request.jwt.claims', '{"role":"anon"}', false);
      UPDATE public.detachments SET dar_owns_hours_from = DATE '2031-01-01' WHERE id = '${D3}';`,
      expectError: 'Only the DAR settings on the detachment page can change' },
    { name: 'an enabled-with-NULL site (built WITHOUT the stamp) re-saved is_dar_enabled = true keeps NULL, no history (admin AND service)', check: `${asOwner}
      ALTER TABLE public.detachments DISABLE TRIGGER detachments_dar_hours_guard_trg;
      UPDATE public.detachments SET is_dar_enabled = true WHERE id = '${D3}';
      ALTER TABLE public.detachments ENABLE TRIGGER detachments_dar_hours_guard_trg;
      ${expect(`(SELECT is_dar_enabled AND dar_owns_hours_from IS NULL FROM public.detachments WHERE id='${D3}')`, 'precondition: D3 is not enabled-with-NULL')}
      ${asUser(U1)}
      UPDATE public.detachments SET is_dar_enabled = true WHERE id = '${D3}';
      ${asOwner}
      ${expect(`(SELECT is_dar_enabled AND dar_owns_hours_from IS NULL FROM public.detachments WHERE id='${D3}')`, 'admin re-save of true stamped an enabled-with-NULL site')}
      ${asService}
      UPDATE public.detachments SET is_dar_enabled = true WHERE id = '${D3}';
      ${asOwner}
      ${expect(`(SELECT is_dar_enabled AND dar_owns_hours_from IS NULL FROM public.detachments WHERE id='${D3}')`, 'service re-save of true stamped an enabled-with-NULL site')}
      ${rows('public.detachment_dar_hours_history', 'true', 0)}`,
      expect: 'pass' },
    { name: 'no session role (even admin) can write the date directly', check: `${world} ${asUser(U1)}
      UPDATE public.detachments SET dar_owns_hours_from = DATE '2031-01-01' WHERE id = '${D3}';`,
      expectError: 'Only the DAR settings on the detachment page can change' },
    { name: 'a session-role INSERT cannot pre-set the date (it is nulled, then stamped)', check: `${asUser(U1)}
      INSERT INTO public.detachments (id, name, is_dar_enabled, dar_owns_hours_from) VALUES ('d0000000-0000-4000-8000-0000000000d9','New',true, DATE '2020-01-01');
      ${expect(`(SELECT dar_owns_hours_from FROM public.detachments WHERE id='d0000000-0000-4000-8000-0000000000d9') = (now() AT TIME ZONE 'Asia/Manila')::date`, 'insert kept a forged date')}`,
      expect: 'pass' },
    { name: 'Stop (service role clears an in-effect date) closes [from, today] into history; past days stay owned', check: `${world} ${asService}
      UPDATE public.detachments SET dar_owns_hours_from = NULL WHERE id = '${D1}';
      ${rows('public.detachment_dar_hours_history', `detachment_id='${D1}' AND owned_from=DATE '2026-10-01' AND owned_until=(now() AT TIME ZONE 'Asia/Manila')::date`, 1)}
      ${expect(`public.dar_owns_hours('${D1}', DATE '2026-10-02')`, 'a closed period day is no longer owned')}
      ${expect(`NOT public.dar_owns_hours('${D1}', (now() AT TIME ZONE 'Asia/Manila')::date + 1)`, 'tomorrow is still owned after Stop')}`,
      expect: 'pass' },
    { name: 'switching DAR off closes the period too; re-enabling stamps today', check: `${world} ${asUser(U1)}
      UPDATE public.detachments SET is_dar_enabled = false WHERE id = '${D1}';
      ${rows('public.detachment_dar_hours_history', `detachment_id='${D1}'`, 1)}
      ${expect(`public.dar_owns_hours('${D1}', DATE '2026-10-02')`, 'disable dropped protection of past days')}
      UPDATE public.detachments SET is_dar_enabled = true WHERE id = '${D1}';
      ${expect(`(SELECT dar_owns_hours_from FROM public.detachments WHERE id='${D1}') = (now() AT TIME ZONE 'Asia/Manila')::date`, 're-enable did not stamp today')}`,
      expect: 'pass' },
    { name: 'an in-effect date cannot be moved, only stopped', check: `${world} ${asService}
      UPDATE public.detachments SET dar_owns_hours_from = DATE '2099-01-01' WHERE id = '${D1}';`,
      expectError: 'The DAR already owns payroll hours here. Stop it first' },
    { name: 'a future date can be changed freely with no history', check: `${world} ${asService}
      UPDATE public.detachments SET dar_owns_hours_from = DATE '2099-01-01' WHERE id = '${D3}';
      UPDATE public.detachments SET dar_owns_hours_from = DATE '2099-02-01' WHERE id = '${D3}';
      ${rows('public.detachment_dar_hours_history', 'true', 0)}`,
      expect: 'pass' },
    { name: 'dar_owns_hours: cutover edges, NULL date, disabled, NULL args', check: `${world}
      ${expect(`public.dar_owns_hours('${D1}', DATE '2026-10-01')`, 'cutover day must be owned')}
      ${expect(`NOT public.dar_owns_hours('${D1}', DATE '2026-09-30')`, 'day before cutover must not be owned')}
      ${expect(`NOT public.dar_owns_hours('${D3}', DATE '2026-10-05')`, 'NULL date must not be owned')}
      ${expect(`NOT public.dar_owns_hours('${D2}', DATE '2026-10-05')`, 'disabled site must not be owned')}
      ${expect(`NOT public.dar_owns_hours('${D1}', NULL)`, 'NULL work date must be false')}
      ${expect(`NOT public.dar_owns_hours(NULL, DATE '2026-10-05')`, 'NULL site must be false')}`,
      expect: 'pass' },
    { name: 'dar_owned_dates returns exactly the owned (site, date) pairs', check: `${world}
      ${expect(`(SELECT count(*) FROM public.dar_owned_dates(ARRAY['${D1}','${D2}','${D3}']::uuid[], DATE '2026-09-29', DATE '2026-10-03')) = 3`, 'wrong owned-date count')}
      ${expect(`(SELECT min(work_date) FROM public.dar_owned_dates(ARRAY['${D1}']::uuid[], DATE '2026-09-29', DATE '2026-10-03')) = DATE '2026-10-01'`, 'wrong first owned date')}`,
      expect: 'pass' },
    { name: 'backfill picks only enabled sites with a recent SUBMITTED/AMENDED DAR; draft-only, 40-day-old and already-dated sites are untouched', setup: `
      ${addCol}
      UPDATE public.detachments SET is_dar_enabled = true WHERE id IN ('${D1}','${D2}','${D3}','${D4}','${D5}');
      UPDATE public.detachments SET dar_owns_hours_from = DATE '2099-01-01' WHERE id = '${D4}';
      ${darRow(D1, P1, 3, 'submitted')}
      ${darRow(D2, P1, 40, 'submitted')}
      ${darRow(D3, P1, 3, 'draft')}
      ${darRow(D4, P1, 3, 'submitted')}
      ${darRow(D5, P1, 3, 'amended')}`,
      check: `
      ${expect(`(SELECT dar_owns_hours_from FROM public.detachments WHERE id='${D1}') = ${phtToday}`, 'filing site was not backfilled')}
      ${expect(`(SELECT dar_owns_hours_from FROM public.detachments WHERE id='${D5}') = ${phtToday}`, 'amended-filing site was not backfilled')}
      ${expect(`(SELECT dar_owns_hours_from FROM public.detachments WHERE id='${D2}') IS NULL`, 'site whose only submitted DAR is 40 days old was backfilled')}
      ${expect(`(SELECT dar_owns_hours_from FROM public.detachments WHERE id='${D3}') IS NULL`, 'draft-only site was backfilled')}
      ${expect(`(SELECT dar_owns_hours_from FROM public.detachments WHERE id='${D4}') = DATE '2099-01-01'`, 'backfill overwrote an existing date')}
      ${rows('public.detachment_dar_hours_history', 'true', 0)}`,
      expect: 'pass' },
    { name: 'DB guard: a session-role hour edit at an owned date is refused; confirm is allowed; non-owned edits pass', check: `${world}
      INSERT INTO public.dar_entries (detachment_id, post_id, work_date, shift, guard_id, status_code, time_in, time_out, draft_or_submitted)
      VALUES ('${D1}','${P1}','2026-10-05','DS','${G1}','present','2026-10-05 08:00+08','2026-10-05 20:00+08','submitted');
      ${asUser(U2)}
      UPDATE public.dtr_entries SET confirmed_by = '${U2}', confirmed_at = now() WHERE guard_id='${G1}' AND work_date='2026-10-05';
      ${asOwner}
      ${expect(`(SELECT confirmed_by FROM public.dtr_entries WHERE guard_id='${G1}' AND work_date='2026-10-05') = '${U2}'`, 'confirm was blocked')}
      ${asUser(U2)}
      INSERT INTO public.dtr_entries (guard_id, detachment_id, work_date, status, hours_worked) VALUES ('${G2}','${D2}','2026-10-05','present', 8);
      UPDATE public.dtr_entries SET hours_worked = 9 WHERE guard_id='${G2}' AND work_date='2026-10-05';`,
      expect: 'pass' },
    { name: 'DB guard: session-role UPDATE of hours at an owned date', check: `${world}
      INSERT INTO public.dar_entries (detachment_id, post_id, work_date, shift, guard_id, status_code, time_in, time_out, draft_or_submitted)
      VALUES ('${D1}','${P1}','2026-10-05','DS','${G1}','present','2026-10-05 08:00+08','2026-10-05 20:00+08','submitted');
      ${asUser(U2)} UPDATE public.dtr_entries SET time_out = '2026-10-05 22:00+08' WHERE guard_id='${G1}' AND work_date='2026-10-05';`,
      expectError: 'This site records hours in the DAR. Change them in the DAR.' },
    { name: 'DB guard: session-role UPDATE of is_extension at an owned date is refused', check: `${world}
      INSERT INTO public.dar_entries (detachment_id, post_id, work_date, shift, guard_id, status_code, time_in, time_out, draft_or_submitted)
      VALUES ('${D1}','${P1}','2026-10-05','DS','${G1}','present','2026-10-05 08:00+08','2026-10-05 20:00+08','submitted');
      ${expect(`(SELECT count(*) FROM public.dtr_entries WHERE guard_id='${G1}' AND work_date='2026-10-05') = 1`, 'precondition: DAR did not create the cell')}
      ${asUser(U2)} UPDATE public.dtr_entries SET is_extension = NOT COALESCE(is_extension, false) WHERE guard_id='${G1}' AND work_date='2026-10-05';`,
      expectError: 'This site records hours in the DAR. Change them in the DAR.' },
    { name: 'DB guard: session-role INSERT at an owned date', check: `${world} ${asUser(U2)}
      INSERT INTO public.dtr_entries (guard_id, detachment_id, work_date, status, hours_worked) VALUES ('${G2}','${D1}','2026-10-05','present', 8);`,
      expectError: 'This site records hours in the DAR. Change them in the DAR.' },
    { name: 'DB guard: session-role DELETE at an owned date', check: `${world}
      INSERT INTO public.dar_entries (detachment_id, post_id, work_date, shift, guard_id, status_code, time_in, draft_or_submitted)
      VALUES ('${D1}','${P1}','2026-10-05','DS','${G1}','present','2026-10-05 08:00+08','submitted');
      ${asUser(U2)} DELETE FROM public.dtr_entries WHERE guard_id='${G1}';`,
      expectError: 'This site records hours in the DAR. Change them in the DAR.' },
    { name: 'DB guard: move a non-owned row onto an owned date (session-role UPDATE) is refused', check: `${world}
      INSERT INTO public.dtr_entries (guard_id, detachment_id, work_date, status, hours_worked) VALUES ('${G2}','${D2}','2026-10-05','present', 8);
      ${asUser(U2)} UPDATE public.dtr_entries SET detachment_id = '${D1}' WHERE guard_id='${G2}' AND work_date='2026-10-05';`,
      expectError: 'This site records hours in the DAR. Change them in the DAR.' },
    { name: 'DB guard: the DAR trigger path still writes when a supervisor saves the DAR as authenticated', check: `${world} ${asUser(U3)}
      INSERT INTO public.dar_entries (detachment_id, post_id, work_date, shift, guard_id, status_code, time_in, time_out, draft_or_submitted)
      VALUES ('${D1}','${P1}','2026-10-05','DS','${G1}','present','2026-10-05 08:00+08','2026-10-05 20:00+08','submitted');
      ${asOwner}
      ${rows('public.dtr_entries', `guard_id='${G1}' AND work_date='2026-10-05' AND source='dar'`, 1)}`,
      expect: 'pass' },
    { name: 'ACL: dar_owns_hours for authenticated+service_role; dar_owned_dates service_role only; guards and history closed to anon', check: `
      ${expect(`has_function_privilege('authenticated','public.dar_owns_hours(uuid,date)','EXECUTE')`, 'authenticated cannot execute dar_owns_hours (guard trigger needs it)')}
      ${expect(`NOT has_function_privilege('anon','public.dar_owns_hours(uuid,date)','EXECUTE')`, 'anon can execute dar_owns_hours')}
      ${expect(`NOT has_function_privilege('authenticated','public.dar_owned_dates(uuid[],date,date)','EXECUTE')`, 'authenticated can execute dar_owned_dates')}
      ${expect(`NOT has_function_privilege('anon','public.dar_owned_dates(uuid[],date,date)','EXECUTE')`, 'anon can execute dar_owned_dates')}
      ${expect(`has_function_privilege('service_role','public.dar_owned_dates(uuid[],date,date)','EXECUTE')`, 'service_role cannot execute dar_owned_dates')}
      ${expect(`NOT has_function_privilege('anon','public.detachments_dar_hours_guard()','EXECUTE')`, 'anon can execute detachments_dar_hours_guard')}
      ${expect(`NOT has_function_privilege('authenticated','public.detachments_dar_hours_guard()','EXECUTE')`, 'authenticated can execute detachments_dar_hours_guard')}
      ${expect(`NOT has_function_privilege('anon','public.dtr_entries_dar_owned_guard()','EXECUTE')`, 'anon can execute dtr_entries_dar_owned_guard')}
      ${expect(`NOT has_function_privilege('authenticated','public.dtr_entries_dar_owned_guard()','EXECUTE')`, 'authenticated can execute dtr_entries_dar_owned_guard')}
      ${expect(`NOT has_table_privilege('anon','public.detachment_dar_hours_history','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')`, 'anon holds a privilege on detachment_dar_hours_history')}`,
      expect: 'pass' },
    { name: 'history table: SA reads nothing, admin reads rows', check: `${world} ${asService}
      UPDATE public.detachments SET dar_owns_hours_from = NULL WHERE id = '${D1}';
      ${asUser(U2)}
      ${expect(`(SELECT count(*) FROM public.detachment_dar_hours_history) = 0`, 'SA can read DAR hours history')}
      ${asUser(U1)}
      ${expect(`(SELECT count(*) FROM public.detachment_dar_hours_history) = 1`, 'admin cannot read DAR hours history')}`,
      expect: 'pass' },
    { name: 'idempotent: running the migration twice keeps a stamped and a pre-set date and writes no history', setup: `
      ${addCol}
      UPDATE public.detachments SET is_dar_enabled = true WHERE id IN ('${D1}','${D4}');
      UPDATE public.detachments SET dar_owns_hours_from = DATE '2026-10-01' WHERE id = '${D4}';
      ${darRow(D1, P1, 3, 'submitted')}`,
      payload: payload + '\n' + payload,
      check: `
      ${expect(`(SELECT dar_owns_hours_from FROM public.detachments WHERE id='${D1}') = ${phtToday}`, 'second run lost the backfilled date')}
      ${expect(`(SELECT dar_owns_hours_from FROM public.detachments WHERE id='${D4}') = DATE '2026-10-01'`, 'second run moved a pre-set date')}
      ${rows('public.detachment_dar_hours_history', 'true', 0)}`,
      expect: 'pass' },
    { name: 'PRE-FIX reproduces the overwrite: a sound-off replaces a DAR cell at a DAR site', payload: PRE_FIX,
      check: `${world} ${DAR_CELL(G1,'2026-10-05')}
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${G1}','${D1}','DS','start','2026-10-05 09:10+08');
      ${expect(`(SELECT source FROM public.dtr_entries WHERE guard_id='${G1}' AND work_date='2026-10-05') = 'dar'`, 'cell overwritten by sound-off')}`,
      expectError: 'cell overwritten by sound-off' },
    { name: '(a) sound-off at an owned site writes nothing; one deduped kept_prior against the DAR cell survives a rederive', check: `${world}
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${G2}','${D1}','DS','start','2026-10-05 08:00+08');
      ${rows('public.dtr_entries', `guard_id='${G2}'`, 0)}
      ${DAR_CELL(G1,'2026-10-05')}
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${G1}','${D1}','DS','start','2026-10-05 09:10+08');
      SELECT public.rederive_dtr_cell('${G1}', DATE '2026-10-05');
      SELECT public.rederive_dtr_cell('${G1}', DATE '2026-10-05');
      ${expect(`(SELECT time_in FROM public.dtr_entries WHERE guard_id='${G1}' AND work_date='2026-10-05') = '2026-10-05 08:00+08'`, 'DAR cell changed')}
      ${rows('public.dtr_source_conflicts', `guard_id='${G1}' AND resolution='kept_prior' AND to_source='soundoff'`, 1)}`,
      expect: 'pass' },
    { name: '(a) before cutover, at a plain site, and at an enabled-but-not-switched site, sound-offs still write', check: `${world}
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${G1}','${D1}','DS','start','2026-09-30 08:00+08');
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${G2}','${D2}','DS','start','2026-10-05 08:00+08');
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${G2}','${D3}','DS','start','2026-10-06 08:00+08');
      ${rows('public.dtr_entries', `guard_id='${G1}' AND work_date='2026-09-30' AND source='soundoff'`, 1)}
      ${rows('public.dtr_entries', `guard_id='${G2}' AND work_date='2026-10-05' AND source='soundoff'`, 1)}
      ${rows('public.dtr_entries', `guard_id='${G2}' AND work_date='2026-10-06' AND source='soundoff'`, 1)}`,
      expect: 'pass' },
    { name: '(b) cross-site start/end/day_off cannot overwrite an owned DAR cell; replay logs once; changed hours log anew', check: `${world} ${DAR_CELL(G1,'2026-10-05')}
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${G1}','${D2}','DS','start','2026-10-05 07:00+08');
      INSERT INTO public.guard_soundoffs (id, guard_id, detachment_id, shift, type, submitted_at, hours_rendered) VALUES ('f0000000-0000-4000-8000-000000000001','${G1}','${D2}','DS','end','2026-10-05 23:00+08', 16);
      ${expect(`(SELECT source||'|'||time_in::text||'|'||time_out::text FROM public.dtr_entries WHERE guard_id='${G1}' AND work_date='2026-10-05') = 'dar|2026-10-05 00:00:00+00|2026-10-05 12:00:00+00'`, 'owned DAR cell was overwritten from a plain site')}
      ${rows('public.dtr_source_conflicts', `guard_id='${G1}' AND resolution='kept_prior'`, 2)}
      SELECT public.apply_soundoff_to_dtr('${G1}', NULL, '${D2}', 'DS', 'end', '2026-10-05 23:00+08', 16);
      ${rows('public.dtr_source_conflicts', `guard_id='${G1}' AND resolution='kept_prior'`, 2)}
      SELECT public.apply_soundoff_to_dtr('${G1}', NULL, '${D2}', 'DS', 'end', '2026-10-05 23:00+08', 15);
      ${rows('public.dtr_source_conflicts', `guard_id='${G1}' AND resolution='kept_prior'`, 3)}
      ${DAR_CELL(G2,'2026-10-07')}
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${G2}','${D2}','DS','day_off','2026-10-07 09:00+08');
      ${expect(`(SELECT status FROM public.dtr_entries WHERE guard_id='${G2}' AND work_date='2026-10-07') = 'present'`, 'day-off sound-off overwrote an owned DAR cell')}`,
      expect: 'pass' },
    { name: '(b) a legacy hand-corrected sound-off-origin cell at an owned date is not overwritten from another site', check: `${world}
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${G1}','${D2}','DS','start','2026-10-05 08:00+08');
      UPDATE public.dtr_entries SET manually_edited_at = now(), hours_worked = 8 WHERE guard_id='${G1}' AND work_date='2026-10-05';
      ${rows('public.dtr_entries', `guard_id='${G1}' AND work_date='2026-10-05' AND source='soundoff' AND manually_edited_at IS NOT NULL`, 1)}
      ${enrolFrom(D2, '2026-10-05')}
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${G1}','${D3}','DS','start','2026-10-05 06:00+08');
      ${expect(`(SELECT time_in FROM public.dtr_entries WHERE guard_id='${G1}' AND work_date='2026-10-05') = '2026-10-05 08:00+08'`, 'manual cell at an owned date was overwritten')}`,
      expect: 'pass' },
    { name: 'dedupe is per value: refused starts, ends and a day-off at one cell version differing in ONE field each log separately', check: `${world} ${DAR_CELL(G1,'2026-10-05')}
      SELECT public.apply_soundoff_to_dtr('${G1}', NULL, '${D2}', 'DS', 'start', '2026-10-05 07:00+08', NULL);
      SELECT public.apply_soundoff_to_dtr('${G1}', NULL, '${D2}', 'DS', 'start', '2026-10-05 07:00+08', NULL);
      ${rows('public.dtr_source_conflicts', `guard_id='${G1}' AND resolution='kept_prior'`, 1)}
      SELECT public.apply_soundoff_to_dtr('${G1}', NULL, '${D2}', 'DS', 'start', '2026-10-05 07:30+08', NULL);
      ${rows('public.dtr_source_conflicts', `guard_id='${G1}' AND resolution='kept_prior'`, 2)}
      SELECT public.apply_soundoff_to_dtr('${G1}', NULL, '${D2}', 'DS', 'end', '2026-10-05 22:00+08', 16);
      SELECT public.apply_soundoff_to_dtr('${G1}', NULL, '${D2}', 'DS', 'end', '2026-10-05 23:00+08', 16);
      ${rows('public.dtr_source_conflicts', `guard_id='${G1}' AND resolution='kept_prior' AND new_time_out IS NOT NULL`, 2)}
      SELECT public.apply_soundoff_to_dtr('${G1}', NULL, '${D2}', 'DS', 'day_off', '2026-10-05 09:00+08', NULL);
      ${rows('public.dtr_source_conflicts', `guard_id='${G1}' AND resolution='kept_prior' AND new_status='day_off'`, 1)}
      ${rows('public.dtr_source_conflicts', `guard_id='${G1}' AND resolution='kept_prior'`, 5)}
      ${expect(`(SELECT source||'|'||time_in::text FROM public.dtr_entries WHERE guard_id='${G1}' AND work_date='2026-10-05') = 'dar|2026-10-05 00:00:00+00'`, 'refused sound-offs changed the DAR cell')}`,
      expect: 'pass' },
    { name: 'dedupe columns in isolation (direct logger): time_in only, status only, time_out only, and a changed DAR version each log anew', check: `${world} ${DAR_CELL(G2,'2026-10-07')}
      SELECT public.dtr_log_soundoff_refusal('${G2}', DATE '2026-10-07', ${T('2026-10-07','07:00')}, NULL, NULL, 'present');
      SELECT public.dtr_log_soundoff_refusal('${G2}', DATE '2026-10-07', ${T('2026-10-07','07:00')}, NULL, NULL, 'present');
      ${rows('public.dtr_source_conflicts', `guard_id='${G2}'`, 1)}
      SELECT public.dtr_log_soundoff_refusal('${G2}', DATE '2026-10-07', ${T('2026-10-07','07:30')}, NULL, NULL, 'present');
      ${rows('public.dtr_source_conflicts', `guard_id='${G2}'`, 2)}
      SELECT public.dtr_log_soundoff_refusal('${G2}', DATE '2026-10-07', ${T('2026-10-07','07:00')}, NULL, NULL, 'day_off');
      ${rows('public.dtr_source_conflicts', `guard_id='${G2}'`, 3)}
      SELECT public.dtr_log_soundoff_refusal('${G2}', DATE '2026-10-07', NULL, ${T('2026-10-07','22:00')}, 16, 'present');
      SELECT public.dtr_log_soundoff_refusal('${G2}', DATE '2026-10-07', NULL, ${T('2026-10-07','23:00')}, 16, 'present');
      ${rows('public.dtr_source_conflicts', `guard_id='${G2}'`, 5)}
      UPDATE public.dar_entries SET time_out = '2026-10-07 21:00+08' WHERE guard_id='${G2}' AND work_date='2026-10-07';
      SELECT public.dtr_log_soundoff_refusal('${G2}', DATE '2026-10-07', ${T('2026-10-07','07:00')}, NULL, NULL, 'present');
      ${rows('public.dtr_source_conflicts', `guard_id='${G2}'`, 6)}
      SELECT public.dtr_log_soundoff_refusal('${G2}', DATE '2026-10-07', ${T('2026-10-07','07:00')}, NULL, NULL, 'present');
      ${rows('public.dtr_source_conflicts', `guard_id='${G2}'`, 6)}`,
      expect: 'pass' },
    { name: 'switch-over day: morning sound-off cell, then DAR filed → DAR wins and stays', check: `${world}
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${G1}','${D2}','DS','start','2026-10-05 07:55+08');
      ${rows('public.dtr_entries', `guard_id='${G1}' AND work_date='2026-10-05' AND source='soundoff'`, 1)}
      ${enrolFrom(D2, '2026-10-05')}
      INSERT INTO public.dar_entries (detachment_id, post_id, work_date, shift, guard_id, status_code, time_in, time_out, draft_or_submitted)
      VALUES ('${D2}','${P1}','2026-10-05','DS','${G1}','present','2026-10-05 08:00+08','2026-10-05 20:00+08','submitted');
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at, hours_rendered) VALUES ('${G1}','${D2}','DS','end','2026-10-05 21:30+08', 13.5);
      ${expect(`(SELECT source||'|'||time_out::text FROM public.dtr_entries WHERE guard_id='${G1}' AND work_date='2026-10-05') = 'dar|2026-10-05 12:00:00+00'`, 'DAR did not win on switch-over day')}`,
      expect: 'pass' },
    { name: 'switch-over day: the morning sound-off cell survives rederive and a sound-off edit/delete once the site owns the date (Decision 3)', check: `${world}
      INSERT INTO public.guard_soundoffs (id, guard_id, detachment_id, shift, type, submitted_at) VALUES ('f0000000-0000-4000-8000-000000000001','${G1}','${D2}','DS','start','2026-10-05 07:55+08');
      ${rows('public.dtr_entries', `guard_id='${G1}' AND work_date='2026-10-05' AND source='soundoff' AND time_out IS NULL`, 1)}
      ${enrolFrom(D2, '2026-10-05')}
      CREATE TEMP TABLE pre_cell AS SELECT id, time_in FROM public.dtr_entries WHERE guard_id='${G1}' AND work_date='2026-10-05';
      ${expect(`(SELECT count(*) FROM pre_cell) = 1 AND (SELECT time_in FROM pre_cell) = ${T('2026-10-05', '07:55')}`, 'switch-over: pre-state not pinned')}
      SELECT public.rederive_dtr_cell('${G1}', DATE '2026-10-05');
      ${expect(`(SELECT count(*) FROM public.dtr_entries e JOIN pre_cell p ON p.id = e.id AND p.time_in = e.time_in WHERE e.guard_id='${G1}' AND e.work_date='2026-10-05' AND e.source='soundoff') = 1`, 'rederive erased/rebuilt the morning cell at an owned date')}
      UPDATE public.guard_soundoffs SET submitted_at = ${T('2026-10-05', '08:10')} WHERE id = 'f0000000-0000-4000-8000-000000000001';
      SELECT public.rederive_dtr_cell('${G1}', DATE '2026-10-05');
      ${expect(`(SELECT count(*) FROM public.dtr_entries e JOIN pre_cell p ON p.id = e.id AND p.time_in = e.time_in WHERE e.guard_id='${G1}' AND e.work_date='2026-10-05' AND e.source='soundoff') = 1`, 'a sound-off edit changed the morning cell at an owned date')}
      UPDATE public.guard_soundoffs SET deleted_at = now() WHERE id = 'f0000000-0000-4000-8000-000000000001';
      SELECT public.rederive_dtr_cell('${G1}', DATE '2026-10-05');
      ${expect(`(SELECT count(*) FROM public.dtr_entries e JOIN pre_cell p ON p.id = e.id AND p.time_in = e.time_in WHERE e.guard_id='${G1}' AND e.work_date='2026-10-05' AND e.source='soundoff') = 1`, 'a sound-off delete erased the morning cell at an owned date')}
      ${rows('public.dtr_entries', `guard_id='${G1}' AND work_date='2026-10-05'`, 1)}`,
      expect: 'pass' },
    { name: 'switch-over control: at a NON-owned date rederive still deletes and replays the sound-off cell', check: `${world}
      INSERT INTO public.guard_soundoffs (id, guard_id, detachment_id, shift, type, submitted_at) VALUES ('f0000000-0000-4000-8000-000000000002','${G1}','${D2}','DS','start','2026-10-05 07:55+08');
      CREATE TEMP TABLE pre_cell AS SELECT id, time_in FROM public.dtr_entries WHERE guard_id='${G1}' AND work_date='2026-10-05';
      ${expect(`(SELECT count(*) FROM pre_cell) = 1 AND (SELECT time_in FROM pre_cell) = ${T('2026-10-05', '07:55')}`, 'control: pre-state not pinned')}
      ${expect(`NOT public.dar_owns_hours('${D2}', DATE '2026-10-05')`, 'control: date unexpectedly owned')}
      UPDATE public.guard_soundoffs SET submitted_at = ${T('2026-10-05', '08:10')} WHERE id = 'f0000000-0000-4000-8000-000000000002';
      SELECT public.rederive_dtr_cell('${G1}', DATE '2026-10-05');
      ${rows('public.dtr_entries', `guard_id='${G1}' AND work_date='2026-10-05' AND source='soundoff'`, 1)}
      ${expect(`(SELECT count(*) FROM public.dtr_entries e WHERE e.guard_id='${G1}' AND e.work_date='2026-10-05' AND e.id IN (SELECT id FROM pre_cell)) = 0`, 'control: the old cell was not deleted')}
      ${expect(`(SELECT time_in FROM public.dtr_entries WHERE guard_id='${G1}' AND work_date='2026-10-05') = ${T('2026-10-05', '08:10')}`, 'control: the cell was not replayed from the edited sound-off')}
      UPDATE public.guard_soundoffs SET deleted_at = now() WHERE id = 'f0000000-0000-4000-8000-000000000002';
      SELECT public.rederive_dtr_cell('${G1}', DATE '2026-10-05');
      ${rows('public.dtr_entries', `guard_id='${G1}' AND work_date='2026-10-05'`, 0)}`,
      expect: 'pass' },
    { name: 'after Stop, re-saving an old sound-off for a previously owned day does not overwrite its DAR cell', check: `${world} ${DAR_CELL(G1,'2026-10-05')}
      ${asService}
      UPDATE public.detachments SET dar_owns_hours_from = NULL WHERE id = '${D1}';
      ${asOwner}
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${G1}','${D1}','DS','start','2026-10-05 06:00+08');
      SELECT public.rederive_dtr_cell('${G1}', DATE '2026-10-05');
      ${expect(`(SELECT source||'|'||time_in::text FROM public.dtr_entries WHERE guard_id='${G1}' AND work_date='2026-10-05') = 'dar|2026-10-05 00:00:00+00'`, 'stopping DAR hours exposed a past DAR cell')}`,
      expect: 'pass' },
    { name: 'rederive after the DAR drops the guard leaves NO cell at an owned date', check: `${world}
      INSERT INTO public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, status_code, time_in, time_out, draft_or_submitted)
      VALUES ('e0000000-0000-4000-8000-000000000001','${D1}','${P1}','2026-10-05','DS','${G1}','present','2026-10-05 08:00+08','2026-10-05 20:00+08','submitted');
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${G1}','${D1}','DS','start','2026-10-05 08:05+08');
      UPDATE public.dar_entries SET guard_id = NULL, unmanned_reason = 'x' WHERE id = 'e0000000-0000-4000-8000-000000000001';
      ${rows('public.dtr_entries', `guard_id='${G1}' AND work_date='2026-10-05'`, 0)}`,
      expect: 'pass' },
    { name: 'RACE (start): a plain-site sound-off blocked on an uncommitted DAR write does not overwrite it',
      setup: '', inject: world, race: START_RACE,
      check: `${expect(`(SELECT source||'|'||time_in::text FROM public.dtr_entries WHERE guard_id='${G1}' AND work_date='2026-10-05') = 'dar|2026-10-05 00:00:00+00'`, 'race: sound-off overwrote the DAR cell')}
      ${rows('public.dtr_source_conflicts', `guard_id='${G1}' AND resolution='kept_prior'`, 1)}`,
      expect: 'pass' },
    { name: 'RACE (day_off): refusal after the wait is still logged (outcome-based)',
      setup: '', inject: world, race: DAY_OFF_RACE,
      check: `${expect(`(SELECT status FROM public.dtr_entries WHERE guard_id='${G1}' AND work_date='2026-10-06') = 'present'`, 'race: day-off overwrote the DAR cell')}
      ${rows('public.dtr_source_conflicts', `guard_id='${G1}' AND resolution='kept_prior' AND new_status='day_off'`, 1)}`,
      expect: 'pass' },
    { name: 'RACE CONTROL: without the fix the start race overwrites the DAR cell', payload: PRE_FIX,
      setup: '', inject: world, race: START_RACE,
      check: `${expect(`(SELECT source FROM public.dtr_entries WHERE guard_id='${G1}' AND work_date='2026-10-05') = 'dar'`, 'race: sound-off overwrote the DAR cell')}`,
      expectError: 'race: sound-off overwrote the DAR cell' },
    { name: 'RACE (identical refusals): two concurrent replays of the same refused sound-off log ONE kept_prior',
      setup: '', inject: `${world} ${DAR_CELL(G1,'2026-10-05')}`, race: REFUSAL_RACE,
      check: `${rows('public.dtr_source_conflicts', `guard_id='${G1}' AND work_date='2026-10-05' AND resolution='kept_prior' AND to_source='soundoff'`, 1)}
      ${expect(`(SELECT source||'|'||time_in::text FROM public.dtr_entries WHERE guard_id='${G1}' AND work_date='2026-10-05') = 'dar|2026-10-05 00:00:00+00'`, 'refusal race changed the DAR cell')}`,
      expect: 'pass' },
    { name: 'RACE CONTROL (identical refusals): a logger WITHOUT FOR UPDATE logs the refusal twice',
      setup: '', inject: `${world} ${DAR_CELL(G1,'2026-10-05')} ${LOGGER_NO_LOCK}`, race: REFUSAL_RACE,
      check: `${rows('public.dtr_source_conflicts', `guard_id='${G1}' AND work_date='2026-10-05' AND resolution='kept_prior' AND to_source='soundoff'`, 1)}`,
      expectError: 'expected 1 row(s) in public.dtr_source_conflicts' },
    { name: 'confirmed tick: unchanged re-submit keeps it; a changed value clears it', check: `${world}
      INSERT INTO public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, status_code, time_in, time_out, draft_or_submitted)
      VALUES ('e0000000-0000-4000-8000-000000000002','${D1}','${P1}','2026-10-05','DS','${G1}','present','2026-10-05 08:00+08','2026-10-05 20:00+08','submitted');
      UPDATE public.dtr_entries SET confirmed_by='${U1}', confirmed_at=now() WHERE guard_id='${G1}' AND work_date='2026-10-05';
      UPDATE public.dar_entries SET draft_or_submitted='amended' WHERE id='e0000000-0000-4000-8000-000000000002';
      ${expect(`(SELECT confirmed_by FROM public.dtr_entries WHERE guard_id='${G1}' AND work_date='2026-10-05') = '${U1}'`, 'unchanged re-submit cleared the confirmed tick')}
      UPDATE public.dar_entries SET time_out='2026-10-05 21:00+08' WHERE id='e0000000-0000-4000-8000-000000000002';
      ${expect(`(SELECT confirmed_by FROM public.dtr_entries WHERE guard_id='${G1}' AND work_date='2026-10-05') IS NULL`, 'changed re-submit kept the confirmed tick')}`,
      expect: 'pass' },
    { name: 'confirmed tick: shifting both times by an hour (same hours) clears it', check: `${world}
      INSERT INTO public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, status_code, time_in, time_out, draft_or_submitted)
      VALUES ('e0000000-0000-4000-8000-000000000005','${D1}','${P1}','2026-10-05','DS','${G1}','present','2026-10-05 08:00+08','2026-10-05 20:00+08','submitted');
      UPDATE public.dtr_entries SET confirmed_by='${U1}', confirmed_at=now() WHERE guard_id='${G1}' AND work_date='2026-10-05';
      ${rows('public.dtr_entries', `guard_id='${G1}' AND work_date='2026-10-05' AND confirmed_by='${U1}'`, 1)}
      UPDATE public.dar_entries SET time_in='2026-10-05 09:00+08', time_out='2026-10-05 21:00+08' WHERE id='e0000000-0000-4000-8000-000000000005';
      ${rows('public.dtr_entries', `guard_id='${G1}' AND work_date='2026-10-05'`, 1)}
      ${rows('public.dtr_entries', `guard_id='${G1}' AND work_date='2026-10-05' AND time_in='2026-10-05 09:00+08' AND time_out='2026-10-05 21:00+08' AND hours_worked = 12`, 1)}
      ${expect(`(SELECT confirmed_by FROM public.dtr_entries WHERE guard_id='${G1}' AND work_date='2026-10-05') IS NULL`, 'shifted times kept the tick')}`,
      expect: 'pass' },
    { name: 'confirmed tick kept for unchanged day_off and unchanged time-in-only rows', check: `${world}
      INSERT INTO public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, status_code, draft_or_submitted)
      VALUES ('e0000000-0000-4000-8000-000000000003','${D1}','${P1}','2026-10-06','DS','${G1}','day_off','submitted');
      UPDATE public.dtr_entries SET confirmed_by='${U1}', confirmed_at=now() WHERE guard_id='${G1}' AND work_date='2026-10-06';
      UPDATE public.dar_entries SET notes='x' WHERE id='e0000000-0000-4000-8000-000000000003';
      ${expect(`(SELECT confirmed_by FROM public.dtr_entries WHERE guard_id='${G1}' AND work_date='2026-10-06') = '${U1}'`, 'day_off re-submit cleared the tick')}
      INSERT INTO public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, status_code, time_in, draft_or_submitted)
      VALUES ('e0000000-0000-4000-8000-000000000004','${D1}','${P2}','2026-10-07','DS','${G2}','present','2026-10-07 08:00+08','submitted');
      UPDATE public.dtr_entries SET confirmed_by='${U1}', confirmed_at=now() WHERE guard_id='${G2}' AND work_date='2026-10-07';
      UPDATE public.dar_entries SET notes='y' WHERE id='e0000000-0000-4000-8000-000000000004';
      ${expect(`(SELECT confirmed_by FROM public.dtr_entries WHERE guard_id='${G2}' AND work_date='2026-10-07') = '${U1}'`, 'time-in-only re-submit cleared the tick')}`,
      expect: 'pass' },
    { name: 'a confirmed sound-off cell taken over by the DAR (switch-over day) loses its tick', check: `${world}
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${G1}','${D2}','DS','start','2026-10-05 08:00+08');
      UPDATE public.dtr_entries SET confirmed_by='${U1}', confirmed_at=now() WHERE guard_id='${G1}' AND work_date='2026-10-05';
      ${rows('public.dtr_entries', `guard_id='${G1}' AND work_date='2026-10-05' AND source='soundoff' AND confirmed_by='${U1}'`, 1)}
      ${enrolFrom(D2, '2026-10-05')}
      INSERT INTO public.dar_entries (detachment_id, post_id, work_date, shift, guard_id, status_code, time_in, draft_or_submitted)
      VALUES ('${D2}','${P1}','2026-10-05','DS','${G1}','present','2026-10-05 08:00+08','submitted');
      ${rows('public.dtr_entries', `guard_id='${G1}' AND work_date='2026-10-05' AND source='dar'`, 1)}
      ${expect(`(SELECT confirmed_by FROM public.dtr_entries WHERE guard_id='${G1}' AND work_date='2026-10-05') IS NULL`, 'takeover kept a sound-off tick')}`,
      expect: 'pass' },
    { name: 'start-only DAR restates a DAR cell: full 08–16 (undertime, extension, 8h) → start-only clears out, hours and every flag', check: `${world}
      INSERT INTO public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, status_code, time_in, time_out, draft_or_submitted)
      VALUES ('e0000000-0000-4000-8000-000000000006','${D1}','${P1}','2026-10-05','DS','${G1}','present','2026-10-05 08:00+08','2026-10-05 16:00+08','submitted');
      -- the dtr_is_extension stub is always false: set the flag by hand so the restate line is observable
      UPDATE public.dtr_entries SET is_extension = true WHERE guard_id='${G1}' AND work_date='2026-10-05';
      ${rows('public.dtr_entries', `guard_id='${G1}' AND work_date='2026-10-05' AND source='dar' AND hours_worked = 8 AND hours_rendered = 8 AND is_undertime IS TRUE AND is_extension IS TRUE AND time_out='2026-10-05 16:00+08'`, 1)}
      UPDATE public.dar_entries SET time_out = NULL, draft_or_submitted = 'amended' WHERE id='e0000000-0000-4000-8000-000000000006';
      ${rows('public.dtr_entries', `guard_id='${G1}' AND work_date='2026-10-05'`, 1)}
      ${expect(`(SELECT time_out IS NULL AND hours_worked IS NULL AND hours_rendered IS NULL AND status='present' FROM public.dtr_entries WHERE guard_id='${G1}' AND work_date='2026-10-05')`, 'start-only DAR left old hours')}
      ${expect(`(SELECT is_undertime IS NOT TRUE AND is_extension IS NOT TRUE FROM public.dtr_entries WHERE guard_id='${G1}' AND work_date='2026-10-05')`, 'start-only DAR kept an undertime / extension flag')}
      ${expect(`(SELECT flag_type = 'missing_end' FROM public.dtr_entries WHERE guard_id='${G1}' AND work_date='2026-10-05')`, 'start-only DAR cell expected flag_type missing_end')}`,
      expect: 'pass' },
    { name: 'start-only DAR after a leave DAR gives present (not leave)', check: `${world}
      INSERT INTO public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, status_code, draft_or_submitted)
      VALUES ('e0000000-0000-4000-8000-000000000007','${D1}','${P1}','2026-10-05','DS','${G1}','VL','submitted');
      UPDATE public.dar_entries SET status_code='present', time_in='2026-10-05 08:00+08' WHERE id='e0000000-0000-4000-8000-000000000007';
      ${expect(`(SELECT status FROM public.dtr_entries WHERE guard_id='${G1}' AND work_date='2026-10-05') = 'present'`, 'leave survived a start-only present DAR')}`,
      expect: 'pass' },
    { name: 'at a NON-owned date a start-only DAR keeps the sound-off out-time and hours on EVERY submission (first, notes-only, unchanged)', check: `${world}
      ${expect(`NOT public.dar_owns_hours('${D3}', DATE '2026-10-05')`, 'D3 must not own 2026-10-05')}
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${G2}','${D3}','DS','start','2026-10-05 08:00+08');
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at, hours_rendered) VALUES ('${G2}','${D3}','DS','end','2026-10-05 20:00+08', 12);
      ${rows('public.dtr_entries', `guard_id='${G2}' AND work_date='2026-10-05' AND source='soundoff' AND time_out='2026-10-05 20:00+08' AND hours_worked IS NOT NULL`, 1)}
      INSERT INTO public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, status_code, time_in, draft_or_submitted)
      VALUES ('e0000000-0000-4000-8000-000000000008','${D3}','${P2}','2026-10-05','DS','${G2}','present','2026-10-05 08:05+08','submitted');
      ${rows('public.dtr_entries', `guard_id='${G2}' AND work_date='2026-10-05' AND source='dar' AND time_out='2026-10-05 20:00+08' AND hours_worked IS NOT NULL AND hours_rendered = 12`, 1)}
      UPDATE public.dtr_entries SET confirmed_by='${U1}', confirmed_at=now() WHERE guard_id='${G2}' AND work_date='2026-10-05';
      UPDATE public.dar_entries SET notes = 'n1', draft_or_submitted = 'amended' WHERE id = 'e0000000-0000-4000-8000-000000000008';
      ${rows('public.dtr_entries', `guard_id='${G2}' AND work_date='2026-10-05' AND source='dar' AND time_out='2026-10-05 20:00+08' AND hours_worked IS NOT NULL AND hours_rendered = 12`, 1)}
      ${expect(`(SELECT confirmed_by FROM public.dtr_entries WHERE guard_id='${G2}' AND work_date='2026-10-05') = '${U1}'`, 'notes-only re-submit of a merged non-owned cell cleared the tick')}
      UPDATE public.dar_entries SET draft_or_submitted = 'amended' WHERE id = 'e0000000-0000-4000-8000-000000000008';
      ${expect(`(SELECT time_out FROM public.dtr_entries WHERE guard_id='${G2}' AND work_date='2026-10-05') = '2026-10-05 20:00+08'`, 'non-owned repeated start-only DAR erased the sound-off out-time')}`,
      expect: 'pass' },
    { name: 'at a NON-owned date a start-only present DAR keeps a leave / day_off status (live behaviour)', check: `${world}
      INSERT INTO public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, status_code, draft_or_submitted)
      VALUES ('e0000000-0000-4000-8000-000000000009','${D3}','${P1}','2026-10-05','DS','${G1}','VL','submitted');
      ${rows('public.dtr_entries', `guard_id='${G1}' AND work_date='2026-10-05' AND status='leave' AND source='dar'`, 1)}
      UPDATE public.dar_entries SET status_code='present', time_in='2026-10-05 08:00+08', draft_or_submitted='amended' WHERE id='e0000000-0000-4000-8000-000000000009';
      ${expect(`(SELECT status FROM public.dtr_entries WHERE guard_id='${G1}' AND work_date='2026-10-05') = 'leave'`, 'non-owned start-only DAR forced leave to present')}
      INSERT INTO public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, status_code, draft_or_submitted)
      VALUES ('e0000000-0000-4000-8000-00000000000a','${D3}','${P2}','2026-10-06','DS','${G2}','day_off','submitted');
      ${rows('public.dtr_entries', `guard_id='${G2}' AND work_date='2026-10-06' AND status='day_off' AND source='dar'`, 1)}
      UPDATE public.dar_entries SET status_code='present', time_in='2026-10-06 08:00+08', draft_or_submitted='amended' WHERE id='e0000000-0000-4000-8000-00000000000a';
      ${expect(`(SELECT status FROM public.dtr_entries WHERE guard_id='${G2}' AND work_date='2026-10-06') = 'day_off'`, 'non-owned start-only DAR forced day_off to present')}`,
      expect: 'pass' },
    { name: 'confirmed tick: a merged cell confirmed at 10 declared hours loses its tick when the full DAR rewrites hours_rendered to 12 (non-owned, then enrolled between submissions)', check: `${world}
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${G2}','${D3}','DS','start','2026-10-05 08:00+08');
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at, hours_rendered) VALUES ('${G2}','${D3}','DS','end','2026-10-05 20:00+08', 10);
      INSERT INTO public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, status_code, time_in, draft_or_submitted)
      VALUES ('e0000000-0000-4000-8000-00000000000b','${D3}','${P2}','2026-10-05','DS','${G2}','present','2026-10-05 08:00+08','submitted');
      ${rows('public.dtr_entries', `guard_id='${G2}' AND work_date='2026-10-05' AND source='dar' AND time_out='2026-10-05 20:00+08' AND hours_rendered = 10`, 1)}
      UPDATE public.dtr_entries SET confirmed_by='${U1}', confirmed_at=now() WHERE guard_id='${G2}' AND work_date='2026-10-05';
      ${rows('public.dtr_entries', `guard_id='${G2}' AND work_date='2026-10-05' AND confirmed_by='${U1}'`, 1)}
      UPDATE public.dar_entries SET time_out='2026-10-05 20:00+08', draft_or_submitted='amended' WHERE id='e0000000-0000-4000-8000-00000000000b';
      ${rows('public.dtr_entries', `guard_id='${G2}' AND work_date='2026-10-05' AND hours_rendered = 12`, 1)}
      ${expect(`(SELECT confirmed_by FROM public.dtr_entries WHERE guard_id='${G2}' AND work_date='2026-10-05') IS NULL`, 'tick survived a change of the displayed hours (non-owned)')}
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${G1}','${D3}','DS','start','2026-10-06 08:00+08');
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at, hours_rendered) VALUES ('${G1}','${D3}','DS','end','2026-10-06 20:00+08', 10);
      INSERT INTO public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, status_code, time_in, draft_or_submitted)
      VALUES ('e0000000-0000-4000-8000-00000000000c','${D3}','${P1}','2026-10-06','DS','${G1}','present','2026-10-06 08:00+08','submitted');
      ${rows('public.dtr_entries', `guard_id='${G1}' AND work_date='2026-10-06' AND source='dar' AND hours_rendered = 10`, 1)}
      UPDATE public.dtr_entries SET confirmed_by='${U1}', confirmed_at=now() WHERE guard_id='${G1}' AND work_date='2026-10-06';
      ${rows('public.dtr_entries', `guard_id='${G1}' AND work_date='2026-10-06' AND confirmed_by='${U1}'`, 1)}
      ${enrolFrom(D3, '2026-10-06')}
      UPDATE public.dar_entries SET time_out='2026-10-06 20:00+08', draft_or_submitted='amended' WHERE id='e0000000-0000-4000-8000-00000000000c';
      ${rows('public.dtr_entries', `guard_id='${G1}' AND work_date='2026-10-06' AND hours_rendered = 12`, 1)}
      ${expect(`(SELECT confirmed_by FROM public.dtr_entries WHERE guard_id='${G1}' AND work_date='2026-10-06') IS NULL`, 'tick survived a change of the displayed hours (enrolled between submissions)')}`,
      expect: 'pass' },
    { name: 'confirmed tick (non-present branch): a CHANGED status clears it (day_off → VL)', check: `${world}
      INSERT INTO public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, status_code, draft_or_submitted)
      VALUES ('e0000000-0000-4000-8000-00000000000d','${D1}','${P1}','2026-10-06','DS','${G1}','day_off','submitted');
      ${rows('public.dtr_entries', `guard_id='${G1}' AND work_date='2026-10-06' AND status='day_off' AND source='dar'`, 1)}
      UPDATE public.dtr_entries SET confirmed_by='${U1}', confirmed_at=now() WHERE guard_id='${G1}' AND work_date='2026-10-06';
      ${pin(G1, '2026-10-06')}
      UPDATE public.dar_entries SET status_code='VL', draft_or_submitted='amended' WHERE id='e0000000-0000-4000-8000-00000000000d';
      ${rows('public.dtr_entries', `guard_id='${G1}' AND work_date='2026-10-06' AND status='leave' AND source='dar'`, 1)}
      ${expect(`(SELECT confirmed_by IS NULL AND confirmed_at IS NULL FROM public.dtr_entries WHERE guard_id='${G1}' AND work_date='2026-10-06')`, 'a changed non-present status kept the tick')}`,
      expect: 'pass' },
    { name: 'confirmed tick (full branch): a confirmed SOUND-OFF cell taken over by an identical full DAR loses its tick', check: `${world}
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${G2}','${D2}','DS','start','2026-10-07 08:00+08');
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at, hours_rendered) VALUES ('${G2}','${D2}','DS','end','2026-10-07 20:00+08', 12);
      ${rows('public.dtr_entries', `guard_id='${G2}' AND work_date='2026-10-07' AND source='soundoff' AND shift='DS' AND time_in='2026-10-07 08:00+08' AND time_out='2026-10-07 20:00+08' AND hours_worked = 12 AND hours_rendered = 12`, 1)}
      UPDATE public.dtr_entries SET confirmed_by='${U1}', confirmed_at=now() WHERE guard_id='${G2}' AND work_date='2026-10-07';
      ${pin(G2, '2026-10-07')}
      ${enrolFrom(D2, '2026-10-07')}
      INSERT INTO public.dar_entries (detachment_id, post_id, work_date, shift, guard_id, status_code, time_in, time_out, draft_or_submitted)
      VALUES ('${D2}','${P2}','2026-10-07','DS','${G2}','present','2026-10-07 08:00+08','2026-10-07 20:00+08','submitted');
      ${rows('public.dtr_entries', `guard_id='${G2}' AND work_date='2026-10-07' AND source='dar' AND time_in='2026-10-07 08:00+08' AND time_out='2026-10-07 20:00+08' AND hours_worked = 12 AND hours_rendered = 12`, 1)}
      ${expect(`(SELECT confirmed_by IS NULL FROM public.dtr_entries WHERE guard_id='${G2}' AND work_date='2026-10-07')`, 'a full DAR taking over a confirmed sound-off cell kept the tick')}`,
      expect: 'pass' },
    { name: 'confirmed tick (non-present branch): a confirmed SOUND-OFF day_off cell taken over by a DAR day_off loses its tick', check: `${world}
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${G1}','${D2}','DS','day_off','2026-10-08 07:00+08');
      ${rows('public.dtr_entries', `guard_id='${G1}' AND work_date='2026-10-08' AND status='day_off' AND source='soundoff' AND hours_worked = 0 AND time_in IS NULL AND time_out IS NULL AND hours_rendered IS NULL`, 1)}
      UPDATE public.dtr_entries SET confirmed_by='${U1}', confirmed_at=now() WHERE guard_id='${G1}' AND work_date='2026-10-08';
      ${pin(G1, '2026-10-08')}
      ${enrolFrom(D2, '2026-10-08')}
      INSERT INTO public.dar_entries (detachment_id, post_id, work_date, shift, guard_id, status_code, draft_or_submitted)
      VALUES ('${D2}','${P1}','2026-10-08','DS','${G1}','day_off','submitted');
      ${rows('public.dtr_entries', `guard_id='${G1}' AND work_date='2026-10-08' AND status='day_off' AND source='dar'`, 1)}
      ${expect(`(SELECT confirmed_by IS NULL FROM public.dtr_entries WHERE guard_id='${G1}' AND work_date='2026-10-08')`, 'a DAR day_off taking over a confirmed sound-off day_off kept the tick')}`,
      expect: 'pass' },
    { name: 'sessions: night shift buckets to the start day; latest start/end; name; claims counted', check: `${world}
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES
        ('${G1}','${D1}','NS','start','2026-10-05 19:55+08'), ('${G1}','${D1}','NS','start','2026-10-05 20:01+08');
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at, hours_rendered) VALUES ('${G1}','${D1}','NS','end','2026-10-06 08:03+08', 12);
      INSERT INTO public.dar_entries (detachment_id, post_id, work_date, shift, guard_id, status_code, time_in, time_out, draft_or_submitted)
      VALUES ('${D1}','${P1}','2026-10-05','NS','${G1}','present','2026-10-05 20:00+08','2026-10-06 08:00+08','submitted');
      ${expect(`(SELECT count(*) FROM public.soundoff_sessions_for(ARRAY['${D1}']::uuid[], DATE '2026-10-05', DATE '2026-10-06')) = 1`, 'night shift split across two days')}
      ${expect(`(SELECT work_date = DATE '2026-10-05' AND start_at = ${T('2026-10-05','20:01')} AND end_at = ${T('2026-10-06','08:03')} AND hours_rendered = 12 AND guard_name = 'Ana Reyes' AND dar_claims = 1 AND dar_entry_id IS NOT NULL FROM public.soundoff_sessions_for(ARRAY['${D1}']::uuid[], DATE '2026-10-05', DATE '2026-10-05'))`, 'wrong night session')}
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${G2}','${D1}','DS','start','2026-10-06 08:00+08');
      ${expect(`(SELECT count(*) FROM public.soundoff_sessions_for(ARRAY['${D1}']::uuid[], DATE '2026-10-05', DATE '2026-10-05')) = 1`, 'a session of the NEXT work date leaked into the requested range')}
      ${expect(`(SELECT count(*) FROM public.soundoff_sessions_for(ARRAY['${D1}']::uuid[], DATE '2026-10-05', DATE '2026-10-06')) = 2`, 'the wider range lost a session')}`,
      expect: 'pass' },
    { name: 'sessions: day-off only → is_day_off; deleted ignored; other sites excluded; drafts counted, not claims', check: `${world}
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${G2}','${D1}','DS','day_off','2026-10-05 07:00+08');
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at, deleted_at) VALUES ('${G1}','${D1}','DS','start','2026-10-05 08:00+08', now());
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${G1}','${D2}','DS','start','2026-10-05 08:00+08');
      INSERT INTO public.dar_entries (detachment_id, post_id, work_date, shift, guard_id, status_code, draft_or_submitted) VALUES ('${D1}','${P2}','2026-10-05','DS','${G2}','day_off','draft');
      ${expect(`(SELECT count(*) = 1 AND bool_and(is_day_off) AND bool_and(dar_claims = 0) AND bool_and(dar_drafts = 1) FROM public.soundoff_sessions_for(ARRAY['${D1}']::uuid[], DATE '2026-10-05', DATE '2026-10-05'))`, 'day-off / deleted / other-site / draft handling wrong')}`,
      expect: 'pass' },
    { name: 'resolve keep_dar: one resolution, DAR untouched, snapshots filled', check: `${world} ${CONFLICT_WORLD} ${resolve('keep_dar', EXPECTED, D1, DAR_AA, "'checked CCTV'")}
      ${rows('public.dtr_conflict_resolutions', `choice='keep_dar' AND note='checked CCTV' AND dar_snapshot->>'status'='present' AND (soundoff_snapshot->>'hours')::numeric = 14`, 1)}
      ${expect(`(SELECT time_out FROM public.dar_entries WHERE guard_id='${G1}') = '2026-10-05 20:00+08'`, 'keep_dar changed the DAR')}`,
      expect: 'pass' },
    { name: 'resolve use_soundoff: amends the DAR (times, amended, actor) and the cell follows', check: `${world} ${CONFLICT_WORLD} ${resolve('use_soundoff')}
      ${expect(`(SELECT time_out::text||'|'||draft_or_submitted||'|'||updated_by_user_id::text FROM public.dar_entries WHERE guard_id='${G1}') = '2026-10-05 14:00:00+00|amended|${U1}'`, 'DAR not amended')}
      ${expect(`(SELECT time_out FROM public.dtr_entries WHERE guard_id='${G1}' AND work_date='2026-10-05') = '2026-10-05 22:00+08'`, 'cell did not follow the DAR')}`,
      expect: 'pass' },
    { name: 'resolve use_soundoff: a non-present DAR code becomes present with the sound-off times', check: `${world}
      INSERT INTO public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, status_code, draft_or_submitted)
      VALUES ('e0000000-0000-4000-8000-0000000000bb','${D1}','${P1}','2026-10-08','DS','${G2}','day_off','submitted');
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${G2}','${D1}','DS','start','2026-10-08 08:00+08');
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at, hours_rendered) VALUES ('${G2}','${D1}','DS','end','2026-10-08 20:00+08', 12);
      SELECT public.resolve_dtr_conflict('${G2}', DATE '2026-10-08', '${D1}', 'e0000000-0000-4000-8000-0000000000bb', 'use_soundoff', '${U1}',
        jsonb_build_object('cell_updated_at', (SELECT updated_at FROM public.dtr_entries WHERE guard_id='${G2}' AND work_date='2026-10-08'),
                           'start_at','2026-10-08 08:00+08','end_at','2026-10-08 20:00+08','is_day_off',false,'hours',12), NULL);
      ${expect(`(SELECT status_code FROM public.dar_entries WHERE guard_id='${G2}' AND work_date='2026-10-08') = 'present'`, 'non-present DAR not switched to present')}`,
      expect: 'pass' },
    { name: 'resolve use_soundoff with a day-off session sets day_off and clears the times', check: `${world}
      INSERT INTO public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, status_code, time_in, time_out, draft_or_submitted)
      VALUES ('e0000000-0000-4000-8000-0000000000cc','${D1}','${P1}','2026-10-09','DS','${G2}','present','2026-10-09 08:00+08','2026-10-09 20:00+08','submitted');
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${G2}','${D1}','DS','day_off','2026-10-09 07:00+08');
      SELECT public.resolve_dtr_conflict('${G2}', DATE '2026-10-09', '${D1}', 'e0000000-0000-4000-8000-0000000000cc', 'use_soundoff', '${U1}',
        jsonb_build_object('cell_updated_at', (SELECT updated_at FROM public.dtr_entries WHERE guard_id='${G2}' AND work_date='2026-10-09'),
                           'start_at',NULL,'end_at',NULL,'is_day_off',true,'hours',NULL), NULL);
      ${expect(`(SELECT status_code||'|'||coalesce(time_in::text,'-')||'|'||coalesce(time_out::text,'-') FROM public.dar_entries WHERE guard_id='${G2}' AND work_date='2026-10-09') = 'day_off|-|-'`, 'day-off resolve did not set day_off without times')}
      ${expect(`(SELECT status FROM public.dtr_entries WHERE guard_id='${G2}' AND work_date='2026-10-09') = 'day_off'`, 'cell did not follow the day-off DAR')}`,
      expect: 'pass' },
    { name: 'stale: DAR amended after the screen loaded → EWT01', check: `${world} ${CONFLICT_WORLD}
      CREATE TEMP TABLE tok AS SELECT ${EXPECTED} AS t;
      UPDATE public.dar_entries SET time_out = '2026-10-05 20:30+08' WHERE guard_id='${G1}';
      ${resolve('keep_dar', '(SELECT t FROM tok)')}`,
      expectError: 'This cell changed while you were looking' },
    { name: 'stale: only the declared sound-off hours changed → EWT01', check: `${world} ${CONFLICT_WORLD}
      CREATE TEMP TABLE tok AS SELECT ${EXPECTED} AS t;
      UPDATE public.guard_soundoffs SET hours_rendered = 13 WHERE type='end' AND guard_id='${G1}';
      ${resolve('keep_dar', '(SELECT t FROM tok)')}`,
      expectError: 'This cell changed while you were looking' },
    { name: 'EWT01 is the SQLSTATE (not 40001)', check: `${world} ${CONFLICT_WORLD}
      CREATE TEMP TABLE tok AS SELECT ${EXPECTED} AS t;
      UPDATE public.dar_entries SET time_out = '2026-10-05 20:30+08' WHERE guard_id='${G1}';
      DO $t$ BEGIN
        PERFORM public.resolve_dtr_conflict('${G1}', DATE '2026-10-05', '${D1}', ${DAR_AA}, 'keep_dar', '${U1}', (SELECT t FROM tok), NULL);
        RAISE EXCEPTION 'no error';
      EXCEPTION WHEN SQLSTATE 'EWT01' THEN NULL; END $t$;`,
      expect: 'pass' },
    { name: 'forged site: a request naming a different detachment is refused (42501)', check: `${world} ${CONFLICT_WORLD} ${resolve('keep_dar', EXPECTED, D2)}`,
      expectError: 'This DAR entry belongs to another site' },
    { name: 'different DAR row id than the screen showed → EWT01', check: `${world} ${CONFLICT_WORLD}
      ${resolve('keep_dar', EXPECTED, D1, `'e0000000-0000-4000-8000-0000000000ff'::uuid`)}`,
      expectError: 'This cell changed while you were looking' },
    { name: 'use_soundoff refuses an incomplete sound-off', check: `${world}
      INSERT INTO public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, status_code, time_in, time_out, draft_or_submitted)
      VALUES ('e0000000-0000-4000-8000-0000000000aa','${D1}','${P1}','2026-10-05','DS','${G1}','present','2026-10-05 08:00+08','2026-10-05 20:00+08','submitted');
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${G1}','${D1}','DS','start','2026-10-05 09:30+08');
      ${resolve('use_soundoff', `jsonb_build_object('cell_updated_at', (SELECT updated_at FROM public.dtr_entries WHERE guard_id='${G1}'), 'start_at','2026-10-05 09:30+08','end_at',NULL,'is_day_off',false,'hours',NULL)`)}`,
      expectError: 'The sound-off is incomplete' },
    { name: 'a guard on two DAR rows for the date is refused', check: `${world} ${CONFLICT_WORLD}
      INSERT INTO public.dar_entries (detachment_id, post_id, work_date, shift, guard_id, status_code, time_in, draft_or_submitted)
      VALUES ('${D1}','${P2}','2026-10-05','NS','${G1}','present','2026-10-05 20:00+08','submitted');
      ${resolve('keep_dar')}`,
      expectError: 'This guard is on 2 DAR entries for this date' },
    { name: 'a DAR claim with no sound-off at all → refused (nothing to disagree with)', check: `${world}
      INSERT INTO public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, status_code, time_in, time_out, draft_or_submitted)
      VALUES ('e0000000-0000-4000-8000-0000000000aa','${D1}','${P1}','2026-10-05','DS','${G1}','present','2026-10-05 08:00+08','2026-10-05 20:00+08','submitted');
      ${resolve('keep_dar', `'{}'::jsonb`)}`,
      expectError: 'There is no sound-off for this guard on this date' },
    { name: 'no submitted DAR row → refused', check: `${world}
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${G1}','${D1}','DS','start','2026-10-05 09:30+08');
      ${resolve('keep_dar', `'{}'::jsonb`)}`,
      expectError: 'There is no submitted DAR entry for this guard on this date' },
    { name: 'resolutions RLS: SA reads nothing, admin reads the row; RPCs service_role only', check: `${world} ${CONFLICT_WORLD} ${resolve('keep_dar')}
      ${asUser(U2)}
      ${expect(`(SELECT count(*) FROM public.dtr_conflict_resolutions) = 0`, 'SA can read resolutions')}
      ${asUser(U1)}
      ${expect(`(SELECT count(*) FROM public.dtr_conflict_resolutions) = 1`, 'admin cannot read resolutions')}
      ${asOwner}
      ${expect(`NOT has_function_privilege('authenticated','public.resolve_dtr_conflict(uuid,date,uuid,uuid,text,uuid,jsonb,text)','EXECUTE')`, 'authenticated can call resolve')}
      ${expect(`NOT has_function_privilege('authenticated','public.soundoff_sessions_for(uuid[],date,date)','EXECUTE')`, 'authenticated can call sessions')}`,
      expect: 'pass' },
    { name: 'use_soundoff refuses a hand-corrected cell (keeps its hours)', check: `${world} ${CONFLICT_WORLD}
      UPDATE public.dtr_entries SET manually_edited_at = now() WHERE guard_id='${G1}' AND work_date='2026-10-05';
      ${resolve('use_soundoff')}`,
      expectError: 'This cell was corrected by hand and keeps its hours.' },
    { name: 'NULL site is refused before any lock (22023)', check: `${world} ${CONFLICT_WORLD}
      DO $t$ BEGIN
        PERFORM public.resolve_dtr_conflict('${G1}', DATE '2026-10-05', NULL, ${DAR_AA}, 'keep_dar', '${U1}', '{}'::jsonb, NULL);
        RAISE EXCEPTION 'no error';
      EXCEPTION WHEN SQLSTATE '22023' THEN NULL; END $t$;`,
      expect: 'pass' },
    { name: 'RACE (resolve vs resolve, same site/date, real flag trigger): serialised on the advisory lock; both succeed',
      setup: '', inject: `${world} ${CONFLICT_WORLD} ${CONFLICT_WORLD_G2}`, race: RESOLVE_RACE,
      check: `${rows('public.dtr_conflict_resolutions', `choice='use_soundoff' AND work_date='2026-10-05'`, 2)}
      ${rows('public.dar_entries', `work_date='2026-10-05' AND draft_or_submitted='amended' AND time_out='2026-10-05 22:00+08'`, 2)}
      ${rows('public.dtr_entries', `work_date='2026-10-05' AND time_out='2026-10-05 22:00+08' AND source='dar'`, 2)}`,
      expect: 'pass' },
    { name: 'RACE (DAR save of another guard, then resolve): the resolve waits, then succeeds — the flag recompute does not stale it',
      setup: '', inject: `${world} ${CONFLICT_WORLD} ${CONFLICT_WORLD_G2}`, race: SAVE_THEN_RESOLVE_RACE,
      check: `${rows('public.dtr_conflict_resolutions', `guard_id='${G1}' AND choice='keep_dar'`, 1)}
      ${rows('public.dtr_entries', `guard_id='${G2}' AND work_date='2026-10-05' AND time_out='2026-10-05 21:00+08'`, 1)}`,
      expect: 'pass' },
    { name: 'RACE CONTROL (resolve vs resolve): WITHOUT the advisory lock s2 is never seen waiting on it',
      setup: '', inject: `${world} ${CONFLICT_WORLD} ${CONFLICT_WORLD_G2} ${RESOLVE_NO_LOCK}`, race: RESOLVE_RACE,
      check: '', expectError: 'race did not happen: s2 never waited on the resolve lock' },
    { name: 'a switch-over-day SOUND-OFF cell (kept_prior soundoff→soundoff) resolves like any other', check: `${world}
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${G2}','${D2}','DS','start','2026-10-07 08:00+08');
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at, hours_rendered) VALUES ('${G2}','${D2}','DS','end','2026-10-07 20:00+08', 12);
      ${enrolFrom(D2, '2026-10-07')}
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at, hours_rendered) VALUES ('${G2}','${D2}','DS','end','2026-10-07 22:00+08', 14);
      ${rows('public.dtr_source_conflicts', `guard_id='${G2}' AND from_source='soundoff' AND to_source='soundoff'`, 1)}
      INSERT INTO public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, status_code, time_in, time_out, draft_or_submitted)
      VALUES ('e0000000-0000-4000-8000-0000000000dd','${D2}','${P2}','2026-10-07','DS','${G2}','present','2026-10-07 08:00+08','2026-10-07 20:00+08','submitted');
      SELECT public.resolve_dtr_conflict('${G2}', DATE '2026-10-07', '${D2}', 'e0000000-0000-4000-8000-0000000000dd', 'use_soundoff', '${U1}',
        jsonb_build_object('cell_updated_at', (SELECT updated_at FROM public.dtr_entries WHERE guard_id='${G2}' AND work_date='2026-10-07'),
                           'start_at','2026-10-07 08:00+08','end_at','2026-10-07 22:00+08','is_day_off',false,'hours',14), NULL);
      ${rows('public.dtr_conflict_resolutions', `guard_id='${G2}' AND choice='use_soundoff' AND work_date='2026-10-07'`, 1)}
      ${rows('public.dtr_entries', `guard_id='${G2}' AND work_date='2026-10-07' AND source='dar' AND time_out='2026-10-07 22:00+08'`, 1)}`,
      expect: 'pass' },
    { name: 'a second claim visible at the final recount is refused (the detector, simulated in-transaction)', check: `${world} ${CONFLICT_WORLD}
      CREATE FUNCTION public.t_second_claim() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN
        INSERT INTO public.dar_entries (detachment_id, post_id, work_date, shift, guard_id, status_code, time_in, draft_or_submitted)
        VALUES (NEW.detachment_id, '${P2}', NEW.work_date, 'NS', NEW.guard_id, 'present', NEW.work_date + time '20:00' - interval '8 hours', 'submitted');
        RETURN NULL; END $f$;
      CREATE TRIGGER t_second_claim_trg AFTER UPDATE ON public.dar_entries FOR EACH ROW WHEN (NEW.draft_or_submitted = 'amended') EXECUTE FUNCTION public.t_second_claim();
      ${resolve('use_soundoff')}`,
      expectError: 'This guard is now on 2 DAR entries for this date' },
    { name: 'use_soundoff refuses an inverted sound-off pair (latest start after latest end) before writing', check: `${world} ${CONFLICT_WORLD}
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${G1}','${D1}','DS','start','2026-10-05 23:00+08');
      ${resolve('use_soundoff', `jsonb_build_object('cell_updated_at', (SELECT updated_at FROM public.dtr_entries WHERE guard_id='${G1}' AND work_date='2026-10-05'), 'start_at','2026-10-05 23:00+08','end_at','2026-10-05 22:00+08','is_day_off',false,'hours',14)`)}`,
      expectError: "These sound-offs don't make a valid shift" },
    { name: 'use_soundoff refuses a zero-length sound-off pair (end = start)', check: `${world}
      INSERT INTO public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, status_code, time_in, time_out, draft_or_submitted)
      VALUES ('e0000000-0000-4000-8000-0000000000aa','${D1}','${P1}','2026-10-05','DS','${G1}','present','2026-10-05 08:00+08','2026-10-05 20:00+08','submitted');
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${G1}','${D1}','DS','start','2026-10-05 08:00+08');
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at, hours_rendered) VALUES ('${G1}','${D1}','DS','end','2026-10-05 08:00+08', 0);
      ${resolve('use_soundoff', `jsonb_build_object('cell_updated_at', (SELECT updated_at FROM public.dtr_entries WHERE guard_id='${G1}' AND work_date='2026-10-05'), 'start_at','2026-10-05 08:00+08','end_at','2026-10-05 08:00+08','is_day_off',false,'hours',0)`)}`,
      expectError: "These sound-offs don't make a valid shift" },
    { name: 'stale: a new sound-off START after the screen loaded → EWT01 (the cell updated_at does not move)', check: `${world} ${CONFLICT_WORLD}
      CREATE TEMP TABLE tok AS SELECT ${EXPECTED} AS t;
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${G1}','${D1}','DS','start','2026-10-05 08:30+08');
      ${resolve('keep_dar', '(SELECT t FROM tok)')}`,
      expectError: 'This cell changed while you were looking' },
    { name: 'stale: a new sound-off END (same declared hours) after the screen loaded → EWT01', check: `${world} ${CONFLICT_WORLD}
      CREATE TEMP TABLE tok AS SELECT ${EXPECTED} AS t;
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at, hours_rendered) VALUES ('${G1}','${D1}','DS','end','2026-10-05 22:30+08', 14);
      ${resolve('keep_dar', '(SELECT t FROM tok)')}`,
      expectError: 'This cell changed while you were looking' },
    { name: 'stale: a token whose is_day_off disagrees with the current session → EWT01', check: `${world}
      INSERT INTO public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, status_code, time_in, time_out, draft_or_submitted)
      VALUES ('e0000000-0000-4000-8000-0000000000cc','${D1}','${P1}','2026-10-09','DS','${G2}','present','2026-10-09 08:00+08','2026-10-09 20:00+08','submitted');
      INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${G2}','${D1}','DS','day_off','2026-10-09 07:00+08');
      SELECT public.resolve_dtr_conflict('${G2}', DATE '2026-10-09', '${D1}', 'e0000000-0000-4000-8000-0000000000cc', 'keep_dar', '${U1}',
        jsonb_build_object('cell_updated_at', (SELECT updated_at FROM public.dtr_entries WHERE guard_id='${G2}' AND work_date='2026-10-09'),
                           'start_at',NULL,'end_at',NULL,'is_day_off',false,'hours',NULL), NULL);`,
      expectError: 'This cell changed while you were looking' },
    { name: 'forged site is refused with SQLSTATE 42501', check: `${world} ${CONFLICT_WORLD}
      DO $t$ BEGIN ${resolve('keep_dar', EXPECTED, D2).replace(/^SELECT/, 'PERFORM')} RAISE EXCEPTION 'no error'; EXCEPTION WHEN SQLSTATE '42501' THEN NULL; END $t$;`,
      expect: 'pass' },
    { name: 'a different DAR row id is refused with SQLSTATE EWT01', check: `${world} ${CONFLICT_WORLD}
      DO $t$ BEGIN ${resolve('keep_dar', EXPECTED, D1, `'e0000000-0000-4000-8000-0000000000ff'::uuid`).replace(/^SELECT/, 'PERFORM')} RAISE EXCEPTION 'no error'; EXCEPTION WHEN SQLSTATE 'EWT01' THEN NULL; END $t$;`,
      expect: 'pass' },
    { name: 'a claim with no dtr cell at all → EWT01 (fails closed)', check: `${world} ${CONFLICT_WORLD}
      DELETE FROM public.dtr_entries WHERE guard_id='${G1}' AND work_date='2026-10-05';
      ${resolve('keep_dar', `jsonb_build_object('cell_updated_at', NULL, 'start_at','2026-10-05 08:00+08','end_at','2026-10-05 22:00+08','is_day_off',false,'hours',14)`)}`,
      expectError: 'This cell changed while you were looking' },
    { name: 'claims: a draft DAR beside the submitted one is not a claim — resolves against the submitted row', check: `${world}
      INSERT INTO public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, status_code, draft_or_submitted)
      -- post id sorts BEFORE P1, so an unfiltered v_dar select would find the draft first
      VALUES ('e0000000-0000-4000-8000-0000000000ee','${D1}','a0000000-0000-4000-8000-00000000f000','2026-10-05','NS','${G1}','present','draft');
      ${CONFLICT_WORLD}
      ${expect(`(SELECT dar_claims = 1 AND dar_drafts = 1 AND dar_entry_id = ${DAR_AA} FROM public.soundoff_sessions_for(ARRAY['${D1}']::uuid[], DATE '2026-10-05', DATE '2026-10-05'))`, 'draft counted as a claim')}
      ${resolve('keep_dar')}
      ${rows('public.dtr_conflict_resolutions', `guard_id='${G1}' AND dar_entry_id='e0000000-0000-4000-8000-0000000000aa'`, 1)}`,
      expect: 'pass' },
    { name: 'claims: an amended DAR is a claim and resolves', check: `${world} ${CONFLICT_WORLD}
      UPDATE public.dar_entries SET draft_or_submitted = 'amended' WHERE id = ${DAR_AA};
      ${expect(`(SELECT dar_claims = 1 AND dar_entry_id = ${DAR_AA} FROM public.soundoff_sessions_for(ARRAY['${D1}']::uuid[], DATE '2026-10-05', DATE '2026-10-05'))`, 'amended not counted as a claim')}
      ${resolve('keep_dar')}
      ${rows('public.dtr_conflict_resolutions', `guard_id='${G1}' AND dar_entry_id='e0000000-0000-4000-8000-0000000000aa'`, 1)}`,
      expect: 'pass' },
    { name: 'claims: a non-propagating code (BORROWED) beside the DAR is not a claim', check: `${world}
      INSERT INTO public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, status_code, draft_or_submitted)
      VALUES ('e0000000-0000-4000-8000-0000000000ee','${D1}','${P2}','2026-10-05','NS','${G1}','BORROWED','submitted');
      ${CONFLICT_WORLD}
      ${expect(`(SELECT dar_claims = 1 AND dar_entry_id = ${DAR_AA} FROM public.soundoff_sessions_for(ARRAY['${D1}']::uuid[], DATE '2026-10-05', DATE '2026-10-05'))`, 'BORROWED counted as a claim')}
      ${resolve('keep_dar')}
      ${rows('public.dtr_conflict_resolutions', `guard_id='${G1}' AND dar_entry_id='e0000000-0000-4000-8000-0000000000aa'`, 1)}`,
      expect: 'pass' },
    { name: 'postcondition bites: one stripped guard makes the migration refuse with exactly 1 problem',
      payload: STRIPPED, expectError: 'dar_source_of_truth: 1 postcondition(s) failed' },
  ],
}
