// -- replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// sql-arms: one site's DAR per guard per day — dar_payroll_claims, the clash list and the resolver (20270116210000).
// Run: npm run verify:sql-arms -- scripts/sql-arms/20270116210000-dar-payroll-claims.mjs
//
// The REAL two-session races (plan Rev 4 F7 numbering) plus their controls. The fixture carries the live DAR -> DTR write path
// (scripts/sql-arms/fixtures/20270116-dar-claims-live-defs.sql: upsert_dtr_from_dar, dar_apply_entry_to_dtr, the flag recompute, the
// DMC resolver, … dumped from the private stack of this PR), so the lock graph the races probe is the production one.
//
// HOW A RACE IS JUDGED. Every wait is PROVEN, never slept: the holding session (s1) polls pg_stat_activity / pg_locks until the other
// session (s2) is seen waiting (an UNGRANTED advisory lock where the plan says advisory, pg_blocking_pids for row locks) and only then
// commits; a wait that never happens RAISEs RA001 and the arm fails. A loser's error is the arm's `expectError`, shown with its
// SQLSTATE (`\set VERBOSITY verbose`); the check session then pins WHO won (the claim, the DTR cell, the lines that were rolled
// back) and that claims and claiming lines agree both ways, so the winner and the loser cannot be swapped unnoticed.
import fs from 'node:fs'

const migration = fs.readFileSync('supabase/migrations/20270116210000_dar_payroll_claims.sql', 'utf8')
const liveDefs = fs.readFileSync('scripts/sql-arms/fixtures/20270116-dar-claims-live-defs.sql', 'utf8')
// the card save RPC, taken from its own migration so the reciprocal-swap race runs the shipped body
const saveMigration = fs.readFileSync('supabase/migrations/20260914170300_dar_save_entry_locked_time_from_schedule.sql', 'utf8')
const saveRpc = saveMigration.slice(saveMigration.indexOf('CREATE FUNCTION public.dar_save_entry_locked('), saveMigration.indexOf('$function$;', saveMigration.indexOf('CREATE FUNCTION public.dar_save_entry_locked(')) + '$function$;'.length)
// The migration runs in ONE transaction on every real path (apply_migration, replay); the arm must too (LOCK TABLE, SET LOCAL).
const payload = `BEGIN;\n${migration}\nCOMMIT;\n`

const D = '2031-01-15' // a FUTURE work date, owned by both DAR sites
const pad = (n) => String(n).padStart(12, '0')
const g = (n) => `dc200000-0000-4000-8000-${pad(n)}` // guard n
const e = (n) => `dc600000-0000-4000-8000-${pad(n)}` // DAR entry n
const cl = (n) => `dc700000-0000-4000-8000-${pad(n)}` // clash of guard n (id pinned after recording)
const U1 = 'dc100000-0000-4000-8000-000000000001' // admin with Manhour edit
const U2 = 'dc100000-0000-4000-8000-000000000002' // supervisor of site B (the blocked one)
const A = 'dc400000-0000-4000-8000-000000000001' // DAR-owned site A
const B = 'dc400000-0000-4000-8000-000000000002' // DAR-owned site B
const PA1 = 'dc500000-0000-4000-8000-000000000001'
const PA2 = 'dc500000-0000-4000-8000-000000000002'
const PB1 = 'dc500000-0000-4000-8000-000000000003'
const PB2 = 'dc500000-0000-4000-8000-000000000004'

// md5(prosrc) of the dumped functions on the private stack (fixture faithfulness arm).
const LIVE_MD5 = {
  dar_apply_entry_to_dtr: 'c10063e56eacb128630718da19cf7165',
  dar_code_propagates_to_dtr: 'c92a0ad8c5a21b4c92d005d343731e80',
  dar_owns_hours: '96fc5306c2bc825377ae3273b6251850',
  dar_reconcile_orphan_dtr: '5c9f8428d7a1dcb985f4d725dd9e5c30',
  doc201_admin_can_view_section: '12ad3a51ee9c8766354198d8e2546ea8',
  dtr_entries_move_lock: '2b56c8bb974da84cbfb54edde7833e63',
  dtr_note_incoming_source: '8b28338de58ead8a98a741d4a9429d6c',
  dtr_record_source_conflict: '11c2eae7e83133dfd84dba32b449b65e',
  has_admin_tier_role: '4418ce6714c650da7edad5fd58894d7c',
  is_admin_tier: '1d27fd025828959431c71c12eff02d8b',
  recompute_dtr_flags: '983f5fb33b2a24442c9aad6ab57cb59a',
  rederive_dtr_cell: '550ef4b50daf06ddbba02e4229674bbb',
  resolve_dtr_conflict: '520ed3f738c0eb186bf746c9e917a8fc',
  soundoff_sessions_for: 'a7ed43e4fe179256da829d1b19c7c7ba',
  soundoff_work_date: 'efe2e25b2663ced782a707cdc6a3542e',
  trg_recompute_dtr_flags: 'c189200c9c2311487220f49d80ce1615',
  upsert_dtr_from_dar: '6a2b841a2fd59b2d39171e149933d884',
}

const fixture = `
SET check_function_bodies = off;
CREATE SCHEMA IF NOT EXISTS auth;
GRANT USAGE ON SCHEMA auth, public TO authenticated, anon, service_role;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT NULLIF(NULLIF(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub', '')::uuid $$;
GRANT EXECUTE ON FUNCTION auth.uid() TO authenticated, anon, service_role;
CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[] NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'active',
  admin_classifications text[] NOT NULL DEFAULT '{}', full_name text);
CREATE TABLE public.admin_section_restrictions (classification text NOT NULL, section_key text NOT NULL, restricted_action text NOT NULL);
CREATE TABLE public.employees (id uuid PRIMARY KEY, full_name text);
CREATE TABLE public.detachments (
  id uuid PRIMARY KEY, name text, batch_id uuid, is_dar_enabled boolean NOT NULL DEFAULT false, dar_owns_hours_from date);
CREATE TABLE public.detachment_dar_hours_history (detachment_id uuid NOT NULL, owned_from date NOT NULL, owned_until date NOT NULL);
CREATE TABLE public.detachment_posts (id uuid PRIMARY KEY, detachment_id uuid NOT NULL, post_code text, post_name text, display_order integer, is_active boolean NOT NULL DEFAULT true,
  days_active text[] NOT NULL DEFAULT ARRAY['monday','tuesday','wednesday','thursday','friday','saturday','sunday'], shift_filter text);
CREATE TABLE public.payroll_periods (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), batch_id uuid NOT NULL, start_date date NOT NULL, end_date date NOT NULL,
  status text NOT NULL DEFAULT 'open');
CREATE TABLE public.dar_status_codes (code text PRIMARY KEY, counts_as_present boolean NOT NULL,
  dtr_status text, propagates_to_dtr boolean NOT NULL);
INSERT INTO public.dar_status_codes VALUES
  ('present',true,'present',true),('AUGMENT',true,'present',true),('day_off',false,'day_off',true),
  ('VL',false,'leave',true),('AWOL',false,'absent',true),('BORROWED',false,NULL,false);
CREATE TABLE public.notifications (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), recipient_id uuid NOT NULL, kind text NOT NULL,
  payload jsonb, related_guard_id uuid, related_detachment_id uuid, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.notification_registry (source text NOT NULL, key text NOT NULL, label text, description text, topic text, severity text,
  action_required boolean, enabled boolean NOT NULL DEFAULT true, channels text[], mandatory boolean, audience jsonb, route_via_registry boolean,
  added_on date, PRIMARY KEY (source, key));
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
CREATE TABLE public.dtr_conflict_resolutions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), guard_id uuid NOT NULL, work_date date NOT NULL, detachment_id uuid, dar_entry_id uuid,
  choice text NOT NULL, note text, dar_snapshot jsonb NOT NULL, soundoff_snapshot jsonb NOT NULL, resolved_by uuid NOT NULL,
  resolved_at timestamptz NOT NULL DEFAULT now());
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
  updated_by_user_id uuid, time_from_schedule boolean NOT NULL DEFAULT false, is_late boolean NOT NULL DEFAULT false,
  UNIQUE (detachment_id, work_date, post_id, shift));
CREATE TABLE public.admin_notifications (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), type text NOT NULL, priority text NOT NULL, detachment_id uuid,
  resource_type text, resource_id uuid, title text NOT NULL, body text NOT NULL, status text NOT NULL DEFAULT 'unread', created_at timestamptz NOT NULL DEFAULT now(),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.detachments, public.dtr_entries, public.dar_entries, public.guard_soundoffs TO authenticated;
GRANT SELECT ON public.profiles, public.employees, public.dar_status_codes, public.dtr_source_conflicts TO authenticated;
-- Stubs for helpers the live bodies call but no race exercises (same as the 20261008 fixture).
CREATE FUNCTION public.prescribed_hours_for_shift(uuid, date, text) RETURNS numeric LANGUAGE sql STABLE AS $$ SELECT 12::numeric $$;
CREATE FUNCTION public.duty_end_for_shift(uuid, date, text) RETURNS timestamptz LANGUAGE sql STABLE AS $$ SELECT NULL::timestamptz $$;
CREATE FUNCTION public.dtr_is_extension(numeric, numeric, timestamptz, timestamptz, timestamptz) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$ SELECT false $$;
-- NULL = nothing authorised that day -> recompute_dtr_flags never flags duplicates but still runs its site-wide UPDATE (the lock graph is what the races need).
CREATE FUNCTION public.authorized_guards_on_date(uuid, date) RETURNS integer LANGUAGE sql STABLE AS $$ SELECT NULL::integer $$;
${liveDefs}
${saveRpc}
RESET check_function_bodies;
CREATE TRIGGER trg_dtr_recompute_flags AFTER INSERT OR UPDATE OF time_in, time_out, hours_worked, hours_rendered, status, is_extension, is_undertime, detachment_id
  ON public.dtr_entries FOR EACH ROW EXECUTE FUNCTION public.trg_recompute_dtr_flags();
CREATE TRIGGER dtr_entries_move_lock_trg BEFORE UPDATE OF work_date, detachment_id ON public.dtr_entries
  FOR EACH ROW WHEN (old.work_date IS DISTINCT FROM new.work_date OR old.detachment_id IS DISTINCT FROM new.detachment_id) EXECUTE FUNCTION public.dtr_entries_move_lock();
CREATE TRIGGER upsert_dtr_from_dar_trg AFTER INSERT OR DELETE OR UPDATE ON public.dar_entries FOR EACH ROW EXECUTE FUNCTION public.upsert_dtr_from_dar();
CREATE FUNCTION public.dar_entries_touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at := clock_timestamp(); RETURN NEW; END $$;
CREATE TRIGGER dar_entries_touch_updated_at_trg BEFORE UPDATE ON public.dar_entries FOR EACH ROW EXECUTE FUNCTION public.dar_entries_touch_updated_at();
-- the world: an admin with Manhour edit, B's supervisor, two DAR-owned sites with two posts each, 40 guards
INSERT INTO auth.users VALUES ('${U1}'),('${U2}');
INSERT INTO public.profiles (id, roles, status, admin_classifications) VALUES ('${U1}', ARRAY['admin'], 'active', ARRAY['manhour']), ('${U2}', ARRAY['supervisor'], 'active', '{}');
INSERT INTO public.detachments (id, name, is_dar_enabled, dar_owns_hours_from) VALUES ('${A}','Race Site A',true,DATE '2030-01-01'),('${B}','Race Site B',true,DATE '2030-01-01');
INSERT INTO public.detachment_posts (id, detachment_id, post_code, post_name, display_order) VALUES
  ('${PA1}','${A}','ZA1','A post 1',1),('${PA2}','${A}','ZA2','A post 2',2),('${PB1}','${B}','ZB1','B post 1',1),('${PB2}','${B}','ZB2','B post 2',2);
INSERT INTO public.employees SELECT ('dc200000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'Race Guard ' || n FROM generate_series(1, 40) n;
`

