// replay-ok: disposable-container fixture for 20261006200000 (never runs against a real database)
// Arms for render follow-ups (PR D) Part 1: placeholder open/name keys, manhour upload key,
// round-windows rev + trigger, orphan renewal-scan finder.
// Spec: docs/superpowers/specs/2026-10-06-render-followups-design.md
import fs from 'node:fs'

const payload = fs.readFileSync('supabase/migrations/20261006200000_render_followups_additive.sql', 'utf8')

const FIXTURE = `
CREATE SCHEMA IF NOT EXISTS storage;
CREATE TABLE storage.objects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text, name text, created_at timestamptz DEFAULT now());
CREATE TABLE public.employees (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), detachment_id uuid, full_name text,
  employee_type text DEFAULT 'guard', is_placeholder boolean DEFAULT false, guard_code text, created_at timestamptz DEFAULT now());
ALTER TABLE public.employees ADD COLUMN status text, ADD COLUMN user_id uuid;
CREATE TABLE public.dmc_added_guards (detachment_id uuid, guard_id uuid REFERENCES public.employees(id), period_start date, period_end date,
  added_by uuid, UNIQUE (detachment_id, guard_id, period_start, period_end));
CREATE TABLE public.dtr_entries (guard_id uuid REFERENCES public.employees(id), work_date date);
CREATE TABLE public.not_history (guard_id uuid);   -- no FK: must be refused as a history pair
CREATE TABLE public.claim_log (tag text, guard_id uuid, outcome text);   -- what each claim returned
CREATE TABLE public.branch_guard_slots (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), employee_id uuid);
CREATE TABLE public.guard_slot_history (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), old_employee_id uuid, new_employee_id uuid);
CREATE TABLE public.manhour_documents (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), file_path text);
CREATE TABLE public.doc201_renewal_submissions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), status text DEFAULT 'pending', file_path text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.employee_document_records (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), file_path text);
CREATE TABLE public.inspection_configs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), detachment_id uuid UNIQUE NOT NULL,
  enabled boolean NOT NULL DEFAULT false, updated_at timestamptz NOT NULL DEFAULT now());
CREATE FUNCTION public.inspection_configs_touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at := now(); RETURN NEW; END $$;
CREATE TRIGGER inspection_configs_touch_trg BEFORE UPDATE ON public.inspection_configs FOR EACH ROW EXECUTE FUNCTION public.inspection_configs_touch_updated_at();
CREATE TABLE public.inspection_round_windows (detachment_id uuid, shift text, round_no int, start_time time, end_time time, UNIQUE (detachment_id, shift, round_no));
CREATE FUNCTION public.replace_inspection_round_windows(p_detachment_id uuid, p_shift text, p_windows jsonb) RETURNS void LANGUAGE sql AS $$ SELECT $$;
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;   -- the runner's roles are plain roles: no implicit access
`
const D = "'11111111-1111-1111-1111-111111111111'"
const DET_A = "'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'"
const DET_B = "'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'"
// coalesce: a NULL comparison (e.g. array_agg over zero rows = ARRAY[..]) must FAIL the assertion, not slip past IF NOT NULL
const assert = (cond, msg) => `DO $t$ BEGIN IF NOT coalesce((${cond}), false) THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
const call = (rev) => `public.replace_inspection_round_windows(${D}, 'DS', '[{"round_no":1,"start_time":"08:00","end_time":"10:00"}]'::jsonb, ${rev})`
const raises = (sqlstate, stmt) => `DO $t$ BEGIN BEGIN PERFORM ${stmt}; RAISE EXCEPTION 'expected ${sqlstate}, nothing raised';
  EXCEPTION WHEN SQLSTATE '${sqlstate}' THEN NULL; END; END $t$;`

const CONFIG = `INSERT INTO public.inspection_configs (detachment_id) VALUES (${D});`
const WINDOW = (shift, n) => `INSERT INTO public.inspection_round_windows VALUES (${D}, '${shift}', ${n}, '06:00', '07:00');`
// The touch trigger would overwrite a plain UPDATE, so park updated_at in the past with user triggers off.
const RESET = `ALTER TABLE public.inspection_configs DISABLE TRIGGER USER;
UPDATE public.inspection_configs SET updated_at = '2000-01-01Z';
ALTER TABLE public.inspection_configs ENABLE TRIGGER USER;`
const UPD_PARKED = `(SELECT updated_at FROM public.inspection_configs) = '2000-01-01Z'`

// employees rows. keys are only passed from inject (the columns exist after the payload).
const emp = (det, name, { ph = true, code = null, type = 'guard', created = '2026-01-01Z', open, nameKey } = {}) => {
  const cols = ['detachment_id', 'full_name', 'employee_type', 'is_placeholder', 'guard_code', 'created_at']
  const vals = [det, `'${name}'`, `'${type}'`, ph, code ? `'${code}'` : 'NULL', `'${created}'`]
  if (open !== undefined) { cols.push('placeholder_open_key'); vals.push(open === null ? 'NULL' : `'${open}'`) }
  if (nameKey !== undefined) { cols.push('placeholder_name_key'); vals.push(nameKey === null ? 'NULL' : `'${nameKey}'`) }
  return `INSERT INTO public.employees (${cols.join(', ')}) VALUES (${vals.join(', ')});`
}
const keyOf = (where) => `(SELECT placeholder_open_key FROM public.employees WHERE ${where})`
const nameKeyOf = (where) => `(SELECT placeholder_name_key FROM public.employees WHERE ${where})`
// "IS NULL on the row picked by a predicate" must also prove the predicate picks exactly one row:
// a missing row makes the scalar subquery NULL, and NULL IS NULL would pass.
const oneRow = (where) => `(SELECT count(*) FROM public.employees WHERE ${where}) = 1`
const keyIsNull = (where) => `(${oneRow(where)} AND ${keyOf(where)} IS NULL)`
const nameKeyIsNull = (where) => `(${oneRow(where)} AND ${nameKeyOf(where)} IS NULL)`


// ── (b) the free-text claim RPC ─────────────────────────────────────────────────────────────
const U = "'cccccccc-cccc-cccc-cccc-cccccccccccc'"
const P = ['2026-10-01', '2026-10-15']
const Q = ['2026-10-16', '2026-10-31']
const PAIRS = "ARRAY['dmc_added_guards.guard_id','dtr_entries.guard_id']"
const claim = (name, per, pairs = PAIRS, det = DET_A) =>
  "SELECT * FROM public.dmc_claim_free_text_placeholder(" + det + ", '" + name + "', '" + per[0] + "', '" + per[1] + "', " + U + ", " + pairs + ")"
// A claim run as service_role whose result is logged under a tag, then back to the superuser for the asserts.
const logged = (tag, name, per, pairs = PAIRS, det = DET_A) =>
  "SET ROLE service_role; INSERT INTO public.claim_log SELECT '" + tag + "', guard_id, outcome FROM " + claim(name, per, pairs, det).slice('SELECT * FROM '.length) + "; RESET ROLE;"
const outcomeIs = (tag, outcome) => "(SELECT outcome FROM public.claim_log WHERE tag = '" + tag + "') = '" + outcome + "'"
const idOf = (tag) => "(SELECT guard_id FROM public.claim_log WHERE tag = '" + tag + "')"
const logRows = (tag) => "(SELECT count(*) FROM public.claim_log WHERE tag = '" + tag + "') = 1"
const holders = (where = 'true') => "(SELECT count(*) FROM public.employees WHERE is_placeholder AND " + where + ")"
const rosterRows = (per, where = 'true') =>
  "(SELECT count(*) FROM public.dmc_added_guards WHERE period_start = '" + per[0] + "' AND period_end = '" + per[1] + "' AND " + where + ")"
const seedRoster = (where, per) =>
  "INSERT INTO public.dmc_added_guards (detachment_id, guard_id, period_start, period_end, added_by) SELECT detachment_id, id, '" + per[0] + "', '" + per[1] + "', " + U + " FROM public.employees WHERE " + where + ";"
const seedHistory = (where) => "INSERT INTO public.dtr_entries (guard_id, work_date) SELECT id, '2026-09-01' FROM public.employees WHERE " + where + ";"
const JUAN = 'juan dela cruz'
const KEYED = { open: JUAN, nameKey: JUAN }
// Race: s1 claims P and holds its transaction (and so the advisory lock + H's row lock) until s2 is seen BLOCKED on it.
const WAIT_FOR_S2_CLAIM = `
RESET ROLE;
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2'
               AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 never blocked on s1';
