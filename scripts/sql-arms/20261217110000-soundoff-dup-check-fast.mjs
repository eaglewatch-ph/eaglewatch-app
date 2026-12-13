// replay-ok: assertions run only against a disposable fixture with synthetic rows; this does not generate migrations.
//
// 20261217110000_soundoff_dup_check_fast: soundoff_duplicate_count() counts a new internal helper instead of building the whole list,
// soundoff_duplicate_groups() reads the same helper, and a partial index serves the guard half. The rewrite must return EXACTLY what the
// old functions returned. FIXTURE = the pre-migration world: stub tables with only the columns the functions read, the PREVIOUS
// groups (20261019121950 verbatim) and count (20260928170000 verbatim) with their grants, Supabase's default privileges, and synthetic
// rows for every grouping edge. Each arm's `setup` snapshots the OLD list (gap NULL and 21600) and both OLD counts into tables BEFORE the
// payload (order: fixture, setup, payload, inject, check), and the check compares the NEW outputs with those snapshots (complete ordered
// payload, every column incl. the jsonb) and with hard-coded expectations, so a rewrite that drifts cannot pass by comparing with itself.
import fs from 'node:fs'

const PREV_GROUPS = fs.readFileSync('supabase/migrations/20261019121950_soundoff_dup_groups_lost_reason.sql', 'utf8')
const PREV_COUNT = fs.readFileSync('supabase/migrations/20260928170000_soundoff_duplicates_atomic_delete.sql', 'utf8')
const payload = fs.readFileSync('supabase/migrations/20261217110000_soundoff_dup_check_fast.sql', 'utf8')
// 20270210100300 replaces only the groups body with a one-pass fold; its arms apply it AFTER this payload and reuse the same check
// (the old-world snapshots, so the new list must equal the old one row for row, including the jsonb element order).
const ONE_PASS = fs.readFileSync('supabase/migrations/20270210100300_soundoff_dup_groups_one_pass.sql', 'utf8')
const previousGroups = PREV_GROUPS.slice(PREV_GROUPS.indexOf('create or replace function public.soundoff_duplicate_groups'))
if (!previousGroups.includes('grant execute')) throw new Error('could not slice the previous groups function from 20261019121950')
const countStart = PREV_COUNT.indexOf('create function public.soundoff_duplicate_count')
const countEnd = PREV_COUNT.indexOf('$$;', countStart)
if (countStart < 0 || countEnd < 0) throw new Error('could not slice the previous count function from 20260928170000')
const previousCount =
  PREV_COUNT.slice(countStart, countEnd + 3) +
  '\nrevoke all on function public.soundoff_duplicate_count(integer) from public, anon, authenticated;' +
  '\ngrant execute on function public.soundoff_duplicate_count(integer) to service_role;\n'