// NULL must fail: assert IS TRUE, never NOT (cond).
const expect = (cond, msg) =>
  `DO $e$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg.replace(/'/g, "''")}'; END IF; END $e$;`

// ---- SQL snippets ---------------------------------------------------------------------------------------------------------------------------
const insCols = '(id, detachment_id, post_id, work_date, shift, guard_id, time_in, time_out, status_code, draft_or_submitted)'
const row = (id, site, post, guard, status = 'present', state = 'submitted', day = D) =>
  `('${e(id)}','${site}','${post}','${day}','DS','${g(guard)}','${day} 08:00:00+08','${day} 20:00:00+08','${status}','${state}')`
const ins = (id, site, post, guard, status, state, day) => `INSERT INTO public.dar_entries ${insCols} VALUES ${row(id, site, post, guard, status, state, day)};`

/** Poll (up to `tenths` x 0.1 s) until a boolean SQL expression holds; RA001 when it never does (a race that did not happen must not pass). */
const waitFor = (cond, label, tenths = 150) =>
  `DO $w$ DECLARE i int := 0; BEGIN LOOP PERFORM pg_stat_clear_snapshot(); IF (${cond}) THEN RETURN; END IF; i := i + 1; IF i > ${tenths} THEN RAISE EXCEPTION 'wait never satisfied: ${label}' USING ERRCODE = 'RA001'; END IF; PERFORM pg_sleep(0.1); END LOOP; END $w$;`
const blockedOnMe = (app) =>
  `EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = '${app}' AND a.wait_event_type = 'Lock' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid)))`
const advisory = (app, granted) =>
  `EXISTS (SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE a.application_name = '${app}' AND l.locktype = 'advisory' AND l.granted = ${granted})`
// the waiter holds an UNGRANTED advisory lock AND is blocked by the polling session
const WAIT_ADV = (tenths) => waitFor(`${advisory('race_s2', false)} AND ${blockedOnMe('race_s2')}`, 'race_s2 never waited on an advisory lock held by the polling session', tenths)
const WAIT_BLOCKED = waitFor(blockedOnMe('race_s2'), 'race_s2 never blocked on the polling session')
// s2 starts only once s1's writes are DONE (s1 owns an xid and sits in its wait loop); the harness's 300 ms head start is not a guarantee.
const GATE_S1 = waitFor(
  `EXISTS (SELECT 1 FROM pg_stat_activity a JOIN pg_locks l ON l.pid = a.pid WHERE a.application_name = 'race_s1' AND a.wait_event = 'PgSleep' AND l.locktype = 'transactionid' AND l.granted)`,
  'race_s1 never finished its writes')
const session = (body) => `\\set VERBOSITY verbose\n${body}`
const AS_ADMIN = `SET LOCAL ROLE authenticated; SELECT set_config('request.jwt.claims', '{"role":"authenticated","sub":"${U1}"}', true);`
// `holder` = the DAR line the dialog showed (the live claim's entry); the resolver refuses a different live holder (EWT01)
const resolveDo = (n, want, holder) =>
  `DO $r$ DECLARE j jsonb; BEGIN j := public.dar_resolve_claim_clash('${cl(n)}', 'attempt', 1, '${e(holder)}', NULL);${want ? ` IF j ->> 'resolution' IS DISTINCT FROM '${want}' THEN RAISE EXCEPTION 'resolve returned %', j; END IF;` : ''} END $r$;`
const recordClash = (n) =>
  `SELECT clash_id FROM public.dar_record_claim_clash('${g(n)}', DATE '${D}', '${B}', '${PB1}', 'DS', 'present', '${D} 08:00+08', '${D} 20:00+08', '${U2}', 'submit');
   UPDATE public.dar_claim_clashes SET id = '${cl(n)}' WHERE guard_id = '${g(n)}' AND resolved_at IS NULL;`
const E_DUP = '23505: duplicate key value violates unique constraint "dar_payroll_claims_guard_day_key"'

const claimSite = (n) => `coalesce((SELECT string_agg(detachment_id::text, ',' ORDER BY detachment_id) FROM public.dar_payroll_claims WHERE guard_id = '${g(n)}' AND work_date = DATE '${D}'), 'none')`
const cellSite = (n) => `coalesce((SELECT string_agg(detachment_id::text, ',') FROM public.dtr_entries WHERE guard_id = '${g(n)}' AND work_date = DATE '${D}'), 'none')`
const linesFor = (n, site) => `(SELECT count(*) FROM public.dar_entries WHERE guard_id = '${g(n)}' AND detachment_id = '${site}')`
const hhmm = (id) => `(SELECT to_char(time_out AT TIME ZONE 'Asia/Manila', 'HH24:MI') FROM public.dar_entries WHERE id = '${e(id)}')`
const is = (expr, want, msg) => expect(`${expr} = '${want}'`, `${msg}: got a different value (expected ${want})`)
const isN = (expr, want, msg) => expect(`${expr} = ${want}`, `${msg}: expected ${want}`)
// claims and claiming lines agree, both ways, over the fixture sites
const PARITY = (msg) => expect(`NOT EXISTS (
    SELECT 1 FROM public.dar_entries x WHERE x.detachment_id IN ('${A}','${B}') AND public.dar_line_claims_payroll(x.guard_id, x.draft_or_submitted, x.status_code)
       AND NOT EXISTS (SELECT 1 FROM public.dar_payroll_claims c WHERE c.dar_entry_id = x.id AND c.guard_id = x.guard_id AND c.detachment_id = x.detachment_id AND c.post_id = x.post_id)
    UNION ALL
    SELECT 1 FROM public.dar_payroll_claims c WHERE c.detachment_id IN ('${A}','${B}')
       AND NOT EXISTS (SELECT 1 FROM public.dar_entries x WHERE x.id = c.dar_entry_id AND x.guard_id = c.guard_id AND public.dar_line_claims_payroll(x.guard_id, x.draft_or_submitted, x.status_code)))`,
  `${msg}: claims and claiming lines disagree`)

// ---- the lock-stripped controls (installed AFTER the migration, so its textual postconditions do not trip first) ------------------------------
const syncSrc = payload.slice(
  payload.indexOf('CREATE OR REPLACE FUNCTION public.dar_payroll_claims_sync()'),
  payload.indexOf('-- BEFORE DELETE: the FK'))
const predeleteSrc = payload.slice(
  payload.indexOf('CREATE OR REPLACE FUNCTION public.dar_payroll_claims_predelete()'),
  payload.indexOf("-- 'dar_payroll_claims_sync_trg' sorts before"))
const SYNC_NO_LOCK = syncSrc.replace(/PERFORM pg_catalog\.pg_advisory_xact_lock\([^;]*\);/g, 'NULL;')
const PREDELETE_NO_LOCK = predeleteSrc.replace('PERFORM public.dar_claim_lock(OLD.guard_id, OLD.work_date);', 'NULL;')
if (!syncSrc.startsWith('CREATE OR REPLACE FUNCTION') || SYNC_NO_LOCK === syncSrc || /advisory_xact_lock/.test(SYNC_NO_LOCK)
    || !predeleteSrc.startsWith('CREATE OR REPLACE FUNCTION') || PREDELETE_NO_LOCK === predeleteSrc) {
  throw new Error('lock-stripped controls: anchor drifted — update syncSrc / predeleteSrc / the lock needles')
}
// the DTR insert trigger is also a guard-day lock now (R7-B4): the stripped controls keep the hand-made-only version so they still isolate the sync / predelete locks
const HAND_ONLY_TRG = `DROP TRIGGER dtr_entries_hand_insert_lock_trg ON public.dtr_entries; CREATE TRIGGER dtr_entries_hand_insert_lock_trg BEFORE INSERT ON public.dtr_entries FOR EACH ROW WHEN (NEW.manually_edited_at IS NOT NULL) EXECUTE FUNCTION public.dar__hand_cell_lock();`
const LOCK_STRIPPED = `${SYNC_NO_LOCK}\n${PREDELETE_NO_LOCK}\n${HAND_ONLY_TRG}`
const UNIQUE_AND_LOCK_STRIPPED = `ALTER TABLE public.dar_payroll_claims DROP CONSTRAINT dar_payroll_claims_guard_day_key;\n${LOCK_STRIPPED}`