END $w$;`
const claimS1 = (per) => "BEGIN; SET ROLE service_role; INSERT INTO public.claim_log SELECT 's1', guard_id, outcome FROM public.dmc_claim_free_text_placeholder(" + DET_A + ", 'Juan Dela Cruz', '" + per[0] + "', '" + per[1] + "', " + U + ", " + PAIRS + "); " + WAIT_FOR_S2_CLAIM + " COMMIT;"
const claimS2 = (per) => "SET ROLE service_role; INSERT INTO public.claim_log SELECT 's2', guard_id, outcome FROM public.dmc_claim_free_text_placeholder(" + DET_A + ", 'Juan Dela Cruz', '" + per[0] + "', '" + per[1] + "', " + U + ", " + PAIRS + ");"
// The exact advisory key the RPC takes for (DET_A, 'juan dela cruz'); a bigint key shows in pg_locks as
// classid = high 32 bits, objid = low 32 bits, objsubid = 1.
const CLAIM_LOCK_KEY = "hashtextextended('dmc-placeholder:' || " + DET_A + "::uuid::text || ':' || '" + JUAN + "', 0)"
const raceClaim = (per2) => ({
  s1: claimS1(P),
  s2: `DO $g$ DECLARE i int; BEGIN
    FOR i IN 1..100 LOOP
      PERFORM pg_stat_clear_snapshot();
      IF EXISTS (SELECT 1 FROM pg_locks
                 WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid()
                   AND objsubid = 1
                   AND classid::bigint = ((${CLAIM_LOCK_KEY} >> 32) & 4294967295)
                   AND objid::bigint   = (${CLAIM_LOCK_KEY} & 4294967295)) THEN RETURN; END IF;
      PERFORM pg_sleep(0.1);
    END LOOP;
    RAISE EXCEPTION 'race setup: s1 never took the claim advisory lock';
  END $g$;
  ${claimS2(per2)}`,
})
// Without the lock there is nothing to wait for: s2 runs straight in and blocks on H's row lock instead.
const raceClaimNoLock = (per2) => ({ s1: claimS1(P), s2: claimS2(per2) })
// RACE CONTROL payload: the same migration with the advisory-lock statement removed (split/join — the SQL holds $$).
const LOCK_LINE = "  PERFORM pg_advisory_xact_lock(hashtextextended('dmc-placeholder:' || p_detachment_id::text || ':' || v_key, 0));\n"
const noClaimLock = payload.split(LOCK_LINE).join('  -- lock removed for the control arm\n')
if (noClaimLock === payload) throw new Error('noClaimLock: the claim advisory-lock line was not found — the RACE CONTROL would be vacuous')
// WEDGE CONTROLS: the same migration without the wedge guard / without the step-1 name check. The two arms below
// that use them must go RED, or the guard arms prove nothing. (Cut by marker text, not String.replace: the SQL holds $$.)
const WEDGE_START = "  -- Wedge guard (under the lock)"
const WEDGE_END = "  -- 0. Adopt placeholders"
const wedgeFrom = payload.indexOf(WEDGE_START), wedgeTo = payload.indexOf(WEDGE_END)
if (wedgeFrom < 0 || wedgeTo < wedgeFrom) throw new Error('noWedgeGuard: the wedge-guard block was not found — the control would be vacuous')
const noWedgeGuard = payload.slice(0, wedgeFrom) + '  -- wedge guard removed for the control arm\n' + payload.slice(wedgeTo)
const STEP1_NAME_CHECK = "     AND lower(btrim(regexp_replace(e.full_name, '[ \\t\\n\\r\\f\\v' || chr(160) || ']+', ' ', 'g'))) = v_key   -- a renamed row no longer answers to the name\n"
const noStep1NameCheck = payload.split(STEP1_NAME_CHECK).join('')
if (noStep1NameCheck === payload) throw new Error('noStep1NameCheck: the step-1 name check was not found — the control would be vacuous')
// NBSP CONTROL: the same migration with U+00A0 taken back out of every name normalization — the NBSP arms must go RED.
const NBSP = '\u00A0'   // a name pasted from Excel / Word / chat; escaped here so the source holds no invisible character
const NBSP_CLASS = "' || chr(160) || '"   // with BOTH quotes: removing it must leave a well-formed literal
const noNbspFold = payload.split(NBSP_CLASS).join('')
if (noNbspFold === payload) throw new Error('noNbspFold: no chr(160) in the name normalization — the NBSP CONTROL would be vacuous')

// storage objects
const obj = (name, ageH, bucket = 'employee-documents') =>
  `INSERT INTO storage.objects (bucket_id, name, created_at) VALUES ('${bucket}', '${name}', now() - interval '${ageH} hours');`
const sub = (path, status, ageH) =>
  `INSERT INTO public.doc201_renewal_submissions (file_path, status, updated_at) VALUES ('${path}', '${status}', now() - interval '${ageH} hours');`
const names = (args = '') => `(SELECT array_agg(name ORDER BY name) FROM public.get_orphan_renewal_scans(${args}))`
const SWEEP_WORLD = [
  obj('renewals/a', 72),                                // ORPHAN
  obj('renewals/b', 72), sub('renewals/b', 'withdrawn', 0), // withdrawn just now -> still referenced
  obj('renewals/c', 72), `INSERT INTO public.employee_document_records (file_path) VALUES ('renewals/c');`,
  obj('renewals/d', 1),                                 // too young
  obj('renewals/e', 72, 'photos'),                      // other bucket
  obj('other/f', 72),                                   // other folder
].join('\n')

export default {
  fixture: FIXTURE,
  payload,
  arms: [

    // ── replay drift: the three slot FKs prod has ────────────────────────────
    { name: 'slot-fks-match-prod: the three FKs exist with ON DELETE SET NULL',
      check: `${assert(`(SELECT count(*) FROM pg_constraint WHERE contype = 'f' AND confdeltype = 'n' AND confrelid = 'public.employees'::regclass
          AND conname IN ('branch_guard_slots_employee_id_fkey', 'guard_slot_history_new_employee_id_fkey', 'guard_slot_history_old_employee_id_fkey')) = 3`, 'slot FKs missing or not SET NULL')}`,
      expect: 'pass' },
    { name: 'slot-fks-noop-when-present: a pre-existing FK is left alone (the guard), exactly one FK on that column',
      setup: `ALTER TABLE public.branch_guard_slots ADD CONSTRAINT branch_guard_slots_employee_id_fkey FOREIGN KEY (employee_id) REFERENCES public.employees(id) ON DELETE SET NULL;`,
      check: `${assert(`(SELECT count(*) FROM pg_constraint WHERE contype = 'f' AND conrelid = 'public.branch_guard_slots'::regclass) = 1`, 'duplicate FK on branch_guard_slots.employee_id')}`,
      expect: 'pass' },
    // ── (f) round windows rev ────────────────────────────────────────────────
    { name: 'rev-ok: replaces ONE shift, returns rev+1, bumps the counter, leaves the other shift alone',
      setup: `${CONFIG} ${WINDOW('DS', 9)} ${WINDOW('NS', 5)}`,
      check: `${assert(`(SELECT ${call(0)}) = 1`, 'did not return rev 1')}
        ${assert(`(SELECT round_windows_rev FROM public.inspection_configs) = 1`, 'rev not bumped')}
        ${assert(`(SELECT array_agg(round_no) FROM public.inspection_round_windows WHERE shift='DS') = ARRAY[1]`, 'DS not replaced')}
        ${assert(`(SELECT array_agg(round_no) FROM public.inspection_round_windows WHERE shift='NS') = ARRAY[5]`, 'NS touched')}`,
      expect: 'pass' },
    { name: 'rev-stale-EWT01: a stale expected rev raises EWT01 and changes nothing',
      setup: `${CONFIG} ${WINDOW('DS', 9)}`,
      inject: `UPDATE public.inspection_configs SET round_windows_rev = 3;`,
      check: `${raises('EWT01', call(2))}
        ${assert(`(SELECT array_agg(round_no) FROM public.inspection_round_windows WHERE shift='DS') = ARRAY[9]`, 'stale call changed the windows')}
        ${assert(`(SELECT round_windows_rev FROM public.inspection_configs) = 3`, 'stale call changed the rev')}`,
      expect: 'pass' },
    { name: 'no-config-P0002: a detachment without a config row raises P0002',
      check: raises('P0002', call(0)), expect: 'pass' },
    { name: 'bad-shift: only DS or NS',
      setup: CONFIG,
      check: `SELECT public.replace_inspection_round_windows(${D}, 'XX', '[]'::jsonb, 0);`,
      expectError: 'shift must be DS or NS' },
    { name: 'rev-bump-keeps-updated_at: a windows save never moves the General card token',
      setup: CONFIG,
      check: `${RESET}
        SELECT ${call(0)};
        ${assert(UPD_PARKED, 'rev bump moved updated_at')}`,
      expect: 'pass' },
    { name: 'CONTROL general-edit-still-touches: an ordinary edit still moves updated_at',
      setup: CONFIG,
      check: `${RESET}
        UPDATE public.inspection_configs SET enabled = true;
        ${assert(`(SELECT updated_at FROM public.inspection_configs) > '2000-01-01Z'`, 'touch trigger no longer fires')}`,
      expect: 'pass' },
    { name: 'CONTROL general-edit-plus-rev-touches: an edit that ALSO bumps the rev still moves updated_at',
      setup: CONFIG,
      check: `${RESET}
        UPDATE public.inspection_configs SET enabled = true, round_windows_rev = round_windows_rev + 1;
        ${assert(`(SELECT updated_at FROM public.inspection_configs) > '2000-01-01Z'`, 'edit+rev did not touch updated_at')}`,
      expect: 'pass' },
    { name: 'old-overload-bumps-rev: the 3-arg RPC bumps the rev, keeps updated_at and keeps its grant',
      setup: CONFIG,
      check: `${RESET}
        SELECT public.replace_inspection_round_windows(${D}, 'DS', '[]'::jsonb);
        ${assert(`(SELECT round_windows_rev FROM public.inspection_configs) = 1`, 'old overload did not bump the rev')}
        ${assert(UPD_PARKED, 'old overload moved updated_at')}
        ${assert(`has_function_privilege('authenticated','public.replace_inspection_round_windows(uuid,text,jsonb)','EXECUTE')`, 'old overload lost its grant')}`,
      expect: 'pass' },
    { name: 'rpc-grants: the 4-arg RPC is callable by authenticated, not by anon',
      check: `${assert(`has_function_privilege('authenticated','public.replace_inspection_round_windows(uuid,text,jsonb,bigint)','EXECUTE')`, 'authenticated cannot execute')}
        ${assert(`NOT has_function_privilege('anon','public.replace_inspection_round_windows(uuid,text,jsonb,bigint)','EXECUTE')`, 'anon can execute')}`,
      expect: 'pass' },

    // ── (g) orphan renewal-scan finder ───────────────────────────────────────
    { name: 'sweeper-selects-only-orphans: unreferenced + old + right bucket/folder only',
      setup: SWEEP_WORLD,
      check: assert(`${names()} = ARRAY['renewals/a']`, 'sweeper did not return exactly renewals/a'),
      expect: 'pass' },
    { name: 'sweeper-withdrawn: a scan only withdrawn rows reference is swept once they are old enough',
      setup: [
        obj('renewals/w1', 72), sub('renewals/w1', 'withdrawn', 72),                          // INCLUDED
        obj('renewals/w2', 72), sub('renewals/w2', 'withdrawn', 1),                           // withdrawn too recently
        obj('renewals/w3', 72), sub('renewals/w3', 'withdrawn', 72), sub('renewals/w3', 'pending', 72), // a live row needs it
        obj('renewals/w4', 72), sub('renewals/w4', 'withdrawn', 72),
        `INSERT INTO public.employee_document_records (file_path) VALUES ('renewals/w4');`,   // approved copy needs it
        obj('renewals/r1', 72), sub('renewals/r1', 'rejected', 72),                           // rejected scans are kept
      ].join('\n'),
      check: assert(`${names()} = ARRAY['renewals/w1']`, 'sweeper did not return exactly renewals/w1'),
      expect: 'pass' },
    { name: 'sweeper-48h-floor: a threshold below 48h is not honoured',
      setup: SWEEP_WORLD,
      check: assert(`${names('0, 500')} = ARRAY['renewals/a']`, 'threshold below 48h was honoured'),
      expect: 'pass' },
    { name: 'sweeper-limit: limit_n caps the result',
      setup: [obj('renewals/o1', 72), obj('renewals/o2', 73), obj('renewals/o3', 74)].join('\n'),
      check: `${assert(`(SELECT count(*) FROM public.get_orphan_renewal_scans(48, 2)) = 2`, 'limit 2 not honoured')}
        ${assert(`(SELECT count(*) FROM public.get_orphan_renewal_scans(48, 0)) = 0`, 'limit 0 not honoured')}
        ${assert(`(SELECT count(*) FROM public.get_orphan_renewal_scans(48, 5000)) = 3`, 'limit 5000 errored or lost rows')}`,
      expect: 'pass' },
    { name: 'sweeper-limit-cap: a huge limit_n is capped at 1000 and the default is 500',
      setup: `INSERT INTO storage.objects (bucket_id, name, created_at)
        SELECT 'employee-documents', 'renewals/g' || i, now() - interval '72 hours' FROM generate_series(1, 1100) i;`,
      check: `${assert(`(SELECT count(*) FROM public.get_orphan_renewal_scans(48, 5000)) = 1000`, 'limit not capped at 1000')}
        ${assert(`(SELECT count(*) FROM public.get_orphan_renewal_scans()) = 500`, 'default limit is not 500')}`,
      expect: 'pass' },
    { name: 'sweeper-grants: service_role only',
      check: `${assert(`NOT has_function_privilege('authenticated','public.get_orphan_renewal_scans(integer,integer)','EXECUTE')`, 'authenticated can execute')}
        ${assert(`NOT has_function_privilege('anon','public.get_orphan_renewal_scans(integer,integer)','EXECUTE')`, 'anon can execute')}
        ${assert(`has_function_privilege('service_role','public.get_orphan_renewal_scans(integer,integer)','EXECUTE')`, 'service_role cannot execute')}`,
      expect: 'pass' },
    { name: 'sweeper-service-role-callable: the definer body reads storage.objects for service_role',
      setup: SWEEP_WORLD,
      check: `SET ROLE service_role;
        ${assert(`${names()} = ARRAY['renewals/a']`, 'service_role did not get renewals/a')}`,
      expect: 'pass' },
    { name: 'sweeper-authenticated-denied: a signed-in session is refused',
      check: `SET ROLE authenticated; SELECT * FROM public.get_orphan_renewal_scans();`,
      expectError: 'permission denied for function get_orphan_renewal_scans' },

    // ── (g2) renewal_scan_is_fresh: submission refuses scans the sweeper could select ────────────
    // Sweeper: only objects OLDER than 48h. Submit: only objects YOUNGER than 24h. Disjoint, so no claim protocol.
    { name: 'scan-fresh: an object under 24h old is fresh; 25h, 48h+, a missing name, another bucket and another folder are not',
      setup: [obj('renewals/new', 1), obj('renewals/edge-in', 23), obj('renewals/old25', 25), obj('renewals/old72', 72),
        obj('renewals/other-bucket', 1, 'photos'), obj('other/folder', 1)].join('\n'),
      check: [
        assert(`public.renewal_scan_is_fresh('renewals/new')`, 'a 1h-old scan is not fresh'),
        assert(`public.renewal_scan_is_fresh('renewals/edge-in')`, 'a 23h-old scan is not fresh'),
        assert(`NOT public.renewal_scan_is_fresh('renewals/old25')`, 'a 25h-old scan is fresh'),
        assert(`NOT public.renewal_scan_is_fresh('renewals/old72')`, 'a 72h-old scan is fresh'),
        assert(`NOT public.renewal_scan_is_fresh('renewals/missing')`, 'a missing scan is fresh'),
        assert(`NOT public.renewal_scan_is_fresh('renewals/other-bucket')`, 'another bucket counts as fresh'),
        assert(`NOT public.renewal_scan_is_fresh('other/folder')`, 'a non-renewals name counts as fresh'),
        assert(`NOT public.renewal_scan_is_fresh(NULL)`, 'NULL is fresh'),
      ].join('\n'),
      expect: 'pass' },
    { name: 'scan-fresh-disjoint: no object is both fresh (submittable) and a sweeper candidate, at any age',
      setup: `INSERT INTO storage.objects (bucket_id, name, created_at)
        SELECT 'employee-documents', 'renewals/age' || h, now() - make_interval(hours => h) FROM generate_series(0, 120) h;`,
      check: `${assert(`(SELECT count(*) FROM public.get_orphan_renewal_scans(48, 1000)) > 0`, 'the sweeper found nothing: the control is toothless')}
        ${assert(`NOT EXISTS (SELECT 1 FROM public.get_orphan_renewal_scans(48, 1000) g WHERE public.renewal_scan_is_fresh(g.name))`, 'a scan is both submittable and sweepable')}
        ${assert(`(SELECT count(*) FROM storage.objects WHERE public.renewal_scan_is_fresh(name)) > 0`, 'nothing is fresh: the control is toothless')}`,
      expect: 'pass' },
    { name: 'scan-fresh-grants: service_role only',
      check: `${assert(`NOT has_function_privilege('authenticated','public.renewal_scan_is_fresh(text)','EXECUTE')`, 'authenticated can execute')}
        ${assert(`NOT has_function_privilege('anon','public.renewal_scan_is_fresh(text)','EXECUTE')`, 'anon can execute')}
        ${assert(`has_function_privilege('service_role','public.renewal_scan_is_fresh(text)','EXECUTE')`, 'service_role cannot execute')}`,
      expect: 'pass' },
    { name: 'scan-fresh-service-role-callable: the definer body reads storage.objects for service_role',
      setup: obj('renewals/new', 1),
      check: `SET ROLE service_role;
        ${assert(`public.renewal_scan_is_fresh('renewals/new')`, 'service_role did not see the fresh scan')}`,
      expect: 'pass' },
    { name: 'scan-fresh-authenticated-denied: a signed-in session is refused',
      check: `SET ROLE authenticated; SELECT public.renewal_scan_is_fresh('renewals/new');`,
      expectError: 'permission denied for function renewal_scan_is_fresh' },

    // ── (b) open key + name key ──────────────────────────────────────────────
    { name: 'open-key-unique: two same-key placeholders in one detachment are refused',
      inject: `${emp(DET_A, 'X', { open: 'x' })} ${emp(DET_A, 'X', { open: 'x' })}`,
      expectError: 'employees_placeholder_open_key_uniq' },
    { name: 'open-key-null-many: NULL keys repeat freely; one key per detachment',
      inject: `${emp(DET_A, 'N1', { open: null })} ${emp(DET_A, 'N2', { open: null })} ${emp(DET_A, 'N3', { open: null })}
        ${emp(DET_A, 'X', { open: 'x' })} ${emp(DET_B, 'X', { open: 'x' })}`,
      expect: 'pass' },
    { name: 'backfill-open-key: the NEWEST same-name placeholder per detachment holds the key',
      setup: [
        emp(DET_A, 'Juan  Dela Cruz ', { created: '2026-01-01Z' }),
        emp(DET_A, 'juan dela cruz', { created: '2026-02-01Z' }),
        emp(DET_A, 'Juan Dela Cruz', { code: 'G1', created: '2026-03-01Z' }),   // coded: never keyed, even though newest
        emp(DET_B, 'Juan Dela Cruz', { created: '2026-01-01Z' }),
        emp(DET_A, 'Ana', { created: '2026-01-01Z' }),
        emp(DET_A, '   ', { created: '2026-01-01Z' }),                           // blank name: never keyed
        emp(DET_A, 'Sam Sa', { type: 'sa', created: '2026-01-01Z' }),            // not a guard: never keyed
      ].join('\n'),
      check: `${assert(`(SELECT count(*) FROM public.employees WHERE detachment_id = ${DET_A} AND placeholder_open_key = 'juan dela cruz') = 1`, 'not exactly one det-A holder')}
        ${assert(`(SELECT created_at FROM public.employees WHERE detachment_id = ${DET_A} AND placeholder_open_key = 'juan dela cruz') = '2026-02-01Z'`, 'the newest row must hold the key')}
        ${assert(`${keyIsNull(`guard_code = 'G1'`)}`, 'coded row was keyed')}
        ${assert(`${keyOf(`detachment_id = ${DET_B}`)} = 'juan dela cruz'`, 'det B holder missing')}
        ${assert(`${keyOf(`full_name = 'Ana'`)} = 'ana'`, 'Ana not keyed')}
        ${assert(`${keyIsNull(`full_name = '   '`)}`, 'blank name was keyed')}
        ${assert(`${keyIsNull(`full_name = 'Sam Sa'`)}`, 'non-guard was keyed')}`,
      expect: 'pass' },
    { name: 'backfill-rerun-keeps-retired: re-running Part 1 does not resurrect a retired placeholder (control for the idempotence guards)',
      setup: emp(DET_A, 'Juan Dela Cruz', { created: '2026-01-01Z' }),
      inject: `UPDATE public.employees SET placeholder_open_key = NULL;
        ${emp(DET_A, 'Juan Dela Cruz', { created: '2026-02-01Z', open: 'juan dela cruz', nameKey: 'juan dela cruz' })}
        ${payload}`,
      check: `${assert(`(SELECT count(*) FROM public.employees WHERE placeholder_open_key = 'juan dela cruz') = 1`, 'not exactly one holder')}
        ${assert(`${keyIsNull(`created_at = '2026-01-01Z'`)}`, 'retired row got its key back')}`,
      expect: 'pass' },
    { name: 'backfill-keeps-older-holder: a re-run never steals the key from an older holder (unique index would refuse)',
      inject: `${emp(DET_A, 'Juan Dela Cruz', { created: '2026-01-01Z', open: 'juan dela cruz', nameKey: 'juan dela cruz' })}
        ${emp(DET_A, 'Juan Dela Cruz', { created: '2026-02-01Z' })}
        ${payload}`,
      check: `${assert(`${keyOf(`created_at = '2026-01-01Z'`)} = 'juan dela cruz'`, 'older holder lost the key')}
        ${assert(`${keyIsNull(`created_at = '2026-02-01Z'`)}`, 'newer row took the key')}
        ${assert(`${nameKeyOf(`created_at = '2026-02-01Z'`)} = 'juan dela cruz'`, 'newer row did not get the name key')}`,
      expect: 'pass' },
    { name: 'name-key-backfill: every guard placeholder gets the normalized name key; coded / real employees do not',
      setup: [
        emp(DET_A, 'Juan  Dela Cruz '), emp(DET_A, 'Ana'),
        emp(DET_A, 'Pedro', { code: 'G9' }),
        emp(DET_A, 'Maria', { ph: false }),
        emp(DET_A, 'Sam Sa', { type: 'sa' }),
      ].join('\n'),
      check: `${assert(`${nameKeyOf(`full_name = 'Juan  Dela Cruz '`)} = 'juan dela cruz'`, 'Juan name key wrong')}
        ${assert(`${nameKeyOf(`full_name = 'Ana'`)} = 'ana'`, 'Ana name key wrong')}
        ${assert(`${nameKeyIsNull(`full_name = 'Pedro'`)}`, 'coded guard got a name key')}
        ${assert(`${nameKeyIsNull(`full_name = 'Maria'`)}`, 'real employee got a name key')}
        ${assert(`${nameKeyIsNull(`full_name = 'Sam Sa'`)}`, 'non-guard got a name key')}
        ${assert(`to_regclass('public.employees_placeholder_name_key_idx') IS NOT NULL`, 'name-key index missing')}`,
      expect: 'pass' },
    { name: 'nbsp-backfill: a name carrying non-breaking spaces gets the same open + name key as the plain-space spelling',
      setup: emp(DET_A, `${NBSP}Juan${NBSP}Dela ${NBSP}Cruz${NBSP}`),
      check: `${assert(`${keyOf(`detachment_id = ${DET_A}`)} = '${JUAN}'`, 'NBSP name open key not folded')}
        ${assert(`${nameKeyOf(`detachment_id = ${DET_A}`)} = '${JUAN}'`, 'NBSP name key not folded')}`,
      expect: 'pass' },


    // ── (b) free-text claim RPC ──────────────────────────────────────────────
    { name: 'first-add-inserts-and-links: a new name inserts a keyed placeholder and links it to the roster',
      check: `${logged("a", "Juan Dela Cruz", P)}
        ${assert(outcomeIs("a", "inserted"), "first claim did not insert")}
        ${assert(holders() + " = 1", "not exactly one placeholder")}
        ${assert(holders("placeholder_open_key = '" + JUAN + "' AND placeholder_name_key = '" + JUAN + "'") + " = 1", "placeholder lacks the open key AND the name key")}
        ${assert(rosterRows(P) + " = 1", "not exactly one roster row")}
        ${assert(rosterRows(P, "guard_id = " + idOf("a") + " AND added_by = " + U + " AND detachment_id = " + DET_A) + " = 1", "roster row is not the new placeholder / added_by / detachment")}`,
      expect: 'pass' },
    { name: 'same-period-again-already: repeats (and a respelled name) are already_on_dmc — one placeholder, one roster row',
      check: `${logged("a", "Juan Dela Cruz", P)} ${logged("b", "Juan Dela Cruz", P)} ${logged("c", "  JUAN  dela cruz", P)}
        ${assert(outcomeIs("a", "inserted") + " AND " + outcomeIs("b", "already_on_dmc") + " AND " + outcomeIs("c", "already_on_dmc"), "outcomes are not inserted / already / already")}
        ${assert(idOf("b") + " = " + idOf("a") + " AND " + idOf("c") + " = " + idOf("a"), "already_on_dmc returned another guard")}
        ${assert(holders() + " = 1", "a second placeholder was made")}
        ${assert(rosterRows(P) + " = 1", "a second roster row was made")}`,
      expect: 'pass' },
    { name: 'nbsp-claim-already: a pasted name with non-breaking spaces is the same guard — already_on_dmc, one placeholder',
      check: `${logged("a", "Juan Dela Cruz", P)} ${logged("b", `Juan${NBSP}Dela${NBSP}${NBSP}Cruz${NBSP}`, P)}
        ${assert(outcomeIs("a", "inserted") + " AND " + outcomeIs("b", "already_on_dmc"), "NBSP spelling was not already_on_dmc")}
        ${assert(idOf("b") + " = " + idOf("a"), "NBSP spelling returned another guard")}
        ${assert(holders() + " = 1", "NBSP spelling made a second placeholder")}`,
      expect: 'pass' },
    { name: 'nbsp-claim-reuses-backfilled: an NBSP-named placeholder from before PR D is reused by the plain spelling',
      setup: emp(DET_A, `Juan${NBSP}Dela Cruz`),
      check: `${logged("a", "Juan Dela Cruz", P)}
        ${assert(outcomeIs("a", "reused"), "backfilled NBSP placeholder was not reused")}
        ${assert(holders() + " = 1", "a second placeholder was made")}`,
      expect: 'pass' },
    { name: 'NBSP CONTROL claim: without chr(160) in the normalization the pasted name becomes a second placeholder',
      payload: noNbspFold,
      check: `${logged("a", "Juan Dela Cruz", P)} ${logged("b", `Juan${NBSP}Dela Cruz`, P)}
        ${assert(holders() + " = 1", "NBSP spelling made a second placeholder")}`,
      expectError: 'NBSP spelling made a second placeholder' },
    { name: 'NBSP CONTROL backfill: without chr(160) the NBSP name keeps its NBSP in the key',
      payload: noNbspFold,
      setup: emp(DET_A, `Juan${NBSP}Dela Cruz`),
      check: `${assert(`${nameKeyOf(`detachment_id = ${DET_A}`)} IS NOT NULL`, 'control setup: the NBSP row has no name key at all')}
        ${assert(`${nameKeyOf(`detachment_id = ${DET_A}`)} = '${JUAN}'`, 'NBSP name key not folded')}`,
      expectError: 'NBSP name key not folded' },
    { name: 'P-Q-retry-P (Codex recheck case): P, then Q retires the holder, then P again is already on the DMC — never a second Juan on P',
      check: `${logged("a", "Juan Dela Cruz", P)} ${logged("b", "Juan Dela Cruz", Q)} ${logged("c", "Juan Dela Cruz", P)}
        ${assert(outcomeIs("a", "inserted") + " AND " + outcomeIs("b", "inserted"), "P then Q must both insert (X has P history)")}
        ${assert(idOf("b") + " <> " + idOf("a"), "Q reused the holder that has P history")}
        ${assert(outcomeIs("c", "already_on_dmc") + " AND " + idOf("c") + " = " + idOf("a"), "the retry of P is not already_on_dmc for X")}
        ${assert("(SELECT count(*) FROM public.employees WHERE id = " + idOf("a") + " AND placeholder_open_key IS NULL AND placeholder_name_key = '" + JUAN + "') = 1", "X must be retired: open key NULL, name key kept")}
        ${assert("(SELECT count(*) FROM public.employees WHERE id = " + idOf("b") + " AND placeholder_open_key = '" + JUAN + "') = 1", "Y must hold the open key")}
        ${assert(rosterRows(P) + " = 1", "P roster must have exactly ONE row")}
        ${assert(rosterRows(Q, "guard_id = " + idOf("b")) + " = 1", "Y must be linked to Q")}
        ${assert(holders() + " = 2", "expected exactly X and Y")}`,
      expect: 'pass' },
    { name: 'clean-holder-reused: a keyed holder with no history is reused and linked',
      inject: emp(DET_A, 'Juan Dela Cruz', KEYED),
      check: `${logged("a", "Juan Dela Cruz", P)}
        ${assert(outcomeIs("a", "reused") + " AND " + idOf("a") + " = (SELECT id FROM public.employees WHERE is_placeholder)", "the clean holder was not reused")}
        ${assert(holders() + " = 1", "a second placeholder was made")}
        ${assert(rosterRows(P, "guard_id = " + idOf("a")) + " = 1", "reused holder not linked")}`,
      expect: 'pass' },
    { name: 'old-code-row-already-on: an UNKEYED pre-PR-D placeholder already on this DMC is found (Codex follow-up P1-1)',
      inject: `${emp(DET_A, "Juan Dela Cruz")} ${seedRoster("is_placeholder", P)}`,
      check: `${logged("a", "Juan Dela Cruz", P)}
        ${assert(outcomeIs("a", "already_on_dmc") + " AND " + idOf("a") + " = (SELECT id FROM public.employees WHERE is_placeholder)", "the old-code row on P was not recognised")}
        ${assert(holders() + " = 1", "a duplicate placeholder was inserted beside the old-code row")}
        ${assert(rosterRows(P) + " = 1", "roster changed")}`,
      expect: 'pass' },
    { name: 'old-code-row-adopted: an unkeyed clean placeholder is adopted (reused) and gets both keys',
      inject: emp(DET_A, 'Juan Dela Cruz'),
      check: `${logged("a", "Juan Dela Cruz", P)}
        ${assert(outcomeIs("a", "reused"), "the unkeyed clean row was not reused")}
        ${assert("(SELECT count(*) FROM public.employees WHERE id = " + idOf("a") + " AND placeholder_open_key = '" + JUAN + "' AND placeholder_name_key = '" + JUAN + "') = 1", "adopted row lacks a key")}
        ${assert(holders() + " = 1", "a second placeholder was made")}`,
      expect: 'pass' },
    { name: 'retired-never-reopened: a retired same-name row is not re-opened; a new placeholder is inserted',
      inject: emp(DET_A, 'Juan Dela Cruz', { created: '2026-01-01Z', open: null, nameKey: JUAN }),
      check: `${logged("a", "Juan Dela Cruz", P)}
        ${assert(outcomeIs("a", "inserted") + " AND " + idOf("a") + " <> (SELECT id FROM public.employees WHERE created_at = '2026-01-01Z')", "claim did not insert a new row beside the retired one")}
        ${assert(keyIsNull("created_at = '2026-01-01Z'"), "the retired row got its open key back")}
        ${assert(holders() + " = 2", "expected the retired row + the new one")}`,
      expect: 'pass' },
    { name: 'history-retires: a holder with history is retired (open key NULL, name key kept) and a new one inserted',
      inject: `${emp(DET_A, "Juan Dela Cruz", { created: "2026-01-01Z", ...KEYED })} ${seedHistory("created_at = '2026-01-01Z'")}`,
      check: `${logged("a", "Juan Dela Cruz", P)}
        ${assert(outcomeIs("a", "inserted") + " AND " + idOf("a") + " <> (SELECT id FROM public.employees WHERE created_at = '2026-01-01Z')", "claim reused a holder that has history")}
        ${assert(keyIsNull("created_at = '2026-01-01Z'"), "the history holder was not retired")}
        ${assert(nameKeyOf("created_at = '2026-01-01Z'") + " = '" + JUAN + "'", "the retired holder lost its name key")}
        ${assert(oneRow("created_at = '2026-01-01Z' AND placeholder_name_key = '" + JUAN + "'"), "retired holder missing")}`,
      expect: 'pass' },
    { name: 'promoted-holder-addable-again: a holder that is no longer a placeholder gives back its open key; the name is addable again',
      inject: emp(DET_A, "Juan Dela Cruz", { ph: false, ...KEYED }),
      check: `${logged("a", "Juan Dela Cruz", P)}
        ${assert(logRows("a") + " AND " + outcomeIs("a", "inserted"), "the claim did not insert a new placeholder (the name is wedged)")}
        ${assert(holders() + " = 1", "expected exactly one placeholder (the new one)")}
        ${assert(holders("placeholder_open_key = '" + JUAN + "' AND id = " + idOf("a")) + " = 1", "the new placeholder does not hold the open key")}
        ${assert(rosterRows(P, "guard_id = " + idOf("a")) + " = 1", "the new placeholder is not on the roster")}
        ${assert(keyIsNull("NOT is_placeholder"), "the promoted holder kept its open key")}
        ${assert("(SELECT count(*) FROM public.employees WHERE NOT is_placeholder AND full_name = 'Juan Dela Cruz' AND placeholder_name_key = '" + JUAN + "') = 1", "the promoted holder was changed beyond its open key")}`,
      expect: 'pass' },
    { name: 'wedge-guard-stays-in-its-detachment: a claim in det A never touches another detachment\'s (promoted) holder of the same name',
      inject: emp(DET_B, "Juan Dela Cruz", { ph: false, ...KEYED }),
      check: `${logged("a", "Juan Dela Cruz", P)}
        ${assert(logRows("a") + " AND " + outcomeIs("a", "inserted"), "the det-A claim did not insert")}
        ${assert(oneRow("detachment_id = " + DET_B + " AND placeholder_open_key = '" + JUAN + "'"), "the det-B row lost its open key to a det-A claim")}`,
      expect: 'pass' },
    { name: 'renamed-clean-holder-not-reused: a renamed placeholder with no history is not handed to the old name — a new placeholder is inserted and the renamed row only loses its open key',
      inject: emp(DET_A, "Pedro Reyes", KEYED),
      check: `${logged("a", "Juan Dela Cruz", P)}
        ${assert(logRows("a") + " AND " + outcomeIs("a", "inserted"), "the renamed row answered the old name")}
        ${assert(idOf("a") + " <> (SELECT id FROM public.employees WHERE full_name = 'Pedro Reyes')", "the claim returned the renamed row")}
        ${assert(keyIsNull("full_name = 'Pedro Reyes'"), "the renamed holder kept the old open key")}
        ${assert(nameKeyOf("full_name = 'Pedro Reyes'") + " = '" + JUAN + "'", "the renamed row lost its name key")}
        ${assert(holders() + " = 2", "expected the renamed row and the new placeholder")}
        ${assert(rosterRows(P, "guard_id = " + idOf("a")) + " = 1", "the new placeholder is not on the roster")}`,
      expect: 'pass' },
    { name: 'renamed-holder-not-already-on: a renamed placeholder on this period no longer answers to the old name — the old name is added fresh, and a repeat is already_on_dmc for the NEW row',
      inject: `${emp(DET_A, "Pedro Reyes", KEYED)} ${seedRoster("is_placeholder", P)}`,
      check: `${logged("a", "Juan Dela Cruz", P)} ${logged("b", "Juan Dela Cruz", P)}
        ${assert(logRows("a") + " AND " + outcomeIs("a", "inserted"), "the old name was reported as already on the DMC (or reused the renamed row)")}
        ${assert(idOf("a") + " <> (SELECT id FROM public.employees WHERE full_name = 'Pedro Reyes')", "the claim returned the renamed row")}
        ${assert(keyIsNull("full_name = 'Pedro Reyes'"), "the renamed holder kept the old open key")}
        ${assert(holders() + " = 2", "expected the renamed row and the new placeholder")}
        ${assert(rosterRows(P) + " = 2", "expected the renamed row and the new placeholder on P")}
        ${assert(logRows("b") + " AND " + outcomeIs("b", "already_on_dmc") + " AND " + idOf("b") + " = " + idOf("a"), "the repeat is not already_on_dmc for the new placeholder")}`,
      expect: 'pass' },
    { name: 'WEDGE CONTROL promoted holder: without the wedge guard the claim hits the open-key unique index',
      payload: noWedgeGuard,
      inject: emp(DET_A, "Juan Dela Cruz", { ph: false, ...KEYED }),
      check: `${logged("a", "Juan Dela Cruz", P)}`,
      expectError: 'employees_placeholder_open_key_uniq' },
    { name: 'WEDGE CONTROL renamed holder, no guard: without the wedge guard a renamed row with no history is reused for the old name',
      payload: noWedgeGuard,
      inject: emp(DET_A, "Pedro Reyes", KEYED),
      check: `${logged("a", "Juan Dela Cruz", P)}
        ${assert(logRows("a") + " AND " + outcomeIs("a", "inserted"), "stale renamed holder answered the old name")}`,
      expectError: 'stale renamed holder answered the old name' },
    { name: 'WEDGE CONTROL renamed holder, no step-1 name check: a renamed row on this period is reported as already on the DMC',
      payload: noStep1NameCheck,
      inject: `${emp(DET_A, "Pedro Reyes", KEYED)} ${seedRoster("is_placeholder", P)}`,
      check: `${logged("a", "Juan Dela Cruz", P)}
        ${assert(logRows("a") + " AND " + outcomeIs("a", "inserted"), "renamed row reported as already on the DMC")}`,
      expectError: 'renamed row reported as already on the DMC' },
    { name: 'non-fk-history-refused: a pair that is not a real FK into employees is refused (no holder seeded)',
      check: `SET ROLE service_role; ${claim("Juan Dela Cruz", P, "ARRAY['not_history.guard_id']")};`,
      expectError: 'not a guard-history FK' },
    { name: 'non-fk-history-writes-nothing: the refusal happens before any insert',
      check: `SET ROLE service_role;
        DO $t$ BEGIN
          BEGIN PERFORM ${claim("Juan Dela Cruz", P, "ARRAY['not_history.guard_id']").slice("SELECT ".length)};
            RAISE EXCEPTION 'expected refusal, nothing raised';
          EXCEPTION WHEN SQLSTATE '22023' THEN IF SQLERRM NOT LIKE '%not a guard-history FK%' THEN RAISE EXCEPTION 'wrong refusal: %', SQLERRM; END IF; END;
        END $t$;
        RESET ROLE;
        ${assert("(SELECT count(*) FROM public.employees) = 0 AND (SELECT count(*) FROM public.dmc_added_guards) = 0", "the refused claim wrote rows")}`,
      expect: 'pass' },
    { name: 'injection-refused: a pair carrying SQL is refused and employees still exists',
      check: `SET ROLE service_role;
        DO $t$ BEGIN
          BEGIN PERFORM ${claim("Juan Dela Cruz", P, "ARRAY['dtr_entries.guard_id; drop table employees']").slice("SELECT ".length)};
            RAISE EXCEPTION 'expected refusal, nothing raised';
          EXCEPTION WHEN SQLSTATE '22023' THEN NULL; END;
        END $t$;
        RESET ROLE;
        ${assert("to_regclass('public.employees') IS NOT NULL", "employees was dropped")}`,
      expect: 'pass' },
    { name: 'empty-name-refused: a blank name raises "empty name"',
      check: `SET ROLE service_role; ${claim("   ", P)};`,
      expectError: 'empty name' },
    { name: 'null-args-refused: a NULL detachment would make the advisory lock a silent no-op, so it is refused',
      check: `SET ROLE service_role; SELECT * FROM public.dmc_claim_free_text_placeholder(NULL, 'Juan Dela Cruz', '2026-10-01', '2026-10-15', ${U}, ${PAIRS});`,
      expectError: 'detachment, period and added_by are required' },
    { name: 'real-guards-untouched: other detachments and coded / non-placeholder same-name employees are never reused or counted',
      inject: `${emp(DET_B, "Juan Dela Cruz", KEYED)} ${emp(DET_A, "Juan Dela Cruz", { ph: false })} ${emp(DET_A, "Juan Dela Cruz", { code: "G7" })}`,
      check: `${logged("a", "Juan Dela Cruz", P)}
        ${assert(outcomeIs("a", "inserted"), "claim reused someone it must not")}
        ${assert(holders("detachment_id = " + DET_A + " AND guard_code IS NULL AND placeholder_open_key = '" + JUAN + "'") + " = 1", "the new placeholder is not the A holder")}
        ${assert(oneRow("detachment_id = " + DET_B + " AND placeholder_open_key = '" + JUAN + "'"), "the det-B holder was disturbed")}`,
      expect: 'pass' },
    { name: 'RACE same period: two concurrent claims of one period share ONE placeholder (the advisory-lock detector)',
      inject: emp(DET_A, 'Juan Dela Cruz', KEYED),
      race: raceClaim(P),
      check: `${assert(logRows("s1") + " AND " + logRows("s2"), "a racer logged no result")}
        ${assert("(SELECT outcome FROM public.claim_log WHERE tag = 's1') IN ('reused', 'already_on_dmc') AND (SELECT outcome FROM public.claim_log WHERE tag = 's2') IN ('reused', 'already_on_dmc')", "an outcome is neither reused nor already_on_dmc")}
        ${assert("(SELECT count(DISTINCT guard_id) FROM public.claim_log) = 1 AND " + idOf("s1") + " = (SELECT id FROM public.employees WHERE is_placeholder LIMIT 1)", "the racers did not both land on H")}
        ${assert(holders() + " = 1", "a second placeholder was made")}
        ${assert(rosterRows(P) + " = 1", "P roster must have exactly one row")}`,
      expect: 'pass' },
    { name: 'RACE CONTROL same period: without the advisory lock the second claim retires H and puts a second Juan on P',
      payload: noClaimLock,
      inject: emp(DET_A, 'Juan Dela Cruz', KEYED),
      race: raceClaimNoLock(P),
      check: `${assert(holders() + " = 1", "a second placeholder was made")}
        ${assert(rosterRows(P) + " = 1", "P roster must have exactly one row")}`,
      expectError: 'a second placeholder was made' },
    { name: 'RACE different periods (control): H ends on exactly one of P/Q, the other gets a second placeholder — never one employee on both',
      inject: emp(DET_A, 'Juan Dela Cruz', KEYED),
      race: raceClaim(Q),
      check: `${assert(logRows("s1") + " AND " + logRows("s2"), "a racer logged no result")}
        ${assert("(SELECT count(*) FROM public.dmc_added_guards) = 2 AND (SELECT count(DISTINCT guard_id) FROM public.dmc_added_guards) = 2", "one employee is on both periods (or a row is missing)")}
        ${assert(holders() + " = 2", "expected H and one second placeholder")}
        ${assert(holders("placeholder_open_key IS NOT NULL") + " = 1", "exactly one placeholder may hold the open key")}
        ${assert("(SELECT count(*) FROM public.claim_log WHERE outcome = 'reused') = 1 AND (SELECT count(*) FROM public.claim_log WHERE outcome = 'inserted') = 1", "expected one reuse and one insert")}`,
      expect: 'pass' },
    { name: 'claim-grants: service_role only (anon and authenticated refused)',
      check: `${assert("NOT has_function_privilege('authenticated', 'public.dmc_claim_free_text_placeholder(uuid,text,date,date,uuid,text[])', 'EXECUTE')", "authenticated can execute the claim")}
        ${assert("NOT has_function_privilege('anon', 'public.dmc_claim_free_text_placeholder(uuid,text,date,date,uuid,text[])', 'EXECUTE')", "anon can execute the claim")}
        ${assert("has_function_privilege('service_role', 'public.dmc_claim_free_text_placeholder(uuid,text,date,date,uuid,text[])', 'EXECUTE')", "service_role cannot execute the claim")}`,
      expect: 'pass' },
    { name: 'claim-authenticated-denied: a signed-in session is refused',
      check: `SET ROLE authenticated; ${claim("Juan Dela Cruz", P)};`,
      expectError: 'permission denied for function dmc_claim_free_text_placeholder' },

    // ── (d) manhour upload idempotency key ───────────────────────────────────
    { name: 'csid-unique: the same client_submission_id twice is refused',
      inject: `INSERT INTO public.manhour_documents (file_path, client_submission_id) VALUES
        ('a', '22222222-2222-2222-2222-222222222222'), ('b', '22222222-2222-2222-2222-222222222222');`,
      expectError: 'manhour_documents_client_submission_id_key' },
    { name: 'csid-null-many: NULL client_submission_id repeats freely (the deployed code never sets it)',
      inject: `INSERT INTO public.manhour_documents (file_path) VALUES ('a'), ('b'), ('c');`,
      expect: 'pass' },
  ],
}