const fail = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`

const u = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const D1 = u(7001)
const D2 = u(7002)
const guardOf = (k) => u(9000 + k)
const SA = (k) => u(9100 + k)
const lit = (v) => (v === null ? 'NULL' : typeof v === 'number' ? String(v) : `'${v}'`)

// Guard rows: [id, guard, type, shift, detachment, submitted_at, deleted]. Each scenario inserts its LATER row first (reverse
// chronological, and reverse uuid where a tie-break matters), so a dropped ORDER BY shows.
const guardRows = []
const addGuard = (k, rows) => rows.forEach(([n, type, shift, det, ts, del]) => guardRows.push([u(n), guardOf(k), type, shift, det, ts, del ?? false]))
const DEL = true
// k1-k4, k16: the 6 h boundary (21599, 21600, 21601 s; 21599.6 s rounds UP to 21600 through the integer cast; 21599.4 s stays 21599)
addGuard(1, [[102, 'clock_in', 'ds', D1, '2026-10-10 07:59:59+08'], [101, 'clock_in', 'ds', D1, '2026-10-10 02:00:00+08']])
addGuard(2, [[202, 'clock_in', 'ds', D1, '2026-10-10 08:00:00+08'], [201, 'clock_in', 'ds', D1, '2026-10-10 02:00:00+08']])
addGuard(3, [[302, 'clock_in', 'ds', D1, '2026-10-10 08:00:01+08'], [301, 'clock_in', 'ds', D1, '2026-10-10 02:00:00+08']])
addGuard(4, [[402, 'clock_in', 'ds', D1, '2026-10-10 07:59:59.6+08'], [401, 'clock_in', 'ds', D1, '2026-10-10 02:00:00+08']])
addGuard(16, [[1602, 'clock_in', 'ds', D1, '2026-10-10 07:59:59.4+08'], [1601, 'clock_in', 'ds', D1, '2026-10-10 02:00:00+08']])
// k5: identical submitted_at, uuids inserted in reverse order (the id is the tie-break)
addGuard(5, [[502, 'clock_in', 'ds', D1, '2026-10-11 09:00:00+08'], [501, 'clock_in', 'ds', D1, '2026-10-11 09:00:00+08']])
// k6: UTC midnight inside ONE PHT day (UTC dates differ, PHT date is the same -> a group, gap 3600)
addGuard(6, [[602, 'clock_in', 'ns', D1, '2026-10-11 00:30:00+00'], [601, 'clock_in', 'ns', D1, '2026-10-10 23:30:00+00']])
// k7: PHT midnight inside ONE UTC day (same UTC date, different PHT dates -> NO group)
addGuard(7, [[702, 'clock_in', 'ns', D1, '2026-10-12 17:00:00+00'], [701, 'clock_in', 'ns', D1, '2026-10-12 15:00:00+00']])
// k8: day_off at two detachments is ONE group; the EARLIEST row has the HIGHER uuid and its own detachment (the group's detachment)
addGuard(8, [[801, 'day_off', 'ds', D1, '2026-10-13 08:00:30+08'], [802, 'day_off', 'ds', D2, '2026-10-13 08:00:00+08']])
// k9: day_off with a NULL shift (shift is nullable for day_off)
addGuard(9, [[902, 'day_off', null, D1, '2026-10-14 08:02:00+08'], [901, 'day_off', null, D1, '2026-10-14 08:00:00+08']])
// k10: the person has no employees row (person_name falls back to the id text)
addGuard(10, [[1002, 'clock_in', 'ds', D1, '2026-10-15 08:01:30+08'], [1001, 'clock_in', 'ds', D1, '2026-10-15 08:00:00+08']])
// k11: a soft-deleted row INSIDE an otherwise-duplicate group, 30 min later (counted, it would stretch the gap and join the ids)
addGuard(11, [[1103, 'clock_in', 'ds', D1, '2026-10-16 08:30:00+08', DEL], [1102, 'clock_in', 'ds', D1, '2026-10-16 08:01:00+08'], [1101, 'clock_in', 'ds', D1, '2026-10-16 08:00:00+08']])
// k12: a deleted copy of a lone live row (no group)
addGuard(12, [[1202, 'clock_in', 'ds', D1, '2026-10-17 08:00:20+08', DEL], [1201, 'clock_in', 'ds', D1, '2026-10-17 08:00:00+08']])
// k13: a 6 h+ group (27000 s)
addGuard(13, [[1302, 'clock_in', 'ds', D1, '2026-10-18 08:00:00+08'], [1301, 'clock_in', 'ds', D1, '2026-10-18 00:30:00+08']])
// k14: different type / shift -> NO group; k15: same type at two detachments -> NO group
addGuard(14, [[1403, 'clock_in', 'ns', D1, '2026-10-19 08:02:00+08'], [1402, 'clock_out', 'ds', D1, '2026-10-19 08:01:00+08'], [1401, 'clock_in', 'ds', D1, '2026-10-19 08:00:00+08']])
addGuard(15, [[1502, 'clock_in', 'ds', D2, '2026-10-19 09:01:00+08'], [1501, 'clock_in', 'ds', D1, '2026-10-19 09:00:00+08']])

const saRows = []
const addSa = (k, rows) => rows.forEach(([n, type, shift, ts, del]) => saRows.push([u(n), SA(k), type, shift, ts, del ?? false]))
addSa(1, [[2102, 'clock_in', 'ds', '2026-10-20 08:01:00+08'], [2101, 'clock_in', 'ds', '2026-10-20 08:00:00+08']]) // gap 60
addSa(2, [[2202, 'clock_in', 'ds', '2026-10-21 07:06:40+08'], [2201, 'clock_in', 'ds', '2026-10-21 00:10:00+08']]) // 6 h+ (24400 s)
addSa(3, [[2302, 'clock_in', 'ds', '2026-10-22 08:00:20+08', DEL], [2301, 'clock_in', 'ds', '2026-10-22 08:00:00+08']]) // deleted copy: no group
addSa(4, [[2401, 'clock_in', 'ds', '2026-10-23 08:00:00+08']]) // a lone row (count(*) >= 1 would make it a group)

const guardInsert = guardRows
  .map(([id, g, type, shift, det, ts, del], i) =>
    `(${lit(id)}, ${lit(g)}, ${lit(type)}, ${lit(shift)}, ${lit(det)}, ${lit(ts)}, ${del ? 'now()' : 'NULL'}, ${i % 3 === 0 ? lit(u(8000 + i)) : 'NULL'}, ${lit('photos/g' + i + '.jpg')}, ${i === 2 ? 'now()' : 'NULL'}, ${i === 2 ? "'retired_before_save'" : 'NULL'}, ${14.5 + i / 1000}, ${121 + i / 1000})`)
  .join(',\n  ')
const saInsert = saRows
  .map(([id, s, type, shift, ts, del], i) =>
    `(${lit(id)}, ${lit(s)}, ${lit(type)}, ${lit(shift)}, ${lit(ts)}, ${del ? 'now()' : 'NULL'}, ${i % 2 === 0 ? lit(u(8500 + i)) : 'NULL'}, ${lit('photos/s' + i + '.jpg')}, ${i === 1 ? 'now()' : 'NULL'}, ${i === 1 ? "'retired_before_save'" : 'NULL'}, ${14.6 + i / 1000}, ${121.1 + i / 1000})`)
  .join(',\n  ')

const employees = [...Array(16).keys()]
  .map((i) => i + 1)
  .filter((k) => k !== 10) // k10 has no employees row
  .map((k) => `('${guardOf(k)}', 'Synthetic Guard ${k}')`)
  .concat([1, 2, 3, 4].map((k) => `('${SA(k)}', 'Synthetic SA ${k}')`))
  .join(',\n  ')

const fixture = `
-- Mimic Supabase: objects created in public are born with every API role granted (tables AND functions; precedent
-- 20261107120000-sa-payroll-rows-submitted-early.mjs), so a missing REVOKE on a new function is a real hole here.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
CREATE TABLE public.employees (id uuid PRIMARY KEY, full_name text);
CREATE TABLE public.detachments (id uuid PRIMARY KEY, name text);
CREATE TABLE public.guard_soundoffs (
  id uuid PRIMARY KEY, guard_id uuid, type text, shift text, detachment_id uuid, submitted_at timestamptz, deleted_at timestamptz,
  last_edited_by uuid, photo_url text, photo_lost_at timestamptz, photo_lost_reason text, latitude double precision, longitude double precision);