// ---- the races (numbering = plan Rev 4 F7) -------------------------------------------------------------------------------------------------------
const R = {
  // 1: A first. s2 (B, plus an unrelated clean line of another guard in the SAME statement) waits on the advisory lock, then loses.
  r1: (adv = WAIT_ADV()) => ({
    s1: session(`BEGIN; ${ins(11, A, PA1, 1)} ${adv} COMMIT;`),
    s2: session(`${GATE_S1} BEGIN; INSERT INTO public.dar_entries ${insCols} VALUES ${row(13, B, PB2, 2)}, ${row(12, B, PB1, 1)}; COMMIT;`),
  }),
  r1Check: `${is(claimSite(1), A, 'race 1: the claim')} ${is(cellSite(1), A, 'race 1: the dtr cell')}
    ${isN(linesFor(2, B), 0, "race 1: the unrelated line in the loser's statement was rolled back")} ${isN(linesFor(1, B), 0, "race 1: the loser's line")} ${PARITY('race 1')}`,
  // 7: a clean B save (auto-close at commit) vs the admin's resolve; the resolve queues on the advisory lock and finds the clash closed (P0001, never 40P01).
  r7: (adv = WAIT_ADV()) => ({
    s1: session(`BEGIN; ${ins(72, B, PB1, 11)} ${adv} COMMIT;`),
    s2: session(`${GATE_S1} BEGIN; ${AS_ADMIN} ${resolveDo(11, undefined, 71)} COMMIT;`),
  }),
  r7World: `${ins(71, A, PA1, 11)} ${recordClash(11)} UPDATE public.dar_entries SET draft_or_submitted = 'draft' WHERE id = '${e(71)}';`,
  // 9: an open B attempt vs the holder's G -> H move; the move waits on the guard-day lock, B loses (23505), the move commits, never 40P01.
  r9: (adv = WAIT_ADV()) => ({
    s1: session(`BEGIN; ${ins(92, B, PB1, 13)} ${adv} COMMIT;`),
    s2: session(`${GATE_S1} BEGIN; UPDATE public.dar_entries SET guard_id = '${g(14)}' WHERE id = '${e(91)}'; COMMIT;`),
  }),
  // 12: delete of the holder row vs an open B attempt; the BEFORE DELETE trigger takes the guard-day lock first.
  r12: (adv = WAIT_ADV()) => ({
    s1: session(`BEGIN; ${ins(122, B, PB1, 16)} ${adv} COMMIT;`),
    s2: session(`${GATE_S1} BEGIN; DELETE FROM public.dar_entries WHERE id = '${e(121)}'; COMMIT;`),
  }),
}
const BATCH = 'dc700000-0000-4000-8000-0000000000b1'
const LOCK_CONTROL_WAIT = WAIT_ADV(60) // a stripped lock must be caught in 6 s, not 15
// ---- the move (plan Rev 7.1 §D): Count at B is a recorded decision; B's filing moves the claim --------------------------------------------------
// A pending world for guard n: A holds the guard at PA1 (entry 100+n), B's refusal is recorded (clash cl(n)) and the office decided Count at B (clash version 2).
const decideDo = (n, holder) =>
  `${AS_ADMIN} DO $d$ DECLARE j jsonb; BEGIN j := public.dar_resolve_claim_clash('${cl(n)}', 'attempt', 1, '${e(holder)}', NULL); IF j ->> 'resolution' IS DISTINCT FROM 'count_at_attempt' THEN RAISE EXCEPTION 'decide returned %', j; END IF; END $d$;`
const pend = (n) => `${ins(100 + n, A, PA1, n)} ${recordClash(n)} BEGIN; ${decideDo(n, 100 + n)} COMMIT;`
const keepDo = (n, holder) =>
  `${AS_ADMIN} DO $k$ DECLARE j jsonb; BEGIN j := public.dar_resolve_claim_clash('${cl(n)}', 'holder', 2, '${e(holder)}', NULL); IF j ->> 'resolution' IS DISTINCT FROM 'count_at_holder' THEN RAISE EXCEPTION 'keep returned %', j; END IF; END $k$;`
const bfile = (id, n, post = PB1) => `INSERT INTO public.dar_entries ${insCols} VALUES ${row(id, B, post, n)};`
const aState = (id) => `(SELECT status_code || ':' || draft_or_submitted FROM public.dar_entries WHERE id = '${e(id)}')`
const clashAt = (n, col) => `(SELECT ${col} FROM public.dar_claim_clashes WHERE guard_id = '${g(n)}' ORDER BY first_attempt_at DESC, id DESC LIMIT 1)`
const cellHour = (n) => `(SELECT to_char(time_out AT TIME ZONE 'Asia/Manila', 'HH24:MI') FROM public.dtr_entries WHERE guard_id = '${g(n)}' AND work_date = DATE '${D}')`
const BELLS = `(SELECT count(*) FROM public.admin_notifications WHERE type = 'dar.claim_clash')`
const CELL = 'dc800000-0000-4000-8000-000000000001'
const CELL_PIN = (n) => `UPDATE public.dtr_entries SET id = '${CELL}' WHERE guard_id = '${g(n)}' AND work_date = DATE '${D}';`
const HAND = `time_out = '${D} 21:00:00+08', hours_worked = 13, manually_edited_at = now(), manually_edited_by = '${U1}', edit_reason_code = 'other'`
const WAIT_ROW = (tenths) => waitFor(`${blockedOnMe('race_s2')} AND NOT ${advisory('race_s2', false)}`, 'race_s2 never waited on a ROW lock held by the polling session', tenths)
const DAR_ON = `UPDATE public.detachments SET batch_id = '${BATCH}' WHERE id = '${A}';`
const PERIOD = (st, from = '2031-01-01', to = '2031-01-31') => `INSERT INTO public.payroll_periods (batch_id, start_date, end_date, status) VALUES ('${BATCH}', DATE '${from}', DATE '${to}', '${st}');`
const allowDo = (n, ver = 2) => `${AS_ADMIN} DO $a$ BEGIN PERFORM public.dar_resolve_claim_clash('${cl(n)}', 'allow_closed', ${ver}, NULL, ARRAY['${A}']::uuid[]); END $a$;`
const movedOk = (n, id) => `${is(claimSite(n), B, `move ${n}: the claim is at B`)} ${is(aState(100 + n), 'BORROWED:amended', `move ${n}: A's line is borrowed`)} ${isN(clashAt(n, 'count(*) FILTER (WHERE moved_at IS NOT NULL)').replace('LIMIT 1', 'LIMIT 1'), 1, `move ${n}: moved_at stamped`)}`
const TRIVIAL = session('SELECT 1;')

R.r6 = (wait = WAIT_ROW()) => ({
  s1: session(`BEGIN; UPDATE public.dar_entries SET guard_id = '${g(25)}' WHERE id = '${e(124)}'; ${wait} COMMIT;`),
  s2: session(`${GATE_S1} BEGIN; ${bfile(201, 24)} COMMIT;`),
})
R.r11a = (adv = WAIT_ADV()) => ({
  s1: session(`BEGIN; ${keepDo(26, 126)} RESET ROLE; ${adv} COMMIT;`),
  s2: session(`${GATE_S1} BEGIN; ${bfile(202, 26)} COMMIT;`),
})
R.r11b = (adv = WAIT_ADV()) => ({
  s1: session(`BEGIN; ${bfile(203, 27)} ${adv} COMMIT;`),
  s2: session(`${GATE_S1} BEGIN; ${keepDo(27, 127)} COMMIT;`),
})
const r13World = `${pend(28)} ${DAR_ON} ${PERIOD('open')}`
R.r13 = (adv = WAIT_ADV()) => ({
  s1: session(`BEGIN; UPDATE public.payroll_periods SET status = 'closed' WHERE batch_id = '${BATCH}'; ${adv} COMMIT;`),
  s2: session(`${GATE_S1} BEGIN; ${bfile(204, 28)} COMMIT;`),
})
const r13cWorld = `${pend(30)} ${DAR_ON}`
R.r13c = (adv = WAIT_ADV()) => ({
  s1: session(`BEGIN; ${PERIOD('closed')} ${adv} COMMIT;`),
  s2: session(`${GATE_S1} BEGIN; ${bfile(205, 30)} COMMIT;`),
})
R.r13d = (adv = WAIT_ADV()) => ({
  s1: session(`BEGIN; ${bfile(206, 31)} ${adv} COMMIT;`),
  s2: session(`${GATE_S1} BEGIN; ${PERIOD('closed')} COMMIT;`),
})
const r13eWorld = `${pend(32)} ${DAR_ON} ${PERIOD('closed', '2030-12-01', '2031-01-10')}`
const EXTEND = `UPDATE public.payroll_periods SET end_date = DATE '2031-01-31' WHERE batch_id = '${BATCH}';`
R.r13e = (adv = WAIT_ADV()) => ({
  s1: session(`BEGIN; ${EXTEND} ${adv} COMMIT;`),
  s2: session(`${GATE_S1} BEGIN; ${bfile(207, 32)} COMMIT;`),
})
R.r13f = (adv = WAIT_ADV()) => ({
  s1: session(`BEGIN; ${bfile(208, 33)} ${adv} COMMIT;`),
  s2: session(`${GATE_S1} BEGIN; ${EXTEND} COMMIT;`),
})
const r14World = `${ins(134, A, PA1, 34)} ${recordClash(34)}`
R.r14 = (adv = WAIT_ADV()) => ({
  s1: session(`BEGIN; ${decideDo(34, 134)} RESET ROLE; ${adv} COMMIT;`),
  s2: session(`${GATE_S1} BEGIN; ${bfile(209, 34)} COMMIT;`),
})
// 15: the reciprocal swap through the REAL card RPC (and, as a variant, the admin amend's UPDATE shape). G (guard 1) is held by A and decided to B; H (guard 2) is held by B and decided to A.
const r15World = `${ins(151, A, PA1, 1)} ${ins(152, B, PB1, 2)} ${recordClash(1)}
  SELECT clash_id FROM public.dar_record_claim_clash('${g(2)}', DATE '${D}', '${A}', '${PA1}', 'DS', 'present', '${D} 08:00+08', '${D} 20:00+08', '${U2}', 'submit');
  UPDATE public.dar_claim_clashes SET id = '${cl(2)}' WHERE guard_id = '${g(2)}' AND resolved_at IS NULL;
  BEGIN; ${decideDo(1, 151)} ${decideDo(2, 152)} COMMIT;
  CREATE TABLE public.race_ts AS SELECT (SELECT updated_at FROM public.dar_entries WHERE id = '${e(151)}') AS a, (SELECT updated_at FROM public.dar_entries WHERE id = '${e(152)}') AS b;`