CREATE TABLE public.sa_soundoffs (
  id uuid PRIMARY KEY, sa_id uuid, type text, shift text, submitted_at timestamptz, deleted_at timestamptz,
  last_edited_by uuid, photo_url text, photo_lost_at timestamptz, photo_lost_reason text, latitude double precision, longitude double precision);
${previousGroups}
${previousCount}
INSERT INTO public.employees VALUES
  ${employees};
INSERT INTO public.detachments VALUES ('${D1}', 'Synthetic Det'), ('${D2}', 'Synthetic Det 2');
INSERT INTO public.guard_soundoffs (id, guard_id, type, shift, detachment_id, submitted_at, deleted_at, last_edited_by, photo_url, photo_lost_at, photo_lost_reason, latitude, longitude) VALUES
  ${guardInsert};
INSERT INTO public.sa_soundoffs (id, sa_id, type, shift, submitted_at, deleted_at, last_edited_by, photo_url, photo_lost_at, photo_lost_reason, latitude, longitude) VALUES
  ${saInsert};
`

// Snapshot of the OLD world (run in every arm's setup, i.e. before the payload).
const COLS = 'group_id, source, person_id, person_name, detachment_name, gap_seconds, soundoffs, ord'
const SNAP = `
CREATE TABLE public.snap_groups_null AS SELECT * FROM public.soundoff_duplicate_groups(NULL) WITH ORDINALITY AS t(${COLS});
CREATE TABLE public.snap_groups_21600 AS SELECT * FROM public.soundoff_duplicate_groups(21600) WITH ORDINALITY AS t(${COLS});
CREATE TABLE public.snap_counts AS SELECT NULL::integer AS gap, public.soundoff_duplicate_count(NULL) AS n
  UNION ALL SELECT 21600, public.soundoff_duplicate_count(21600);
`

const newList = (gap) => `public.soundoff_duplicate_groups(${gap}) WITH ORDINALITY AS t(${COLS})`
const sameAs = (gap, snap) =>
  `NOT EXISTS (SELECT 1 FROM (
     (SELECT * FROM public.${snap} EXCEPT SELECT * FROM ${newList(gap)})
     UNION ALL (SELECT * FROM ${newList(gap)} EXCEPT SELECT * FROM public.${snap})) d)`
const idsOf = (gap) => `(SELECT array_agg(group_id ORDER BY ord) FROM ${newList(gap)})`
const arr = (...ns) => `ARRAY[${ns.map((n) => `'${u(n)}'`).join(', ')}]::uuid[]`
// hand-derived (ids[1] per group, ordered by gap then ids[1]); gaps: 0, 30, 60, 60, 90, 120, 3600, 21599, 21599, 21600, 21600, 21601, 24400, 27000
const LIST_NULL = arr(501, 802, 1101, 2101, 1001, 901, 601, 101, 1601, 201, 401, 301, 2201, 1301)
const LIST_21600 = arr(501, 802, 1101, 2101, 1001, 901, 601, 101, 1601)
const FNS = ['soundoff_duplicate_group_keys', 'soundoff_duplicate_groups', 'soundoff_duplicate_count']
const fnAttrs = (f) =>
  `(SELECT NOT prosecdef AND provolatile = 's' AND proconfig::text = '{"search_path=public, pg_temp"}' FROM pg_proc WHERE oid = 'public.${f}(integer)'::regprocedure)`
const fnGrants = (f) =>
  `NOT has_function_privilege('anon', 'public.${f}(integer)', 'EXECUTE') AND NOT has_function_privilege('authenticated', 'public.${f}(integer)', 'EXECUTE') AND has_function_privilege('service_role', 'public.${f}(integer)', 'EXECUTE') AND (SELECT proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM aclexplode(proacl) a WHERE a.grantee = 0) FROM pg_proc WHERE oid = 'public.${f}(integer)'::regprocedure)`

const realCalls = `
-- autovacuum keeps the visibility map fresh (rehearsal: without it the plan flips to a seq scan + disk sort after 15k inserts + 15k old-row updates)
${fail(`(SELECT c.reloptions @> ARRAY['autovacuum_vacuum_insert_scale_factor=0', 'autovacuum_vacuum_insert_threshold=2000', 'autovacuum_vacuum_scale_factor=0.02'] FROM pg_class c WHERE c.oid = 'public.guard_soundoffs'::regclass)`, 'guard_soundoffs per-table autovacuum settings are missing')}
-- allow / deny as REAL calls under each role (DENY: anon and authenticated get permission denied; ALLOW: service_role gets rows)
DO $t$
DECLARE
  r text; f text; m text; denied boolean; n bigint;