const card = (site, post, guard, ts) => `SELECT * FROM public.dar_save_entry_locked('${site}', DATE '${D}', '${post}', 'DS', '${guard}', 'present', '${D} 08:00+08', '${D} 20:00+08', NULL, '{}', '${U1}', false, ${ts}, false);`
const amend = (id, guard, ts) => `UPDATE public.dar_entries SET guard_id = '${guard}', status_code = 'present', time_in = '${D} 08:00+08', time_out = '${D} 20:00+08', draft_or_submitted = 'amended' WHERE id = '${e(id)}' AND updated_at = ${ts};`
const S2_HAS_ROW = waitFor(advisory('race_s2', true), 'race_s2 never took its own row')
R.r15 = (shape) => ({
  s1: session(`SET deadlock_timeout = '1s'; BEGIN; SELECT pg_current_xact_id(); SELECT 1 FROM public.dar_entries WHERE id = '${e(151)}' FOR UPDATE; ${S2_HAS_ROW}
    ${shape === 'card' ? card(A, PA1, g(2), '(SELECT a FROM public.race_ts)') : amend(151, g(2), '(SELECT a FROM public.race_ts)')} COMMIT;`),
  s2: session(`SET deadlock_timeout = '10s'; ${GATE_S1} BEGIN; SELECT 1 FROM public.dar_entries WHERE id = '${e(152)}' FOR UPDATE; SELECT pg_advisory_xact_lock(777);
    ${waitFor(blockedOnMe('race_s1'), 'race_s1 never blocked on its peek of the other filer row')}
    ${card(B, PB1, g(1), '(SELECT b FROM public.race_ts)')} COMMIT;`),
})
const r15Check = (shape) => `
  ${shape === 'card'
    ? `DO $r$ DECLARE c boolean; BEGIN SELECT conflict INTO c FROM public.dar_save_entry_locked('${A}', DATE '${D}', '${PA1}', 'DS', '${g(2)}', 'present', '${D} 08:00+08', '${D} 20:00+08', NULL, '{}', '${U1}', false, (SELECT a FROM public.race_ts), false);
         IF c IS NOT TRUE THEN RAISE EXCEPTION 'the victim retry did not return the card conflict'; END IF; END $r$;`
    : `DO $r$ DECLARE n int; BEGIN ${amend(151, g(2), '(SELECT a FROM public.race_ts)')} GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'the victim amend matched % rows', n; END IF; END $r$;`}
  ${is(aState(151), 'BORROWED:amended', 'race 15: the survivor borrowed the victim\'s own line, nothing of the victim was written')}
  ${expect(`(SELECT moved_at IS NULL FROM public.dar_claim_clashes WHERE id = '${cl(2)}')`, 'race 15: the victim\'s decision is still pending')}
  ${shape === 'card'
    ? `DO $r$ DECLARE c boolean; BEGIN SELECT conflict INTO c FROM public.dar_save_entry_locked('${A}', DATE '${D}', '${PA1}', 'DS', '${g(2)}', 'present', '${D} 08:00+08', '${D} 20:00+08', NULL, '{}', '${U1}', false, (SELECT updated_at FROM public.dar_entries WHERE id = '${e(151)}'), false);
         IF c IS NOT FALSE THEN RAISE EXCEPTION 'the save after a reload conflicted'; END IF; END $r$;`
    : `DO $r$ DECLARE n int; BEGIN ${amend(151, g(2), `(SELECT updated_at FROM public.dar_entries WHERE id = '${e(151)}')`)} GET DIAGNOSTICS n = ROW_COUNT; IF n <> 1 THEN RAISE EXCEPTION 'the save after a reload matched % rows', n; END IF; END $r$;`}
  ${is(claimSite(1), B, 'race 15: G is claimed at B')} ${is(claimSite(2), A, 'race 15: H is claimed at A')}
  ${is(cellSite(1), B, 'race 15: G\'s cell is B\'s')} ${is(cellSite(2), A, 'race 15: H\'s cell is A\'s')}
  ${expect(`(SELECT count(*) FROM public.dar_claim_clashes WHERE id IN ('${cl(1)}','${cl(2)}') AND moved_at IS NOT NULL) = 2`, 'race 15: both decisions moved')} ${PARITY('race 15')}`
const r16World = `${pend(1)} ${ins(162, A, PA2, 2)}`
R.r16 = () => ({
  s1: session(`BEGIN; INSERT INTO public.dar_entries ${insCols} VALUES ${row(206, B, PB1, 1)}, ${row(207, B, PB2, 2)}; COMMIT;`),
  s2: TRIVIAL,
})
const r17World = pend(1)
R.r17 = (wait = WAIT_BLOCKED) => ({
  s1: session(`BEGIN; ${bfile(201, 1)} ${wait} COMMIT;`),
  s2: session(`${GATE_S1} UPDATE public.detachments SET batch_id = '${BATCH}' WHERE id = '${A}';`),
})
const r18World = `${pend(1)} ${CELL_PIN(1)}`
const CORRECT = `UPDATE public.dtr_entries SET ${HAND} WHERE id = '${CELL}' AND detachment_id = '${A}';`
R.r18a = (wait = WAIT_BLOCKED) => ({
  s1: session(`BEGIN; ${CORRECT} ${wait} COMMIT;`),
  s2: session(`${GATE_S1} BEGIN; ${bfile(201, 1)} COMMIT;`),
})
R.r18b = (wait = WAIT_BLOCKED) => ({
  s1: session(`BEGIN; ${bfile(201, 1)} ${wait} COMMIT;`),
  s2: session(`${GATE_S1} BEGIN; DO $c$ DECLARE n int; BEGIN ${CORRECT} GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'the correction matched % rows after the move', n; END IF; END $c$; COMMIT;`),
})
const r18cWorld = `${pend(1)} UPDATE public.dar_entries SET draft_or_submitted = 'draft' WHERE id = '${e(101)}';`
const HAND_INSERT = `INSERT INTO public.dtr_entries (guard_id, work_date, detachment_id, time_in, time_out, hours_worked, status, shift, source, manually_edited_at, manually_edited_by, edit_reason_code)
  VALUES ('${g(1)}', DATE '${D}', '${A}', '${D} 09:00:00+08', '${D} 21:00:00+08', 12, 'present', 'DS', 'soundoff', now(), '${U1}', 'other');`
R.r18c = (adv = WAIT_ADV()) => ({
  s1: session(`BEGIN; ${HAND_INSERT} ${adv} COMMIT;`),
  s2: session(`${GATE_S1} BEGIN; ${bfile(201, 1)} COMMIT;`),
})
R.r18d = (adv = WAIT_ADV()) => ({
  s1: session(`BEGIN; ${bfile(201, 1)} ${adv} COMMIT;`),
  s2: session(`${GATE_S1} BEGIN; ${HAND_INSERT} COMMIT;`),
})
// R7-B4: no DTR cell yet, a third site C (not DAR-owned) whose payroll period over the date is CLOSED, and an AUTOMATIC (sound-off, not hand-made) cell insert at C.
const SITE_C = 'dc400000-0000-4000-8000-000000000003'
const r18eWorld = `${r18cWorld} INSERT INTO public.detachments (id, name, batch_id) VALUES ('${SITE_C}', 'Race Site C', '${BATCH}'); ${PERIOD('closed')}`
const AUTO_INSERT = `INSERT INTO public.dtr_entries (guard_id, work_date, detachment_id, time_in, time_out, hours_worked, status, shift, source)
  VALUES ('${g(1)}', DATE '${D}', '${SITE_C}', '${D} 09:00:00+08', '${D} 21:00:00+08', 12, 'present', 'DS', 'soundoff');`
R.r18e = (adv = WAIT_ADV()) => ({
  s1: session(`BEGIN; ${AUTO_INSERT} ${adv} COMMIT;`),
  s2: session(`${GATE_S1} BEGIN; ${bfile(201, 1)} COMMIT;`),
})
R.r18f = (adv = WAIT_ADV()) => ({
  s1: session(`BEGIN; ${bfile(201, 1)} ${adv} COMMIT;`),
  s2: session(`${GATE_S1} BEGIN; ${AUTO_INSERT} COMMIT;`),
})
const LISTCOUNT = (n, kind) => `(SELECT count(*) FROM public.dar_open_claim_clashes() WHERE guard_id = '${g(n)}'${kind ? ` AND row_kind = '${kind}'` : ''})`
const AS_ADMIN_Q = (sql) => `BEGIN; ${AS_ADMIN} ${sql} COMMIT;`
const SEEN = (n) => `DO $s$ DECLARE v int; j jsonb; BEGIN SELECT l.version INTO v FROM public.dar_open_claim_clashes() l WHERE l.guard_id = '${g(n)}' AND l.row_kind IN ('moved_cell_kept', 'moved_unclaimed');
  j := public.dar_resolve_claim_clash('${cl(n)}', 'seen', v, NULL, NULL); IF j ->> 'resolution' IS DISTINCT FROM 'seen' THEN RAISE EXCEPTION 'seen returned %', j; END IF; END $s$;`
const REFUSED = (sqlstate, stmt, why) => `DO $x$ BEGIN BEGIN ${stmt} RAISE EXCEPTION '${why}' USING ERRCODE = 'RA002'; EXCEPTION WHEN SQLSTATE '${sqlstate}' THEN NULL; END; END $x$;`
const OLD_A_RESUBMIT = (n) => `UPDATE public.dar_entries SET status_code = 'present', draft_or_submitted = 'submitted' WHERE id = '${e(100 + n)}';`

// controls: functions re-installed without one lock (installed AFTER the migration)
const peekAnchor = 'PERFORM 1 FROM public.dar_entries a WHERE a.id = p.dar_entry_id FOR UPDATE;'
const SYNC_NO_PEEK = syncSrc.replace(peekAnchor, 'PERFORM 1 FROM public.dar_entries a WHERE a.id = p.dar_entry_id;')
const cellAnchor = 'WHERE t.guard_id = NEW.guard_id AND t.work_date = NEW.work_date FOR UPDATE;'
const SYNC_NO_CELL_LOCK = syncSrc.replace(cellAnchor, 'WHERE t.guard_id = NEW.guard_id AND t.work_date = NEW.work_date;')
const closedSrc = payload.slice(payload.indexOf('CREATE OR REPLACE FUNCTION public.dar__closed_sites('), payload.indexOf('-- What a line that takes the claim in a move still has to enter'))
const CLOSED_NO_SHARE = closedSrc.replace('ORDER BY d.id FOR SHARE;', 'ORDER BY d.id;')
if (SYNC_NO_PEEK === syncSrc || SYNC_NO_CELL_LOCK === syncSrc || !closedSrc.startsWith('CREATE OR REPLACE FUNCTION') || CLOSED_NO_SHARE === closedSrc) {
  throw new Error('move controls: anchor drifted — update the peek / cell / FOR SHARE needles')
}
const NO_PERIOD_TRG = `DROP TRIGGER payroll_periods_pay_membership_trg ON public.payroll_periods;`
const NO_HAND_TRG = `DROP TRIGGER dtr_entries_hand_insert_lock_trg ON public.dtr_entries;`