BEGIN
  -- the denial must name the function CALLED: groups and count call the helper, so a missing grant on the helper alone would also
  -- raise "permission denied" from inside them and mask a missing revoke on the outer function
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    FOREACH f IN ARRAY ARRAY[${FNS.map((f) => `'${f}'`).join(', ')}] LOOP
      denied := false;
      BEGIN
        EXECUTE format('SET LOCAL ROLE %I', r);
        EXECUTE format('SELECT count(*) FROM public.%I(NULL)', f);
      EXCEPTION WHEN insufficient_privilege THEN
        GET STACKED DIAGNOSTICS m = MESSAGE_TEXT;
        denied := m LIKE '%function ' || f || '%';
      END;
      RESET ROLE;
      IF NOT denied THEN RAISE EXCEPTION 'DENY broken: % can call %', r, f; END IF;
    END LOOP;
  END LOOP;
  SET LOCAL ROLE service_role;
  SELECT count(*) INTO n FROM public.soundoff_duplicate_group_keys(NULL);
  IF n <> 14 THEN RAISE EXCEPTION 'ALLOW broken: service_role helper returned % rows', n; END IF;
  SELECT count(*) INTO n FROM public.soundoff_duplicate_groups(21600);
  IF n <> 9 THEN RAISE EXCEPTION 'ALLOW broken: service_role list returned % rows', n; END IF;
  IF public.soundoff_duplicate_count(NULL) <> 14 THEN RAISE EXCEPTION 'ALLOW broken: service_role count is wrong'; END IF;
  RESET ROLE;
END $t$;
`

const check = `
-- fixture sanity: the snapshots hold the hand-derived OLD results (a vacuous comparison cannot pass)
${fail(`(SELECT count(*) FROM public.snap_groups_null) = 14 AND (SELECT count(*) FROM public.snap_groups_21600) = 9`, 'OLD snapshot is not the expected 14 / 9 groups: the fixture drifted')}
${fail(`(SELECT n FROM public.snap_counts WHERE gap IS NULL) = 14 AND (SELECT n FROM public.snap_counts WHERE gap = 21600) = 9`, 'OLD counts are not 14 / 9: the fixture drifted')}
-- (a) the list is unchanged: complete ordered payload, gap NULL and 21600
${fail(sameAs('NULL', 'snap_groups_null'), 'list(NULL) differs from the old list: groups, rows, order or fields changed')}
${fail(sameAs('21600', 'snap_groups_21600'), 'list(21600) differs from the old list: groups, rows, order or fields changed')}
${fail(`${idsOf('NULL')} = ${LIST_NULL}`, 'list(NULL) is not the expected ordered group ids (gap then first id)')}
${fail(`${idsOf('21600')} = ${LIST_21600}`, 'list(21600) is not the expected ordered group ids: the 6 h boundary or the integer cast moved')}
-- (b) the count equals the old count, the old count equals the list, for both gaps
${fail(`public.soundoff_duplicate_count(NULL) = (SELECT n FROM public.snap_counts WHERE gap IS NULL) AND public.soundoff_duplicate_count(NULL) = (SELECT count(*) FROM public.soundoff_duplicate_groups(NULL))`, 'count(NULL) drifted from the old count or from the list')}
${fail(`public.soundoff_duplicate_count(21600) = (SELECT n FROM public.snap_counts WHERE gap = 21600) AND public.soundoff_duplicate_count(21600) = (SELECT count(*) FROM public.soundoff_duplicate_groups(21600))`, 'count(21600) drifted from the old count or from the list')}
-- specific edges
${fail(`(SELECT g.detachment_name = 'Synthetic Det 2' AND g.gap_seconds = 30 AND g.group_id = '${u(802)}' AND jsonb_array_length(g.soundoffs) = 2 AND g.soundoffs->0->>'id' = '${u(802)}' FROM public.soundoff_duplicate_groups(NULL) g WHERE g.person_id = '${guardOf(8)}')`, 'day_off two-detachment group is wrong: detachment of the EARLIEST row or the row order')}
${fail(`(SELECT g.group_id = '${u(501)}' AND g.soundoffs->0->>'id' = '${u(501)}' FROM public.soundoff_duplicate_groups(NULL) g WHERE g.person_id = '${guardOf(5)}')`, 'identical submitted_at is not broken by id')}
${fail(`(SELECT g.person_name = g.person_id::text FROM public.soundoff_duplicate_groups(NULL) g WHERE g.person_id = '${guardOf(10)}')`, 'a person with no employees row lost the id-text fallback')}
${fail(`(SELECT g.gap_seconds = 60 AND jsonb_array_length(g.soundoffs) = 2 AND NOT g.soundoffs @> jsonb_build_array(jsonb_build_object('id', '${u(1103)}')) FROM public.soundoff_duplicate_groups(NULL) g WHERE g.person_id = '${guardOf(11)}')`, 'a soft-deleted row leaked into a duplicate group')}
${fail(`(SELECT count(*) = 1 FROM public.soundoff_duplicate_groups(NULL) g WHERE g.person_id = '${guardOf(9)}')`, 'NULL-shift day_off duplicates are not one group')}
-- function attributes: SECURITY INVOKER, STABLE, search_path pinned (and nothing else) on all three
${fail(fnAttrs('soundoff_duplicate_group_keys'), 'helper attributes changed (invoker, stable, search_path)')}
${fail(fnAttrs('soundoff_duplicate_groups'), 'groups attributes changed (invoker, stable, search_path)')}
${fail(fnAttrs('soundoff_duplicate_count'), 'count attributes changed (invoker, stable, search_path)')}
-- grants (catalog): service_role only, no PUBLIC
${fail(fnGrants('soundoff_duplicate_group_keys'), 'helper grants are not service_role only')}
${fail(fnGrants('soundoff_duplicate_groups'), 'groups grants are not service_role only')}
${fail(fnGrants('soundoff_duplicate_count'), 'count grants are not service_role only')}
-- the index exists, is valid and partial on live rows (a dropped index leaves the badge on the slow heap walk)
${fail(`(SELECT i.indisvalid AND i.indpred IS NOT NULL AND i.indnkeyatts = 7 AND i.indnatts = 8 FROM pg_index i WHERE i.indexrelid = to_regclass('public.guard_soundoffs_dup_group_idx'))`, 'guard_soundoffs_dup_group_idx is missing, invalid, not partial or has the wrong columns')}
${realCalls}
`

const mutate = (src, from, to, label) => {
  const parts = src.split(from)
  if (parts.length < 2) throw new Error(`control ${label}: text not found: ${from.slice(0, 60)}`)
  return parts.join(to)
}
// replace only the n-th (1-based) occurrence of `from`; throws when there are fewer than n
const mutateNth = (src, from, to, n, label) => {
  let at = -1
  for (let k = 0; k < n; k++) {
    at = src.indexOf(from, at + 1)
    if (at < 0) throw new Error(`control ${label}: occurrence ${n} of "${from.slice(0, 60)}" not found`)
  }
  return src.slice(0, at) + to + src.slice(at + from.length)
}

const COUNT_BODY = 'select count(*)::integer from public.soundoff_duplicate_group_keys(p_max_gap_seconds)'
const GROUPS_FROM = 'from public.soundoff_duplicate_group_keys(p_max_gap_seconds) g'
const GAP_FILTER = 'where p_max_gap_seconds is null or g.gap_seconds < p_max_gap_seconds'
const HAVING = 'having count(*) > 1'
const AGG_ORDER = 'order by s.submitted_at, s.id)'
const DELETED = 'where s.deleted_at is null'
const FOLD = "case when s.type = 'day_off' then null else s.detachment_id end"
const HELPER_REVOKE = 'revoke all on function public.soundoff_duplicate_group_keys(integer) from public, anon, authenticated;'
const arm = (o) => ({ setup: SNAP, ...o })
// With the new index the guard branch reads rows already in (submitted_at, id) order, which would MASK a dropped aggregate ORDER BY
// (the index order is not a guarantee the function may rely on). These controls therefore plan without any index so the heap order
// (rows were inserted latest-first) shows.
const NO_INDEX = 'SET enable_indexscan = off; SET enable_indexonlyscan = off; SET enable_bitmapscan = off;'
const noIndexArm = (o) => ({ ...o, setup: SNAP + NO_INDEX })
const grantTo = (f, role) => `GRANT EXECUTE ON FUNCTION public.${f}(integer) TO ${role};`

export default {
  fixture,
  payload,
  check,
  arms: [
    arm({ name: 'prod-shaped-world', expect: 'pass' }),
    arm({ name: 'idempotent-repeat', payload: payload + '\n' + payload, expect: 'pass' }),
    // FIDELITY: no payload -> the old world must fail the check (the helper and the index do not exist yet).
    arm({ name: 'pre-fix-no-helper', payload: '', expectError: 'soundoff_duplicate_group_keys' }),

    // ---- 20270210100300 one-pass groups: same output as the per-group sub-select (check = snapshots taken from the OLD list) ----
    arm({ name: 'one-pass-groups-parity', payload: payload + '\n' + ONE_PASS, expect: 'pass' }),
    arm({ name: 'one-pass-groups-idempotent-repeat', payload: payload + '\n' + ONE_PASS + '\n' + ONE_PASS, expect: 'pass' }),
    // Failure caught: a member lost from a group's soundoffs (jsonb array shorter than the old one).
    arm({ name: 'control-one-pass-drops-first-member', payload: payload + '\n' + mutateNth(ONE_PASS, 'join public.guard_soundoffs r on r.id = u.id', 'join public.guard_soundoffs r on r.id = u.id and u.id <> g.ids[1]', 1, 'one-pass-drop'), expectError: 'differs from the old list' }),
    // Failure caught: element order inside a group (k8 has the earlier row on the HIGHER uuid, so id order != time order).
    arm({ name: 'control-one-pass-order-by-id-only', payload: payload + '\n' + mutateNth(ONE_PASS, 'order by r.submitted_at, r.id) as soundoffs', 'order by r.id) as soundoffs', 1, 'one-pass-order'), expectError: 'differs from the old list' }),
    arm({ name: 'control-one-pass-sa-detachment-leaks', payload: payload + '\n' + mutateNth(ONE_PASS, "'detachment_id', null,", "'detachment_id', r.sa_id,", 1, 'one-pass-sa-det'), expectError: 'differs from the old list' }),

    // ---- F3 mutation controls: each one must FAIL ---------------------------------------------------------------------
    arm({ name: 'control-count-calls-helper-null', payload: mutate(payload, COUNT_BODY, 'select count(*)::integer from public.soundoff_duplicate_group_keys(NULL)', 'count-null'), expectError: 'count(21600) drifted' }),
    arm({ name: 'control-groups-calls-helper-null', payload: mutate(payload, GROUPS_FROM, 'from public.soundoff_duplicate_group_keys(NULL) g', 'groups-null'), expectError: 'list(21600) differs from the old list' }),
    arm({ name: 'control-gap-filter-less-than-or-equal', payload: mutate(payload, GAP_FILTER, 'where p_max_gap_seconds is null or g.gap_seconds <= p_max_gap_seconds', 'lte'), expectError: 'list(21600) differs from the old list' }),
    arm({ name: 'control-having-guard-count-ge-1', payload: mutateNth(payload, HAVING, 'having count(*) >= 1', 1, 'having-guard'), expectError: 'differs from the old list' }),
    arm({ name: 'control-having-sa-count-ge-1', payload: mutateNth(payload, HAVING, 'having count(*) >= 1', 2, 'having-sa'), expectError: 'differs from the old list' }),
    noIndexArm({
      name: 'control-guard-array-agg-order-by-dropped',
      payload: mutateNth(mutateNth(payload, 'array_agg(s.id order by s.submitted_at, s.id)', 'array_agg(s.id)', 1, 'ids-order-guard'), 'array_agg(s.detachment_id order by s.submitted_at, s.id)', 'array_agg(s.detachment_id)', 1, 'det-order'),
      expectError: 'differs from the old list',
    }),
    arm({ name: 'control-sa-ids-order-by-dropped', payload: mutateNth(payload, 'array_agg(s.id order by s.submitted_at, s.id)', 'array_agg(s.id)', 2, 'ids-order-sa'), expectError: 'differs from the old list' }),
    arm({ name: 'control-guard-deleted-filter-dropped', payload: mutateNth(payload, DELETED, 'where true', 1, 'del-guard'), expectError: 'differs from the old list' }),
    arm({ name: 'control-sa-deleted-filter-dropped', payload: mutateNth(payload, DELETED, 'where true', 2, 'del-sa'), expectError: 'differs from the old list' }),
    arm({ name: 'control-day-off-not-folded', payload: mutate(payload, FOLD, 's.detachment_id', 'no-fold'), expectError: 'differs from the old list' }),
    arm({ name: 'control-helper-revoke-removed', payload: mutate(payload, HELPER_REVOKE, '', 'helper-revoke'), check: realCalls, expectError: 'DENY broken: anon can call soundoff_duplicate_group_keys' }),
    arm({ name: 'control-helper-revoke-removed-catalog', payload: mutate(payload, HELPER_REVOKE, '', 'helper-revoke-catalog'), expectError: 'helper grants are not service_role only' }),

    // ---- function attributes (a SECURITY DEFINER copy would show every sound-off to a session caller) --------------------
    ...[
      ['helper', 1],
      ['groups', 2],
      ['count', 3],
    ].flatMap(([label, n]) => [
      arm({ name: `control-${label}-security-definer`, payload: mutateNth(payload, '\nsecurity invoker\n', '\nsecurity definer\n', n, `${label}-definer`), expectError: `${label} attributes changed` }),
      arm({ name: `control-${label}-volatile`, payload: mutateNth(payload, '\nstable\n', '\nvolatile\n', n, `${label}-volatile`), expectError: `${label} attributes changed` }),
      arm({ name: `control-${label}-search-path-unpinned`, payload: mutateNth(payload, 'set search_path = public, pg_temp', 'set statement_timeout = 0', n, `${label}-path`), expectError: `${label} attributes changed` }),
    ]),

    // ---- grants (inject: the migration's own revoke/grant would repair a setup-time change) -----------------------------
    ...FNS.flatMap((f) => [
      arm({ name: `control-${f}-opened-to-anon`, inject: grantTo(f, 'anon'), check: realCalls, expectError: `DENY broken: anon can call ${f}` }),
      arm({ name: `control-${f}-opened-to-authenticated`, inject: grantTo(f, 'authenticated'), check: realCalls, expectError: `DENY broken: authenticated can call ${f}` }),
      arm({ name: `control-${f}-opened-to-public`, inject: grantTo(f, 'PUBLIC'), expectError: 'grants are not service_role only' }),
      arm({ name: `control-${f}-closed-to-service-role`, inject: `REVOKE EXECUTE ON FUNCTION public.${f}(integer) FROM service_role;`, expectError: 'grants are not service_role only' }),
    ]),

    // ---- the index ---------------------------------------------------------------------------------------------------
    arm({ name: 'control-autovacuum-settings-not-applied', payload: payload.replace(/ALTER TABLE public\.guard_soundoffs SET \([\s\S]*?autovacuum_vacuum_scale_factor = 0\.02\);/, ''), expectError: 'per-table autovacuum settings are missing' }),
    arm({ name: 'control-index-not-created', payload: payload.slice(0, payload.indexOf('-- BEGIN DUP CHECK INDEX')), expectError: 'guard_soundoffs_dup_group_idx is missing' }),
  ],
}