// ---- migration-level arms --------------------------------------------------------------------------------------------------------------------
// The documented rollback, taken from the migration's own header so the text that ships is the text that is tested.
const hdr = migration.slice(migration.indexOf('-- ROLLBACK ('), migration.indexOf('-- replay-ok:'))
const sqlLines = (txt) => txt.split('\n').filter((l) => /^--\s{3,}\S/.test(l) && !/:\s*$/.test(l)).map((l) => l.replace(/^--\s+/, ''))
const ROLLBACK_V1 = sqlLines(hdr.slice(hdr.indexOf('Before any clash has been resolved:'), hdr.indexOf('After a clash was resolved:'))).join('\n')
const ROLLBACK_V2 = ROLLBACK_V1.split('\n').filter((l) => !l.startsWith('DROP TABLE public.dar_claim_clashes;')).join('\n')
if (!ROLLBACK_V1.includes('DROP TABLE public.dar_claim_clashes;') || ROLLBACK_V2 === ROLLBACK_V1 || !/DROP TABLE public\.dar_payroll_claims;/.test(ROLLBACK_V2)) {
  throw new Error('rollback arms: anchor drifted — update the ROLLBACK header parsing')
}
const MIGRATION_OBJECTS = `(SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN (
    'dar_line_claims_payroll','dar_claim_lock_key','dar_claim_lock','dar_payroll_claims_sync','dar_payroll_claims_predelete','dar_status_codes_flag_frozen',
    'dar__can_edit_manhour','dar__claim_decision','dar__move_sites','dar__closed_sites','dar__line_needs','dar__send_decided_notice','dar_pending_claim_moves','dar_claim_move_final',
    'dar__pay_membership_lock','dar__hand_cell_lock','dar_record_claim_clash','dar_open_claim_clashes','dar_resolve_claim_clash','dar_claim_clash_autoclose'))`
const THREE_LINES = `${ins(1, A, PA1, 1)} ${ins(2, A, PA2, 2)} ${ins(3, B, PB1, 3)}`

export default {
  fixture,
  payload,
  arms: [
    { name: 'fixture is the dumped live bodies (md5, all 17 functions)', payload: '', check: `
      ${Object.entries(LIVE_MD5).map(([fn, h]) => expect(`(SELECT count(*) FROM pg_proc WHERE proname='${fn}') = 1 AND (SELECT md5(prosrc) FROM pg_proc WHERE proname='${fn}') = '${h}'`, `${fn} fixture is not the dumped body`)).join('\n      ')}`,
      expect: 'pass' },

    // ---- the migration itself ----
    { name: 'populated apply: backfill claims exactly the claiming lines (draft, BORROWED, unmanned and amended cases), parity both ways',
      // one line per day (two posts per site only), so every guard-day is its own
      setup: `${ins(1, A, PA1, 1, 'present', 'submitted', '2031-01-16')} ${ins(2, A, PA2, 2, 'present', 'submitted', '2031-01-17')} ${ins(3, B, PB1, 3, 'present', 'submitted', '2031-01-18')}
        ${ins(4, A, PA1, 4, 'present', 'draft', '2031-01-19')} ${ins(5, B, PB2, 5, 'BORROWED', 'amended', '2031-01-20')}
        ${ins(6, B, PB1, 6, 'AWOL', 'amended', '2031-01-21')} ${ins(7, A, PA2, 7, 'present', 'amended', '2031-01-22')}
        INSERT INTO public.dar_entries ${insCols} VALUES ('${e(8)}','${B}','${PB2}','2031-01-23','DS',NULL,NULL,NULL,'present','submitted');`,
      check: `
      ${isN('(SELECT count(*) FROM public.dar_payroll_claims)', 5, 'backfill: claims = 1,2,3 (present) + 6 (AWOL propagates) + 7 (amended)')}
      ${PARITY('backfill')}
      ${expect(`NOT EXISTS (SELECT 1 FROM public.dar_payroll_claims WHERE dar_entry_id IN ('${e(4)}','${e(5)}','${e(8)}'))`, 'backfill: a draft, a BORROWED or an unmanned line was claimed')}`,
      expect: 'pass' },
    { name: 'apply REFUSES when a guard-day is already claimed twice (never picks a winner)',
      setup: `${ins(1, A, PA1, 1)} ${ins(2, B, PB1, 1)}`,
      expectError: 'already claimed twice' },
    { name: 'cascade: deleting a claiming line removes its claim', check: `
      ${ins(1, A, PA1, 1)}
      ${isN('(SELECT count(*) FROM public.dar_payroll_claims)', 1, 'cascade precondition')}
      DELETE FROM public.dar_entries WHERE id = '${e(1)}';
      ${isN('(SELECT count(*) FROM public.dar_payroll_claims)', 0, 'cascade: the claim outlived its line')} ${PARITY('cascade')}`,
      expect: 'pass' },
    { name: 'TRUNCATE dar_entries CASCADE empties the claims; a plain TRUNCATE is refused', check: `
      ${THREE_LINES}
      DO $t$ BEGIN
        BEGIN TRUNCATE public.dar_entries; RAISE EXCEPTION 'plain TRUNCATE was allowed';
        EXCEPTION WHEN feature_not_supported THEN NULL; END;
      END $t$;
      ${isN('(SELECT count(*) FROM public.dar_payroll_claims)', 3, 'refused TRUNCATE changed the claims')}
      TRUNCATE public.dar_entries CASCADE;
      ${isN('(SELECT count(*) FROM public.dar_payroll_claims)', 0, 'TRUNCATE CASCADE left claims')} ${isN('(SELECT count(*) FROM public.dar_entries)', 0, 'TRUNCATE CASCADE left lines')}`,
      expect: 'pass' },
    { name: 'rollback (before any clash is resolved): every object is gone, dar_entries and the DTR cells are untouched', setup: THREE_LINES, inject: `
      ${expect(`${MIGRATION_OBJECTS} = 20`, 'rollback precondition: the 20 functions exist')}`, check: `
      ${ROLLBACK_V1}
      ${isN(MIGRATION_OBJECTS, 0, 'rollback v1: a migration function survived')}
      ${expect(`to_regclass('public.dar_payroll_claims') IS NULL AND to_regclass('public.dar_claim_clashes') IS NULL`, 'rollback v1: a table survived')}
      ${expect(`NOT EXISTS (SELECT 1 FROM pg_trigger WHERE NOT tgisinternal AND tgname IN ('dar_payroll_claims_sync_trg','dar_payroll_claims_predelete_trg','dar_status_codes_flag_frozen_trg','dar_claim_clash_autoclose_trg','zz_dar_claim_move_final_trg','payroll_periods_pay_membership_trg','dtr_entries_hand_insert_lock_trg'))`, 'rollback v1: a trigger survived')}
      ${expect(`NOT EXISTS (SELECT 1 FROM public.notification_registry WHERE key IN ('dar.claim_clash','dar.claim_clash_decided'))`, 'rollback v1: a registry row survived')}
      ${isN('(SELECT count(*) FROM public.dar_entries)', 3, 'rollback v1: dar_entries lost rows')} ${isN('(SELECT count(*) FROM public.dtr_entries)', 3, 'rollback v1: the DTR cells changed')}`,
      expect: 'pass' },
    { name: 'rollback (after a clash was resolved): everything goes except dar_claim_clashes, whose audit rows stay', setup: THREE_LINES, inject: `
      ${recordClash(1)}
      UPDATE public.dar_claim_clashes SET resolved_at = now(), resolution = 'count_at_holder' WHERE id = '${cl(1)}';`, check: `
      ${ROLLBACK_V2}
      ${isN(MIGRATION_OBJECTS, 0, 'rollback v2: a migration function survived')}
      ${expect(`to_regclass('public.dar_payroll_claims') IS NULL AND to_regclass('public.dar_claim_clashes') IS NOT NULL`, 'rollback v2: the wrong tables survived')}
      ${expect(`NOT EXISTS (SELECT 1 FROM pg_trigger WHERE NOT tgisinternal AND tgname IN ('dar_payroll_claims_sync_trg','dar_payroll_claims_predelete_trg','dar_status_codes_flag_frozen_trg','dar_claim_clash_autoclose_trg','zz_dar_claim_move_final_trg','payroll_periods_pay_membership_trg','dtr_entries_hand_insert_lock_trg'))`, 'rollback v2: a trigger survived')}
      ${expect(`(SELECT resolution FROM public.dar_claim_clashes WHERE id = '${cl(1)}') = 'count_at_holder'`, 'rollback v2: the resolved clash history was lost')}
      ${isN('(SELECT count(*) FROM public.dar_entries)', 3, 'rollback v2: dar_entries lost rows')}`,
      expect: 'pass' },

    // ---- the races ----
    { name: 'race 1: A first; B proven waiting on an UNGRANTED advisory lock, then 23505 and the whole statement rolls back',
      inject: '', race: R.r1(), check: R.r1Check, expectError: E_DUP },
    { name: 'race 2: B first; A\'s write waits, then 23505 (the unrelated line in its statement rolls back)',
      inject: '', race: {
        s1: session(`BEGIN; ${ins(21, B, PB1, 3)} ${WAIT_ADV()} COMMIT;`),
        s2: session(`${GATE_S1} BEGIN; INSERT INTO public.dar_entries ${insCols} VALUES ${row(23, A, PA2, 4)}, ${row(22, A, PA1, 3)}; COMMIT;`),
      }, check: `${is(claimSite(3), B, 'race 2: the claim')} ${is(cellSite(3), B, 'race 2: the dtr cell')}
        ${isN(linesFor(4, A), 0, "race 2: the unrelated line in the loser's statement was rolled back")} ${PARITY('race 2')}`,
      expectError: E_DUP },
    { name: 'race 3: the holder rolls back while the waiter is proven waiting; the waiter then commits (one claim, at B)',
      inject: '', race: {
        s1: session(`BEGIN; ${ins(31, A, PA1, 5)} ${WAIT_ADV()} ROLLBACK;`),
        s2: session(`${GATE_S1} BEGIN; ${ins(32, B, PB1, 5)} COMMIT;`),
      }, check: `${is(claimSite(5), B, 'race 3: the claim')} ${is(cellSite(5), B, 'race 3: the dtr cell')} ${PARITY('race 3')}`,
      expect: 'pass' },
    { name: 'race 4: an in-report swap (two guards trade posts) in ONE upsert saves',
      inject: `${ins(41, A, PA1, 6)} ${ins(42, A, PA2, 7)}`, check: `
      BEGIN;
      INSERT INTO public.dar_entries ${insCols} VALUES ${row(41, A, PA1, 7)}, ${row(42, A, PA2, 6)}
        ON CONFLICT (detachment_id, work_date, post_id, shift) DO UPDATE SET guard_id = excluded.guard_id;
      COMMIT;
      ${expect(`(SELECT string_agg(guard_id::text || '@' || dar_entry_id::text, ',' ORDER BY guard_id) FROM public.dar_payroll_claims WHERE guard_id IN ('${g(6)}','${g(7)}')) = '${g(6)}@${e(42)},${g(7)}@${e(41)}'`, 'race 4: the swapped claims')}
      ${PARITY('race 4')}`,
      expect: 'pass' },
    // 5: opposite-order SQL writers (G8 then G9 at A; G9 then G8 at B) -> a real deadlock. s1 detects it first on purpose (deadlock_timeout 1 s vs 10 s), so s1 is
    // the one victim (40P01) and s2 commits; whichever way it fell, the claims must be one per guard-day, all at the winning report.
    { name: 'race 5: opposite-order SQL writers deadlock; exactly one commits, the other is the 40P01 loser, data correct',
      inject: '', race: {
        s1: session(`SET deadlock_timeout = '1s'; BEGIN; ${ins(51, A, PA1, 8)}
          ${waitFor(advisory('race_s2', true), 'race_s2 never took its first guard-day lock')} ${ins(52, A, PA2, 9)} COMMIT;`),
        s2: session(`SET deadlock_timeout = '10s'; ${GATE_S1} BEGIN; ${ins(54, B, PB1, 9)}
          ${waitFor(`${advisory('race_s1', false)} AND ${blockedOnMe('race_s1')}`, 'race_s1 never waited on the advisory lock held by race_s2')} ${ins(53, B, PB2, 8)} COMMIT;`),
      }, check: `${isN(`(SELECT count(*) FROM public.dar_payroll_claims WHERE guard_id IN ('${g(8)}','${g(9)}'))`, 2, 'race 5: one claim per guard-day')}
        ${is(`(SELECT string_agg(DISTINCT detachment_id::text, ',') FROM public.dar_payroll_claims WHERE guard_id IN ('${g(8)}','${g(9)}'))`, B, 'race 5: both guards claimed by the ONE winning report (B)')}
        ${isN(`(SELECT count(*) FROM public.dar_entries WHERE guard_id IN ('${g(8)}','${g(9)}'))`, 2, 'race 5: only the winning report\'s two lines remain')} ${PARITY('race 5')}`,
      expectError: '40P01: deadlock detected' },
    { name: 'race 7: B\'s clean save auto-closes the clash at commit while the resolve waits on the advisory lock; the resolve then gets P0001 (never 40P01)',
      inject: R.r7World, race: R.r7(), check: `${is(`(SELECT resolution FROM public.dar_claim_clashes WHERE guard_id = '${g(11)}')`, 'closed_stale', 'race 7: auto-closed at B\'s commit')}
        ${is(claimSite(11), B, 'race 7: the claim')} ${is(`(SELECT status_code FROM public.dar_entries WHERE id = '${e(71)}')`, 'present', 'race 7: the released A line was not touched')} ${PARITY('race 7')}`,
      expectError: 'P0001: clash already resolved' },
    { name: 'race 8: an open B attempt vs a holder time edit; the edit is proven blocked behind it, B gets 23505, the edit commits',
      inject: ins(81, A, PA1, 12), race: {
        s1: session(`BEGIN; ${ins(82, B, PB1, 12)} ${WAIT_BLOCKED} COMMIT;`),
        s2: session(`${GATE_S1} BEGIN; UPDATE public.dar_entries SET time_out = '${D} 21:00:00+08' WHERE id = '${e(81)}'; COMMIT;`),
      }, check: `${is(claimSite(12), A, 'race 8: the claim stays at A')} ${isN(linesFor(12, B), 0, "race 8: B's line is not saved")} ${is(hhmm(81), '21:00', 'race 8: the edit')} ${PARITY('race 8')}`,
      expectError: E_DUP },
    { name: 'race 9: an open B attempt vs the holder G -> H; the move waits on the guard-day lock, B gets 23505, the move commits (never 40P01)',
      inject: ins(91, A, PA1, 13), race: R.r9(), check: `${is(claimSite(13), 'none', 'race 9: G no longer claimed')} ${is(claimSite(14), A, 'race 9: H claimed at A')} ${PARITY('race 9')}`,
      expectError: E_DUP },
    { name: 'race 10: DMC use_soundoff holds the cell; B\'s submit is proven blocked behind it, B gets 23505, the resolve commits',
      inject: `${ins(101, A, PA1, 15)}
        INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${g(15)}','${A}','DS','start','${D} 08:00:00+08');
        INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at, hours_rendered) VALUES ('${g(15)}','${A}','DS','end','${D} 22:00:00+08', 14);`, race: {
        s1: session(`BEGIN; SELECT public.resolve_dtr_conflict('${g(15)}', DATE '${D}', '${A}', '${e(101)}'::uuid, 'use_soundoff', '${U1}',
            jsonb_build_object('cell_updated_at', (SELECT updated_at FROM public.dtr_entries WHERE guard_id = '${g(15)}' AND work_date = DATE '${D}'),
              'start_at', '${D} 08:00+08', 'end_at', '${D} 22:00+08', 'is_day_off', false, 'hours', 14), NULL);
          ${WAIT_BLOCKED} COMMIT;`),
        s2: session(`${GATE_S1} BEGIN; ${ins(102, B, PB1, 15)} COMMIT;`),
      }, check: `${is(claimSite(15), A, 'race 10: the claim stays at A')} ${is(hhmm(101), '22:00', 'race 10: use_soundoff took effect')}
        ${isN(linesFor(15, B), 0, "race 10: B's line is not saved")} ${PARITY('race 10')}`,
      expectError: E_DUP },
    { name: 'race 12: delete of the holder row vs an open B attempt; the BEFORE DELETE trigger waits on the guard-day lock, B gets 23505, the delete commits',
      inject: ins(121, A, PA1, 16), race: R.r12(), check: `${is(claimSite(16), 'none', 'race 12: no claim left')} ${isN(linesFor(16, A), 0, 'race 12: the holder row is gone')}
        ${isN(linesFor(16, B), 0, "race 12: B's line is not saved")} ${PARITY('race 12')}`,
      expectError: E_DUP },

    // ---- the move (plan Rev 7.1): B's filing moves the claim; every wait is proven ----
    { name: 'race 6: B files while A moves G -> H in flight; B is proven waiting on A\'s ROW (not an advisory lock), then no borrow, B claims, no 40P01',
      inject: pend(24), race: R.r6(), check: `${is(claimSite(24), B, 'race 6: G is claimed at B')} ${is(claimSite(25), A, 'race 6: H stays claimed at A')}
        ${is(aState(124), 'present:submitted', 'race 6: A\'s line was NOT borrowed (it is H\'s now)')} ${is(cellSite(24), B, 'race 6: G\'s cell is B\'s')} ${is(cellSite(25), A, 'race 6: H\'s cell is A\'s')}
        ${expect(`(SELECT moved_at IS NOT NULL FROM public.dar_claim_clashes WHERE id = '${cl(24)}')`, 'race 6: the decision is moved')} ${PARITY('race 6')}`,
      expect: 'pass' },
    { name: 'race 11a: Keep at A first (in flight): B proven waiting on the guard-day lock, then EWT03; A untouched',
      inject: pend(26), race: R.r11a(), check: `${is(aState(126), 'present:submitted', 'race 11a: A untouched')} ${is(claimSite(26), A, 'race 11a: the claim stays at A')}
        ${is(clashAt(26, 'resolution'), 'count_at_holder', 'race 11a: the decision is Keep at A')} ${isN(linesFor(26, B), 0, 'race 11a: B saved nothing')} ${PARITY('race 11a')}`,
      expectError: 'EWT03: dar_claim_decided' },
    { name: 'race 11b: B\'s move first (in flight): Keep at A proven waiting on the guard-day lock, then P0001; the move stands',
      inject: pend(27), race: R.r11b(), check: `${is(claimSite(27), B, 'race 11b: the claim moved to B')} ${is(aState(127), 'BORROWED:amended', 'race 11b: A borrowed')} ${PARITY('race 11b')}`,
      expectError: 'P0001: clash already resolved' },
    { name: 'race 13: A\'s covering period closes in flight (holds the pay-membership lock): B proven waiting on the advisory lock, then EWT04; A untouched',
      inject: r13World, race: R.r13(), check: `${is(aState(128), 'present:submitted', 'race 13: A untouched')} ${is(claimSite(28), A, 'race 13: the claim stays at A')}
        ${is(`(SELECT status FROM public.payroll_periods WHERE batch_id = '${BATCH}')`, 'closed', 'race 13: the close committed')} ${PARITY('race 13')}`,
      expectError: 'EWT04: dar_claim_move' },
    { name: 'race 13b: the closed period was allowed first: B\'s save moves the guard',
      inject: `${pend(29)} ${DAR_ON} ${PERIOD('closed')} BEGIN; ${allowDo(29)} COMMIT;`, check: `
        ${bfile(210, 29)}
        ${is(claimSite(29), B, 'race 13b: the move went through after the Allow')} ${is(aState(129), 'BORROWED:amended', 'race 13b: A borrowed')} ${PARITY('race 13b')}`,
      expect: 'pass' },
    { name: 'race 13c: a period INSERTED already closed over the date is in flight: B proven waiting on the advisory lock, then EWT04',
      inject: r13cWorld, race: R.r13c(), check: `${is(aState(130), 'present:submitted', 'race 13c: A untouched')} ${is(claimSite(30), A, 'race 13c: the claim stays at A')} ${PARITY('race 13c')}`,
      expectError: 'EWT04: dar_claim_move' },
    { name: 'race 13d: the move is in flight: the period INSERT is proven waiting until the move commits',
      inject: `${pend(31)} ${DAR_ON}`, race: R.r13d(), check: `${is(claimSite(31), B, 'race 13d: the move committed')} ${is(aState(131), 'BORROWED:amended', 'race 13d: A borrowed')}
        ${isN(`(SELECT count(*) FROM public.payroll_periods WHERE status = 'closed')`, 1, 'race 13d: the period was inserted after the move')} ${PARITY('race 13d')}`,
      expect: 'pass' },
    { name: 'race 13e: another closed period\'s range is EXTENDED over the date in flight: B proven waiting on the advisory lock, then EWT04',
      inject: r13eWorld, race: R.r13e(), check: `${is(aState(132), 'present:submitted', 'race 13e: A untouched')} ${is(claimSite(32), A, 'race 13e: the claim stays at A')} ${PARITY('race 13e')}`,
      expectError: 'EWT04: dar_claim_move' },
    { name: 'race 13f: the move is in flight: the range extension is proven waiting until the move commits',
      inject: `${pend(33)} ${DAR_ON} ${PERIOD('closed', '2030-12-01', '2031-01-10')}`, race: R.r13f(), check: `${is(claimSite(33), B, 'race 13f: the move committed')} ${is(aState(133), 'BORROWED:amended', 'race 13f: A borrowed')}
        ${isN(`(SELECT count(*) FROM public.payroll_periods WHERE end_date = DATE '2031-01-31')`, 1, 'race 13f: the extension landed after the move')} ${PARITY('race 13f')}`,
      expect: 'pass' },
    { name: 'race 14: Count at B is in flight when B saves (the peek misses): B proven waiting on the guard-day lock, then moves through the NOWAIT path',
      inject: r14World, race: R.r14(), check: `${is(claimSite(34), B, 'race 14: the claim moved to B')} ${is(aState(134), 'BORROWED:amended', 'race 14: A borrowed')} ${PARITY('race 14')}`,
      expect: 'pass' },
    { name: 'race 15 (card RPC): reciprocal swap on both sides: exactly one 40P01; the victim\'s retry with its original optimistic lock gets the card conflict; a reload completes it',
      inject: r15World, race: R.r15('card'), check: r15Check('card'), expectError: '40P01: deadlock detected' },
    { name: 'race 15 (admin amend shape): the victim\'s UPDATE ... WHERE updated_at = $expected matches 0 rows; a reload completes it',
      inject: r15World, race: R.r15('amend'), check: r15Check('amend'), expectError: '40P01: deadlock detected' },
    { name: 'race 16: late failure: B\'s report moves G, another line collides at commit (23505): A\'s line, claim, DTR cell and the pending decision are all restored',
      inject: r16World, race: R.r16(), check: `${is(aState(101), 'present:submitted', 'race 16: A\'s line restored')} ${is(claimSite(1), A, 'race 16: A\'s claim restored')} ${is(cellSite(1), A, 'race 16: A\'s cell restored')}
        ${expect(`(SELECT moved_at IS NULL FROM public.dar_claim_clashes WHERE id = '${cl(1)}')`, 'race 16: the decision is still pending')} ${isN(linesFor(1, B) + ' + ' + linesFor(2, B), 0, 'race 16: none of B\'s lines saved')} ${PARITY('race 16')}`,
      expectError: E_DUP },
    { name: 'race 17: the move holds A\'s detachments row FOR SHARE: a concurrent batch change is proven waiting until the move commits',
      inject: r17World, race: R.r17(), check: `${is(claimSite(1), B, 'race 17: the move committed')} ${is(`(SELECT batch_id::text FROM public.detachments WHERE id = '${A}')`, BATCH, 'race 17: the batch change landed after it')} ${PARITY('race 17')}`,
      expect: 'pass' },
    { name: 'race 18a: a hand correction (UPDATE) holds the cell: the move is proven waiting, then keeps the human values: cell_kept, ONE list row, ONE bell',
      inject: r18World, race: R.r18a(), check: `${is(cellSite(1), A, 'race 18a: the cell stays A\'s')} ${is(cellHour(1), '21:00', 'race 18a: the hand correction is kept')} ${is(claimSite(1), B, 'race 18a: the claim moved to B')}
        ${expect(`(SELECT cell_kept FROM public.dar_claim_clashes WHERE id = '${cl(1)}')`, 'race 18a: cell_kept')} ${isN(BELLS, 1, 'race 18a: ONE bell')}
        ${AS_ADMIN_Q(expect(`${LISTCOUNT(1, 'moved_cell_kept')} = 1`, 'race 18a: ONE moved_cell_kept row'))} ${PARITY('race 18a')}`,
      expect: 'pass' },
    { name: 'race 18b: the move holds the cell: the correction (UPDATE ... WHERE id AND detachment_id = A) is proven waiting, then matches 0 rows; the moved cell is intact',
      inject: r18World, race: R.r18b(), check: `${is(cellSite(1), B, 'race 18b: the cell is B\'s')} ${is(cellHour(1), '20:00', 'race 18b: nothing of the correction was written')}
        ${expect(`NOT (SELECT cell_kept FROM public.dar_claim_clashes WHERE id = '${cl(1)}')`, 'race 18b: cell_kept false')} ${isN(BELLS, 0, 'race 18b: no bell')} ${AS_ADMIN_Q(expect(`${LISTCOUNT(1)} = 0`, 'race 18b: no list row'))} ${PARITY('race 18b')}`,
      expect: 'pass' },
    { name: 'race 18c: "add a cell" by hand (INSERT, no cell yet) is in flight: the move is proven waiting on the guard-day lock, then cell_kept + a bell',
      inject: r18cWorld, race: R.r18c(), check: `${is(cellSite(1), A, 'race 18c: the hand cell stays')} ${is(cellHour(1), '21:00', 'race 18c: the hand values are kept')} ${is(claimSite(1), B, 'race 18c: the claim moved to B')}
        ${expect(`(SELECT cell_kept FROM public.dar_claim_clashes WHERE id = '${cl(1)}')`, 'race 18c: cell_kept')} ${isN(BELLS, 1, 'race 18c: ONE bell')} ${PARITY('race 18c')}`,
      expect: 'pass' },
    { name: 'race 18d: the move is in flight: the hand INSERT is proven waiting on the guard-day lock, then 23505; the moved cell is intact',
      inject: r18cWorld, race: R.r18d(), check: `${is(cellSite(1), B, 'race 18d: the moved cell is B\'s')} ${is(cellHour(1), '20:00', 'race 18d: the hand insert wrote nothing')}
        ${expect(`NOT (SELECT cell_kept FROM public.dar_claim_clashes WHERE id = '${cl(1)}')`, 'race 18d: cell_kept false')} ${isN(BELLS, 0, 'race 18d: no bell')} ${PARITY('race 18d')}`,
      expectError: '23505: duplicate key value violates unique constraint "dtr_entries_guard_id_work_date_key"' },

    { name: 'race 18e: an AUTOMATIC cell insert at a closed third site C is in flight: the move is proven waiting on the guard-day lock, then sees C and refuses (EWT04); C\'s cell stays',
      inject: r18eWorld, race: R.r18e(), check: `${is(cellSite(1), SITE_C, 'race 18e: C\'s cell stays')} ${isN(linesFor(1, B), 0, 'race 18e: B\'s line was rolled back')} ${PARITY('race 18e')}`,
      expectError: 'EWT04: dar_claim_move' },
    { name: 'race 18f: the move is in flight: the AUTOMATIC cell insert at C is proven waiting on the guard-day lock, then 23505; the moved cell is B\'s',
      inject: r18eWorld, race: R.r18f(), check: `${is(cellSite(1), B, 'race 18f: the moved cell is B\'s')} ${is(claimSite(1), B, 'race 18f: the claim moved to B')} ${PARITY('race 18f')}`,
      expectError: '23505: duplicate key value violates unique constraint "dtr_entries_guard_id_work_date_key"' },

    // ---- the commit-time final check (real commits; plan §D F3) ----
    { name: 'final_delete_after_move: B adds G (move) then deletes it in the same transaction: 23514 at commit, A untouched',
      inject: pend(1), race: { s1: session(`BEGIN; ${bfile(201, 1)} DELETE FROM public.dar_entries WHERE id = '${e(201)}'; COMMIT;`), s2: TRIVIAL },
      check: `${is(aState(101), 'present:submitted', 'final_delete: A untouched')} ${is(claimSite(1), A, 'final_delete: the claim stays at A')} ${is(cellSite(1), A, 'final_delete: the cell stays A\'s')}
        ${expect(`(SELECT moved_at IS NULL FROM public.dar_claim_clashes WHERE id = '${cl(1)}')`, 'final_delete: the decision is still pending')}`,
      expectError: '23514: dar_claim_move: after the move' },
    { name: 'final_replacement_complete: delete + re-add a COMPLETE line at another B post commits; moved_entry_id = the survivor',
      inject: pend(1), check: `BEGIN; ${bfile(201, 1)} DELETE FROM public.dar_entries WHERE id = '${e(201)}'; ${bfile(202, 1, PB2)} COMMIT;
        ${is(claimSite(1), B, 'final_replacement: the claim is at B')} ${is(aState(101), 'BORROWED:amended', 'final_replacement: A borrowed')}
        ${expect(`(SELECT moved_entry_id = '${e(202)}' FROM public.dar_claim_clashes WHERE id = '${cl(1)}')`, 'final_replacement: moved_entry_id is the survivor')} ${PARITY('final_replacement')}`,
      expect: 'pass' },
    { name: 'final_incomplete_replacement: delete + re-add present with no time in at another B post is refused (EWT05, C12 b)',
      inject: pend(1), race: { s1: session(`BEGIN; ${bfile(201, 1)} DELETE FROM public.dar_entries WHERE id = '${e(201)}';
        INSERT INTO public.dar_entries ${insCols} VALUES ('${e(202)}','${B}','${PB2}','${D}','DS','${g(1)}',NULL,NULL,'present','submitted'); COMMIT;`), s2: TRIVIAL },
      check: `${is(aState(101), 'present:submitted', 'final_incomplete: A untouched')} ${is(claimSite(1), A, 'final_incomplete: the claim stays at A')}`,
      expectError: 'EWT05: dar_claim_move: the line needs its times' },
    { name: 'final_early_flush_then_delete: B adds G, SET CONSTRAINTS IMMEDIATE flushes, then the line is deleted: the delete is still checked (23514), A untouched',
      inject: pend(1), race: { s1: session(`BEGIN; ${bfile(201, 1)} SET CONSTRAINTS ALL IMMEDIATE; SET CONSTRAINTS ALL DEFERRED; DELETE FROM public.dar_entries WHERE id = '${e(201)}'; COMMIT;`), s2: TRIVIAL },
      check: `${is(aState(101), 'present:submitted', 'final_flush_delete: A untouched')} ${is(claimSite(1), A, 'final_flush_delete: the claim stays at A')}`,
      expectError: '23514: dar_claim_move: after the move' },
    { name: 'final_immediate_from_start: SET CONSTRAINTS IMMEDIATE first, then B adds G: no 23514; cell at B, moved_* set, moved_entry_id = B\'s line (C13 name order + stamp after the claim)',
      inject: pend(1), check: `BEGIN; SET CONSTRAINTS ALL IMMEDIATE; ${bfile(201, 1)} COMMIT;
        ${is(claimSite(1), B, 'final_immediate: the claim is at B')} ${is(cellSite(1), B, 'final_immediate: the cell is B\'s')} ${is(aState(101), 'BORROWED:amended', 'final_immediate: A borrowed')}
        ${expect(`(SELECT moved_entry_id = '${e(201)}' AND moved_at IS NOT NULL FROM public.dar_claim_clashes WHERE id = '${cl(1)}')`, 'final_immediate: moved_* and moved_entry_id')} ${PARITY('final_immediate')}`,
      expect: 'pass' },
    { name: 'final_early_flush_then_reguard: B adds G, flush, then the line is re-keyed G -> H: the check covers OLD\'s guard-day (23514)',
      inject: pend(1), race: { s1: session(`BEGIN; ${bfile(201, 1)} SET CONSTRAINTS ALL IMMEDIATE; SET CONSTRAINTS ALL DEFERRED; UPDATE public.dar_entries SET guard_id = '${g(2)}' WHERE id = '${e(201)}'; COMMIT;`), s2: TRIVIAL },
      check: `${is(aState(101), 'present:submitted', 'final_reguard: A untouched')} ${is(claimSite(1), A, 'final_reguard: the claim stays at A')}`,
      expectError: '23514: dar_claim_move: after the move' },
    { name: 'moved_unclaimed + after_move_holder_refused: B moved the guard then took them off: one moved_unclaimed row, Close (seen) removes it, A stays BORROWED and is refused (EWT03); an admin amend still overrides',
      inject: `${pend(1)} ${bfile(201, 1)} DELETE FROM public.dar_entries WHERE id = '${e(201)}';`, check: `
        ${AS_ADMIN_Q(expect(`${LISTCOUNT(1, 'moved_unclaimed')} = 1`, 'moved_unclaimed: one row'))}
        ${AS_ADMIN_Q(SEEN(1))}
        ${AS_ADMIN_Q(expect(`${LISTCOUNT(1)} = 0`, 'moved_unclaimed: Close removed the row'))}
        ${is(aState(101), 'BORROWED:amended', 'moved_unclaimed: A is still BORROWED')}
        ${REFUSED('EWT03', OLD_A_RESUBMIT(1), 'A was allowed to claim the guard-day the office moved to B')}
        BEGIN; ${AS_ADMIN} UPDATE public.dar_entries SET status_code = 'present', draft_or_submitted = 'amended' WHERE id = '${e(101)}'; COMMIT;
        ${expect(`EXISTS (SELECT 1 FROM public.dar_claim_clashes WHERE guard_id = '${g(1)}' AND attempted_via = 'admin_amend' AND resolution = 'count_at_holder')`, 'after_move: the admin amend override was recorded')} ${is(claimSite(1), A, 'after_move: the override claims at A')} ${PARITY('moved_unclaimed')}`,
      expect: 'pass' },
    { name: 'keep_after_move + list gone after move: Keep at A on a moved row is P0001; the moved row left the list',
      inject: `${pend(1)} ${bfile(201, 1)}`, check: `
        ${AS_ADMIN_Q(expect(`${LISTCOUNT(1)} = 0`, 'list gone after move: no row'))}
        ${AS_ADMIN_Q(REFUSED('P0001', `PERFORM public.dar_resolve_claim_clash('${cl(1)}', 'holder', 2, '${e(101)}', NULL);`, 'Keep at A was allowed after the move'))}
        ${is(claimSite(1), B, 'keep_after_move: the move stands')}`,
      expect: 'pass' },
    { name: 'move_hand_corrected seen: the moved_cell_kept row is stamped Done by seen and leaves the list; a second seen is P0001',
      inject: `${pend(1)} UPDATE public.dtr_entries SET manually_edited_at = now(), manually_edited_by = '${U1}', edit_reason_code = 'other' WHERE guard_id = '${g(1)}' AND work_date = DATE '${D}'; ${bfile(201, 1)}`, check: `
        ${AS_ADMIN_Q(expect(`${LISTCOUNT(1, 'moved_cell_kept')} = 1`, 'seen: one moved_cell_kept row'))}
        ${AS_ADMIN_Q(SEEN(1))}
        ${AS_ADMIN_Q(expect(`${LISTCOUNT(1)} = 0`, 'seen: the row left the list'))}
        ${AS_ADMIN_Q(REFUSED('P0001', `PERFORM public.dar_resolve_claim_clash('${cl(1)}', 'seen', 3, NULL, NULL);`, 'a second seen was allowed'))}
        ${isN(BELLS, 1, 'seen: still ONE bell')}`,
      expect: 'pass' },

    // ---- controls: each must FAIL, or the race arms above prove nothing ----
    { name: 'RACE CONTROL: without the UNIQUE key and the lock, race 1 ends with TWO committed claiming lines (the arm expects the race assertion to fail)',
      inject: UNIQUE_AND_LOCK_STRIPPED, race: {
        s1: session(`BEGIN; ${ins(11, A, PA1, 1)} ${WAIT_BLOCKED} COMMIT;`),
        s2: R.r1().s2,
      }, check: expect(`(SELECT count(*) FROM public.dar_payroll_claims WHERE guard_id = '${g(1)}' AND work_date = DATE '${D}') = 1`, 'RACE CONTROL: one guard-day holds two committed claims'),
      expectError: 'RACE CONTROL: one guard-day holds two committed claims' },
    { name: 'CONTROL, lock stripped (UNIQUE kept): race 1 never sees B on an advisory lock',
      inject: LOCK_STRIPPED, race: R.r1(LOCK_CONTROL_WAIT), check: '', expectError: 'wait never satisfied: race_s2 never waited on an advisory lock' },
    { name: 'CONTROL, lock stripped (UNIQUE kept): race 7 never sees the resolve on an advisory lock',
      inject: `${R.r7World} ${LOCK_STRIPPED}`, race: R.r7(LOCK_CONTROL_WAIT), check: '', expectError: 'wait never satisfied: race_s2 never waited on an advisory lock' },
    { name: 'CONTROL, lock stripped (UNIQUE kept): race 9 never sees the holder move on an advisory lock',
      inject: `${ins(91, A, PA1, 13)} ${LOCK_STRIPPED}`, race: R.r9(LOCK_CONTROL_WAIT), check: '', expectError: 'wait never satisfied: race_s2 never waited on an advisory lock' },
    { name: 'CONTROL, lock stripped (UNIQUE kept): race 12 never sees the delete on an advisory lock',
      inject: `${ins(121, A, PA1, 16)} ${LOCK_STRIPPED}`, race: R.r12(LOCK_CONTROL_WAIT), check: '', expectError: 'wait never satisfied: race_s2 never waited on an advisory lock' },
    { name: 'CONTROL, peek lock stripped: race 6 never sees B waiting on A\'s ROW (it waits on the advisory lock instead)',
      inject: `${pend(24)} ${SYNC_NO_PEEK}`, race: R.r6(WAIT_ROW(60)), check: '', expectError: 'wait never satisfied: race_s2 never waited on a ROW lock' },
    { name: 'CONTROL, period trigger dropped: race 13c never sees the move waiting on the advisory lock',
      inject: `${r13cWorld} ${NO_PERIOD_TRG}`, race: R.r13c(WAIT_ADV(60)), check: '', expectError: 'wait never satisfied: race_s2 never waited on an advisory lock' },
    { name: 'RACE CONTROL: without the pay-membership trigger the period INSERT does not wait and the move commits into a closed day (the arm expects the race assertion to fail)',
      inject: `${pend(31)} ${DAR_ON} ${NO_PERIOD_TRG}`, race: {
        s1: session(`BEGIN; ${bfile(206, 31)} ${waitFor(`EXISTS (SELECT 1 FROM public.payroll_periods WHERE status = 'closed')`, 'the unlocked period insert never committed')} COMMIT;`),
        s2: session(`${GATE_S1} BEGIN; ${PERIOD('closed')} COMMIT;`),
      }, check: expect(`NOT (${aState(131)} = 'BORROWED:amended' AND EXISTS (SELECT 1 FROM public.payroll_periods WHERE status = 'closed'))`, 'RACE CONTROL: the move committed into a closed day'),
      expectError: 'RACE CONTROL: the move committed into a closed day' },
    { name: 'CONTROL, detachments FOR SHARE stripped: race 17\'s batch change never waits on the move',
      inject: `${r17World} ${CLOSED_NO_SHARE}`, race: R.r17(waitFor(blockedOnMe('race_s2'), 'race_s2 never blocked on the polling session', 60)), check: '', expectError: 'wait never satisfied: race_s2 never blocked on the polling session' },
    { name: 'RACE CONTROL: without the move\'s DTR cell lock a waiting hand correction is silently overwritten (the arm expects the race assertion to fail)',
      inject: `${r18World} ${SYNC_NO_CELL_LOCK}`, race: R.r18a(), check: expect(`${cellHour(1)} = '21:00'`, 'RACE CONTROL: the hand correction was overwritten by the move'),
      expectError: 'RACE CONTROL: the hand correction was overwritten by the move' },
    { name: 'CONTROL, lock only for hand-made cells (the old trigger): race 18e never sees the move waiting, B\'s save overwrites C\'s cell inside the closed period',
      inject: `${r18eWorld} ${HAND_ONLY_TRG}`, race: R.r18e(WAIT_ADV(60)), check: '', expectError: 'wait never satisfied: race_s2 never waited on an advisory lock' },
    { name: 'CONTROL, hand-insert lock trigger dropped: race 18c never sees the move waiting on the guard-day lock',
      inject: `${r18cWorld} ${NO_HAND_TRG}`, race: R.r18c(WAIT_ADV(60)), check: '', expectError: 'wait never satisfied: race_s2 never waited on an advisory lock' },
  ],
}
