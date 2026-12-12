// replay-ok: generates synthetic pgTAP fixtures, not migrations
// Generates two pgTAP files:
//   supabase/tests/sub_detachments_parity.test.sql          from lib/demand/__fixtures__/pool-fixtures.json   (renderParityTap)
//   supabase/tests/sub_detachments_stats_rollback.test.sql  from docs/runbooks/2026-10-12-sub-detachments-rollback.sql (renderStatsRollbackTap)
//
//   node scripts/sub-detachments/gen-tap.mjs        # (re)writes both generated pgTAP files and prints their paths
//
// The parity test proves, against the real compute_demand_snapshot (migration 20261222100200, which restates 20261012120100 with the
// saved-count stand-in):
//   1. every fixture's pool columns equal what the TypeScript core computes for the same raw rows
//      (lib/demand/pool-inputs.ts + lib/demand/relievers.ts, run by lib/demand/pool-fixtures.test.ts);
//   2. "old code on the new schema" (spec section 11): the LEGACY columns are byte-for-byte what the OLD function
//      produced. The old function body is sliced out of 20260925090000_demand_snapshot_per_shift.sql at generation
//      time (never hand-copied), created inside the test transaction as pg_temp.legacy_compute_demand_snapshot, run for
//      every fixture date, captured, cleared, and compared with the new function's rows;
//   3. the history guard, stored-history immutability and the mid-day-link recompute.
// Index 0 of every fixture array is Sunday (same as the DOW column order); a fixture's weekday is mapped onto the next
// date >= today PHT with that weekday, because the history guard refuses to compute any earlier date.
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
export const FIXTURES_PATH = 'lib/demand/__fixtures__/pool-fixtures.json'
export const PARITY_TAP_PATH = 'supabase/tests/sub_detachments_parity.test.sql'
const LEGACY_MIGRATION = 'supabase/migrations/20260925090000_demand_snapshot_per_shift.sql'
export const STATS_ROLLBACK_TAP_PATH = 'supabase/tests/sub_detachments_stats_rollback.test.sql'
export const ROLLBACK_SQL_PATH = 'docs/runbooks/2026-10-12-sub-detachments-rollback.sql'
const SNAPSHOT_MIGRATION = 'supabase/migrations/20261012120100_sub_detachments_snapshot.sql'
const LEGACY_STATS_MIGRATION = 'supabase/migrations/20260904110000_deployment_stats_event_day_key.sql'

/** idof_entries.start_date is NOT NULL, so a line with no startOffset starts 30 days before the fixture date.
 *  Mirrors DEFAULT_START_OFFSET in lib/demand/__fixtures__/pool-fixtures.ts (pool-fixtures.test.ts asserts they match). */
export const DEFAULT_START_OFFSET = -30

const DOW_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
const PHT_TODAY = `(now() at time zone 'Asia/Manila')::date`
const POOL_COLUMN_PREFIX = 'pool_'
const C10C_FIXTURES = ['cross-member-shift-split', 'cybergate-two-adhoc']
const C10C_EXTRA_REGULAR = 50 // permanent DS added to the main after the snapshot was stored
const C10C_EXTRA_TEMP = 9 // temporary DS added to the main after the snapshot was stored

/** DETACHMENT_ACTIVE_STATUSES (the saved-count stand-in is only for these). */
const ACTIVE_STATUSES = ['operational', 'single_post']
/** The SQL admits a store into active_dets through its saved-count stand-in when the stand-in's start_date (COALESCE(detachments.start_date,
 *  0001-01-01)) is on or before p_date + 6, the 7 days the function's week arrays (pool_week_dow, generate_series(0, 6)) read. A store that starts
 *  later has no row yet; one that starts inside the window gets a row exactly like a real permanent line with that start (its pool figures stay 0
 *  until the start date, because pool_today / pool_week_dow only read lines effective on p_date). Fixture `start` is days after the test date. */
export const STANDIN_ADMIT_DAYS = 6

/** Generator-only fixture (NOT in the shared JSON: the TS core has no counterpart for it). It exists so the legacy-equality block
 *  compares NON-ZERO values on the paths the shared fixtures leave at 0/NULL: the static red_* reduction (gd_weekly_reduction and
 *  theoretical_mddbdo derived from it), a spread of employee statuses (status_*), a tag, a DTR streak (actual_mddbdo, top_streak_*)
 *  and a temporary line (augment_*). Tuesday (dow 2): red_ds_tue 3 + red_ns_tue 1 = 4.
 *  Hand-derived legacy figures: req_reg_gds = (8-1) + 3 = 10; on_duty_count = 14 on_duty + 1 borrowed = 15; augment 2;
 *  actual_reliever = 15-10-2 = 3; theoretical_mddbdo = 10 / (3 + 4/4) = 2.5; required_relievers_count = 10/4 = 2.5. */
export const LEGACY_PATHS_FIXTURE = {
  name: 'legacy-static-reductions', dow: 2,
  detachments: [{ key: 'lr', ratio: '4:1', staticRed: { ds: [1, 2, 3, 4, 5, 6, 7], ns: [1, 1, 1, 1, 1, 1, 1] } }],
  idof: [
    { det: 'lr', post: 'permanent', req: 'increase', ds: [8, 8, 8, 8, 8, 8, 8], ns: [3, 3, 3, 3, 3, 3, 3] },
    { det: 'lr', post: 'permanent', req: 'decrease', ds: [1, 1, 1, 1, 1, 1, 1], ns: [0, 0, 0, 0, 0, 0, 0] },
    { det: 'lr', post: 'temporary', req: 'increase', ds: [2, 2, 2, 2, 2, 2, 2], ns: [0, 0, 0, 0, 0, 0, 0] },
  ],
  staff: [
    ['on_duty', 14], ['borrowed', 1], ['on_sick_leave', 2], ['on_emergency_leave', 1], ['on_vacation_leave', 1],
    ['on_paternity_leave', 1], ['for_interview', 1], ['for_ojt', 1], ['suspended', 1], ['under_investigation', 1],
    ['awol_unverified', 1], ['new_guard', 1], ['reserve', 1],
  ].map(([status, n]) => ({ det: 'lr', type: 'guard', status, n })),
  subsStamped: [], rowsAbsent: [], expect: {},
  tags: [{ staff: 0, i: 0, label: 'Pending Resignation' }],
  dtr: [{ staff: 0, i: 0, days: 5 }, { staff: 0, i: 1, days: 2 }],
  // gd_weekly_reduction | req_reg_gds | actual_reliever | theoretical_mddbdo | required_relievers_count | tag_pending_resignation | actual_mddbdo | top_streak_days | status_sl | on_duty_count
  legacyExpect: '4|10|3|2.5000|2.5000|1|5|5|2|15',
  // pool columns come from IDOF lines only, never from red_*: weekly decrease 1 x 7 days = 7, today 1; borrowed counts on duty; reg 7+3; aug 2
  poolExpect: '7|1|15|7|3|2',
}

const q = (s) => String(s).replace(/'/g, "''")
const lit = (s) => `'${q(s)}'`

/** Deterministic uuid: md5 of `${fixtureName}::${key}` formatted 8-4-4-4-12. */
export function uuidFor(fixtureName, key) {
  const h = createHash('md5').update(`${fixtureName}::${key}`).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`
}

const read = (rel) => readFileSync(join(ROOT, rel), 'utf8')

/** A function definition sliced out of a migration: from its `CREATE OR REPLACE FUNCTION` header through the closing dollar-quote line.
 *  Returns the text without the header (so a caller can re-head it) plus the header and the byte range, and refuses an ambiguous header. */
function sliceFunction(file, head, endMark) {
  const text = read(file)
  const start = text.indexOf(head)
  if (start < 0) throw new Error(`gen-tap: cannot find '${head}' in ${file}`)
  if (text.indexOf(head, start + 1) >= 0) throw new Error(`gen-tap: '${head}' appears twice in ${file}`)
  const end = text.indexOf(endMark, start)
  if (end < 0) throw new Error(`gen-tap: cannot find the end of '${head}' in ${file}`)
  return { text, start, end: end + endMark.length, head, tail: text.slice(start + head.length, end + endMark.length) }
}

const SNAPSHOT_HEAD = 'CREATE OR REPLACE FUNCTION public.compute_demand_snapshot(p_date date)'
const STATS_HEAD = 'CREATE OR REPLACE FUNCTION public.compute_deployment_stats(p_date date)'

/** The OLD compute_demand_snapshot, renamed into pg_temp. Sliced from the migration so it can never drift. */
function legacyFunctionSql() {
  return 'CREATE FUNCTION pg_temp.legacy_compute_demand_snapshot(p_date date)' + sliceFunction(LEGACY_MIGRATION, SNAPSHOT_HEAD, '$function$;').tail
}

/** The OLD compute_demand_snapshot exactly as 20260925090000 defines it, with its REVOKE / GRANT lines: what the rollback runbook restores
 *  (the runbook must contain this text byte for byte; pool-fixtures.test.ts asserts it). */
export function oldSnapshotWriterSql() {
  const f = sliceFunction(LEGACY_MIGRATION, SNAPSHOT_HEAD, '$function$;')
  const revoke = 'REVOKE EXECUTE ON FUNCTION public.compute_demand_snapshot(date) FROM PUBLIC, anon, authenticated;'
  const grant = 'GRANT  EXECUTE ON FUNCTION public.compute_demand_snapshot(date) TO service_role;'
  const r = f.text.indexOf(revoke, f.end)
  const g = f.text.indexOf(grant, r)
  if (r < 0 || g < 0) throw new Error(`gen-tap: cannot find the old snapshot writer's REVOKE/GRANT lines in ${LEGACY_MIGRATION}`)
  return f.text.slice(f.start, f.end) + '\n\n' + f.text.slice(r, g + grant.length)
}

/** The OLD compute_deployment_stats, renamed into pg_temp, sliced from the migration that is its live definition. */
function legacyStatsFunctionSql() {
  return 'CREATE FUNCTION pg_temp.legacy_compute_deployment_stats(p_date date)' + sliceFunction(LEGACY_STATS_MIGRATION, STATS_HEAD, '\n$$;').tail
}

const STATS_2B_START = '    -- 2b. lacking_relievers_4_1 / _6_1 per client group + total'
const STATS_2B_END = '    ), rolled AS (\n'

/** The new compute_deployment_stats must be the live (20260904110000) body COPIED VERBATIM with ONLY the section-2b CTE changed.
 *  Returns the list of problems (empty = verbatim). Also refuses when a migration BETWEEN LEGACY_STATS_MIGRATION and SNAPSHOT_MIGRATION defines
 *  the function (that body, not this one, would then be the legacy reference, and this copy would silently revert it). Only definitions that
 *  sort BEFORE the snapshot migration are "earlier": a later migration (such as 20261103140000, the zero-floor / import-spread rewrite) restates
 *  the body AFTER this change and is covered by its own pgTAP file, so it must never be taken for the pre-change definition. */
export function statsCopyProblems() {
  const problems = []
  const dir = join(ROOT, 'supabase/migrations')
  const defines = /create\s+or\s+replace\s+function\s+public\.compute_deployment_stats\s*\(/i
  const snapshotFile = SNAPSHOT_MIGRATION.split('/').pop()
  const definers = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()
    .filter((f) => f < snapshotFile && defines.test(readFileSync(join(dir, f), 'utf8')))
  const newest = definers[definers.length - 1]
  if (`supabase/migrations/${newest}` !== LEGACY_STATS_MIGRATION) problems.push(`the newest earlier definition of compute_deployment_stats (before ${snapshotFile}) is ${newest}, not ${LEGACY_STATS_MIGRATION}`)
  const oldFn = sliceFunction(LEGACY_STATS_MIGRATION, STATS_HEAD, '\n$$;')
  const newFn = sliceFunction(SNAPSHOT_MIGRATION, STATS_HEAD, '\n$$;')
  const o = oldFn.text.slice(oldFn.start, oldFn.end)
  const n = newFn.text.slice(newFn.start, newFn.end)
  const oa = o.indexOf(STATS_2B_START), ob = o.indexOf(STATS_2B_END)
  const na = n.indexOf(STATS_2B_START), nb = n.indexOf(STATS_2B_END)
  if (oa < 0 || ob < 0 || na < 0 || nb < 0) { problems.push('the section-2b anchors are missing from the old or the new function'); return problems }
  if (o.slice(0, oa) !== n.slice(0, na)) problems.push('the text before section 2b differs from the live definition')
  if (o.slice(ob + STATS_2B_END.length) !== n.slice(nb + STATS_2B_END.length)) problems.push('the text after section 2b differs from the live definition')
  return problems
}

/** The newest migration (by 14-digit version prefix) that CREATEs v_overdue_movements: its definition is the live one.
 *  Found by scanning, so a later redefinition is picked up instead of this generator reading a stale view. */
function overdueViewMigration() {
  const dir = join(ROOT, 'supabase/migrations')
  const create = /create\s+(or\s+replace\s+)?view\s+(public\.)?v_overdue_movements\b/i
  const hits = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort().filter((f) => create.test(readFileSync(join(dir, f), 'utf8')))
  if (!hits.length) throw new Error('gen-tap: no migration creates v_overdue_movements')
  return `supabase/migrations/${hits[hits.length - 1]}`
}

/** The first movement_type v_overdue_movements treats as an overdue leave (its top-level WHERE, not the closing-movement NOT EXISTS). */
function overdueMovementType() {
  const file = overdueViewMigration()
  const m = /\n\s+AND movement_type = ANY \(ARRAY\[\s*'([a-z_0-9]+)'/.exec(read(file))
  if (!m) throw new Error(`gen-tap: cannot find the overdue movement types in ${file}`)
  return m[1]
}

/** Does the SQL give this fixture detachment a saved-count stand-in row (and so admit it into active_dets)? Active status, ds + ns > 0, NO permanent
 *  idof row with any of its 14 counts > 0 (dates ignored), and a start_date inside STANDIN_ADMIT_DAYS of the test date (NULL = unbounded). The OLD
 *  function never saw saved counts, so a store this admits that has no IDOF / staff is a row only the NEW function writes. */
export function savedAdmit(fx, key) {
  const d = fx.detachments.find((x) => x.key === key)
  if (!d || !ACTIVE_STATUSES.includes(d.status ?? 'operational')) return false
  if ((d.ds ?? 0) + (d.ns ?? 0) <= 0) return false
  if (fx.idof.some((l) => l.det === key && l.post === 'permanent' && [...l.ds, ...l.ns].some((n) => n > 0))) return false
  return d.start == null || d.start <= STANDIN_ADMIT_DAYS
}

const dateOf = (fixtureName) => `(select d from fx_date where name = ${lit(fixtureName)})`

function idofValuesRow(id, detUuid, line, fixtureName) {
  const start = `${dateOf(fixtureName)} + (${line.startOffset ?? DEFAULT_START_OFFSET})`
  const end = line.endOffset === undefined ? 'null' : `${dateOf(fixtureName)} + (${line.endOffset})`
  return `  (${lit(id)}, ${lit(detUuid)}, ${lit(line.req)}, 'day', ${lit(line.post)}, ${start}, ${end}, ${line.ds.join(', ')}, ${line.ns.join(', ')})`
}
const IDOF_COLUMNS = `id, detachment_id, request_type, shift, post_type, start_date, end_date, ${DOW_NAMES.map((d) => `${d}_ds_count`).join(', ')}, ${DOW_NAMES.map((d) => `${d}_ns_count`).join(', ')}`

function legacyExclusions() {
  return `(select array_agg(column_name::text) from information_schema.columns
      where table_schema = 'public' and table_name = 'demand_snapshots'
        and (starts_with(column_name, '${POOL_COLUMN_PREFIX}') or column_name in ('id', 'computed_at')))`
}

export function renderParityTap(sharedFixtures) {
  const fixtures = [...sharedFixtures, LEGACY_PATHS_FIXTURE]
  const body = []
  let planned = 0
  const emit = (sql) => body.push(sql)
  const assertion = (sql) => { planned++; body.push(sql) }
  const overdueType = overdueMovementType()
  const authUser = uuidFor('_global', 'auth-user')

  emit(`-- ---- fixture dates: each fixture's weekday mapped onto the next date >= today PHT (the history guard refuses earlier dates) ----
create temp table fx_today(d date) on commit drop;
insert into fx_today select ${PHT_TODAY};
create temp table fx_date(name text primary key, d date not null) on commit drop;
insert into fx_date (name, d)
select v.name, t.d + ((7 + v.dow - extract(dow from t.d)::int) % 7)
from fx_today t, (values
${fixtures.map((fx) => `  (${lit(fx.name)}, ${fx.dow})`).join(',\n')}
) as v(name, dow);

insert into auth.users (id, email, aud, role) values
  (${lit(authUser)}, 'pgtap-subdet@pgtap.invalid', 'authenticated', 'authenticated');`)

  // ---- fixture rows -------------------------------------------------------------------------------------------------
  const info = new Map()
  for (const fx of fixtures) {
    const detUuid = new Map(fx.detachments.map((d) => [d.key, uuidFor(fx.name, `det:${d.key}`)]))
    const hasData = (key) => fx.idof.some((l) => l.det === key) || fx.staff.some((s) => s.det === key)
    const ordered = [...fx.detachments.filter((d) => !d.parent), ...fx.detachments.filter((d) => d.parent)]
    const clientId = uuidFor(fx.name, 'client')
    emit(`
-- ---- fixture ${fx.name} (weekday ${fx.dow}) ----
insert into public.clients (id, name) values (${lit(clientId)}, ${lit(`pgtap-subdet ${fx.name} client`)});`)
    for (const d of ordered) {
      const redCols = d.staticRed ? `, ${DOW_NAMES.map((x) => `red_ds_${x}`).join(', ')}, ${DOW_NAMES.map((x) => `red_ns_${x}`).join(', ')}` : ''
      const redVals = d.staticRed ? `, ${[...d.staticRed.ds, ...d.staticRed.ns].join(', ')}` : ''
      // saved counts, status and start_date: omitted start = NULL (unbounded, #2386); a terminated store needs a last day (the termination guard), yesterday PHT
      const status = d.status ?? 'operational'
      const startSql = d.start == null ? 'null' : `${dateOf(fx.name)} + (${d.start})`
      const endSql = status === 'terminated' ? `${PHT_TODAY} - 1` : 'null'
      emit(`insert into public.detachments (id, name, area, city, client_id, start_date, end_date, status, reliever_ratio, parent_detachment_id, is_main_office, ds_count, ns_count${redCols})
  values (${lit(detUuid.get(d.key))}, ${lit(`pgtap-subdet ${fx.name} ${d.key}`)}, 'NCR', 'Pgtap City', ${lit(clientId)}, ${startSql}, ${endSql}, ${lit(status)}, ${lit(d.ratio)}, ${d.parent ? lit(detUuid.get(d.parent)) : 'null'}, ${d.mainOffice ? 'true' : 'false'}, ${d.ds ?? 0}, ${d.ns ?? 0}${redVals});`)
    }
    if (fx.idof.length) {
      emit(`insert into public.idof_entries (${IDOF_COLUMNS}) values
${fx.idof.map((l, i) => idofValuesRow(uuidFor(fx.name, `idof:${i}`), detUuid.get(l.det), l, fx.name)).join(',\n')};`)
    }
    const empRows = []
    const movRows = []
    fx.staff.forEach((s, si) => {
      for (let i = 0; i < s.n; i++) {
        const empId = uuidFor(fx.name, `emp:${si}:${i}`)
        empRows.push(`  (${lit(empId)}, ${lit(s.type)}, ${lit(s.status)}, ${lit(detUuid.get(s.det))}, 'pgtap', ${lit(`${fx.name}-${si}-${i}`)})`)
        if (s.overdue) {
          movRows.push(`  (${lit(uuidFor(fx.name, `mov:${si}:${i}`))}, ${lit(empId)}, ${lit(detUuid.get(s.det))}, ${lit(overdueType)}, ${PHT_TODAY} - 3, ${PHT_TODAY} - 1, 'acknowledged', ${lit(authUser)})`)
        }
      }
    })
    if (empRows.length) {
      emit(`insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name) values
${empRows.join(',\n')};`)
    }
    if (movRows.length) {
      emit(`-- overdue leave movements (v_overdue_movements: acknowledged, expected_return before today PHT): the guard's effective status flips to awol_unverified
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, expected_return, review_status, submitted_by) values
${movRows.join(',\n')};`)
    }
    for (const tg of fx.tags ?? []) {
      emit(`insert into public.non_conforming_tags (employee_id, label_id, tagged_by)
  select ${lit(uuidFor(fx.name, `emp:${tg.staff}:${tg.i}`))}, id, ${lit(authUser)} from public.non_conforming_tag_labels where label = ${lit(tg.label)};`)
    }
    for (const dt of fx.dtr ?? []) {
      const s = fx.staff[dt.staff]
      emit(`insert into public.dtr_entries (guard_id, detachment_id, work_date, status)
  select ${lit(uuidFor(fx.name, `emp:${dt.staff}:${dt.i}`))}, ${lit(detUuid.get(s.det))}, ${dateOf(fx.name)} - g, 'present' from generate_series(1, ${dt.days}) g;`)
    }
    const oldKeys = fx.detachments.filter((d) => hasData(d.key)).map((d) => d.key)
    // Rows only the NEW function writes (the OLD one saw IDOF lines and staff only): a detachment with no data that (a) carries a saved-count stand-in,
    // or (b) is a parentless pool main with a member that has data or a stand-in (active only through its pool).
    const newOnly = fx.detachments
      .filter((d) => !hasData(d.key) && (savedAdmit(fx, d.key)
        || (!d.parent && fx.detachments.some((s) => s.parent === d.key && (hasData(s.key) || savedAdmit(fx, s.key))))))
      .map((d) => detUuid.get(d.key))
      .sort()
    info.set(fx.name, { detUuid, oldRowCount: oldKeys.length, newOnly, allIds: fx.detachments.map((d) => lit(detUuid.get(d.key))).join(', ') })
  }

  // ---- run the OLD function, capture, clear, run the NEW one ------------------------------------------------------------
  emit(`
-- ---- the OLD compute_demand_snapshot (sliced from ${LEGACY_MIGRATION}), run on the NEW schema ----
${legacyFunctionSql()}

do $$
declare r record;
begin
  for r in select distinct d from fx_date order by d loop
    perform pg_temp.legacy_compute_demand_snapshot(r.d);
  end loop;
end $$;
create temp table fx_legacy on commit drop as
  select * from public.demand_snapshots where snapshot_date in (select d from fx_date);
delete from public.demand_snapshots where snapshot_date in (select d from fx_date);

-- ---- the NEW function, once per distinct fixture date ----
do $$
declare r record;
begin
  for r in select distinct d from fx_date order by d loop
    perform public.compute_demand_snapshot(r.d);
  end loop;
end $$;
`)

  // ---- assertions ---------------------------------------------------------------------------------------------------
  assertion(`select is((select count(*)::int from fx_date where d < (select d from fx_today)), 0, 'no fixture computes a past date');`)

  for (const fx of fixtures) {
    const { detUuid, oldRowCount, newOnly, allIds } = info.get(fx.name)
    const D = dateOf(fx.name)

    // 1. pool columns (the TS core's figures)
    for (const [key, e] of Object.entries(fx.expect)) {
      // a key that is also in rowsAbsent has no snapshot row: its figures are the TS runner's alone (assertion 3 below proves the row is absent)
      if (fx.rowsAbsent.includes(key)) continue
      const expected = [
        'true', e.onDuty, e.incoming, e.regDs, e.regNs, e.augDs, e.augNs, e.weekPeakDs, e.weekPeakNs, e.weekRed, e.todayRed,
        e.k === null || e.k === undefined ? 'null' : e.k, Number(e.relieverDemandFrac).toFixed(4), e.memberCount,
      ].join('|')
      assertion(`select is((select concat_ws('|', (pool_detachment_id = detachment_id)::text, pool_on_duty, pool_incoming, pool_reg_ds, pool_reg_ns, pool_aug_ds, pool_aug_ns, pool_week_peak_ds, pool_week_peak_ns, pool_week_red, pool_today_red, coalesce(pool_k::int::text, 'null'), round(pool_reliever_demand_frac, 4), pool_member_count)
    from public.demand_snapshots where detachment_id = ${lit(detUuid.get(key))} and snapshot_date = ${D}),
  ${lit(expected)}, ${lit(`${fx.name} · ${key} pool columns`)});`)
    }

    // 2. subs: stamped with the main, no pool figures
    for (const sub of fx.subsStamped) {
      const parent = fx.detachments.find((d) => d.key === sub).parent
      assertion(`select is((select concat_ws('|', pool_detachment_id, (pool_on_duty is null)::text) from public.demand_snapshots where detachment_id = ${lit(detUuid.get(sub))} and snapshot_date = ${D}),
  ${lit(`${detUuid.get(parent)}|true`)}, ${lit(`${fx.name} · ${sub} stamped with its main, no pool figures`)});`)
    }

    // 3. rows that must not exist
    for (const key of fx.rowsAbsent) {
      assertion(`select is((select count(*)::int from public.demand_snapshots where detachment_id = ${lit(detUuid.get(key))} and snapshot_date = ${D}), 0, ${lit(`${fx.name} · ${key} has no row`)});`)
    }

    // 4. legacy meaning of on_duty_count
    for (const [key, n] of Object.entries(fx.expectLegacyOnDutyCount ?? {})) {
      assertion(`select is((select on_duty_count from public.demand_snapshots where detachment_id = ${lit(detUuid.get(key))} and snapshot_date = ${D}), ${n}, ${lit(`${fx.name} · ${key} legacy on_duty_count keeps its legacy meaning`)});`)
    }

    // 5. legacy reductions still come from the static red_* columns
    if (fx.name.startsWith('decrease-line-')) {
      for (const [key, e] of Object.entries(fx.expect)) {
        assertion(`select is((select concat_ws('|', gd_weekly_reduction, req_reg_gds) from public.demand_snapshots where detachment_id = ${lit(detUuid.get(key))} and snapshot_date = ${D}),
  ${lit(`0|${e.regDs + e.regNs}`)}, ${lit(`${fx.name} · ${key} legacy reductions still come from static red_*, not from decrease lines`)});`)
      }
    }

    // 5b. the legacy-only paths the shared fixtures leave at 0/NULL, with hand-derived NON-ZERO figures
    if (fx.legacyExpect) {
      const lr = lit(detUuid.get('lr'))
      assertion(`select is((select concat_ws('|', gd_weekly_reduction, req_reg_gds, actual_reliever, round(theoretical_mddbdo, 4), round(required_relievers_count, 4), tag_pending_resignation, actual_mddbdo, top_streak_days, status_sl, on_duty_count)
    from public.demand_snapshots where detachment_id = ${lr} and snapshot_date = ${D}),
  ${lit(fx.legacyExpect)}, ${lit(`${fx.name} · legacy static reduction, tag, streak, status and derived columns are non-zero and hand-checked`)});`)
      assertion(`select is((select concat_ws('|', pool_week_red, pool_today_red, pool_on_duty, pool_reg_ds, pool_reg_ns, pool_aug_ds)
    from public.demand_snapshots where detachment_id = ${lr} and snapshot_date = ${D}),
  ${lit(fx.poolExpect)}, ${lit(`${fx.name} · pool columns ignore the static red_* columns (IDOF lines only)`)});`)
    }

    // 6. old code on the new schema: every legacy column equals what the OLD function wrote, row for row
    assertion(`select is((select count(*)::int from fx_legacy where detachment_id in (${allIds}) and snapshot_date = ${D}), ${oldRowCount}, ${lit(`${fx.name} · the OLD function wrote ${oldRowCount} row(s)${oldRowCount ? ' (the comparison below is not vacuous)' : ' (it never saw this fixture: nothing to compare row for row)'}`)});`)
    assertion(`select results_eq(
  $q$ select l.detachment_id, l.snapshot_date, to_jsonb(l) - ${legacyExclusions()}
        from fx_legacy l where l.detachment_id in (${allIds}) and l.snapshot_date = ${D} order by 1, 2 $q$,
  $q$ select s.detachment_id, s.snapshot_date, to_jsonb(s) - ${legacyExclusions()}
        from public.demand_snapshots s
       where s.detachment_id in (${allIds}) and s.snapshot_date = ${D}
         and s.detachment_id in (select detachment_id from fx_legacy where snapshot_date = ${D}) order by 1, 2 $q$,
  ${lit(`${fx.name} · every legacy column equals the OLD function's output, row for row`)});`)
    assertion(`select is((select coalesce(string_agg(s.detachment_id::text, ',' order by s.detachment_id::text), '') from public.demand_snapshots s
    where s.detachment_id in (${allIds}) and s.snapshot_date = ${D}
      and not exists (select 1 from fx_legacy l where l.detachment_id = s.detachment_id and l.snapshot_date = s.snapshot_date)),
  ${lit(newOnly.join(','))}, ${lit(`${fx.name} · rows only the new function writes: ${newOnly.length ? `${newOnly.length} pool main(s) whose own rows are empty` : 'none'}`)});`)
  }

  // ---- history guard ------------------------------------------------------------------------------------------------
  const guardFx = sharedFixtures.find((f) => f.name === 'sunday-light-day')
  if (!guardFx) throw new Error('gen-tap: fixture sunday-light-day is required (history guard row)')
  const guardDet = info.get(guardFx.name).detUuid.get('sun')
  assertion(`select throws_ok($$ select public.compute_demand_snapshot(${PHT_TODAY} - 1) $$, '22023', null, 'history guard refuses yesterday PHT');`)
  // (upsert, so that a broken guard shows up as failed assertions below rather than as a unique-violation abort)
  emit(`insert into public.demand_snapshots (detachment_id, snapshot_date, on_duty_count) values (${lit(guardDet)}, ${PHT_TODAY} - 1, 99)
  on conflict (detachment_id, snapshot_date) do update set on_duty_count = 99;`)
  assertion(`select throws_ok($$ select public.compute_demand_snapshot(${PHT_TODAY} - 1) $$, '22023', null, 'history guard still refuses yesterday with a stored yesterday row');`)
  assertion(`select is((select on_duty_count from public.demand_snapshots where detachment_id = ${lit(guardDet)} and snapshot_date = ${PHT_TODAY} - 1), 99, 'an existing yesterday row is unchanged');`)
  assertion(`select lives_ok($$ select public.compute_demand_snapshot(${PHT_TODAY}) $$, 'today PHT is allowed');`)

  // ---- C10c: stored history is never re-derived -----------------------------------------------------------------------
  for (const name of C10C_FIXTURES) {
    const fx = sharedFixtures.find((f) => f.name === name)
    if (!fx) throw new Error(`gen-tap: fixture ${name} is required (stored-history check)`)
    const [mainKey, e] = Object.entries(fx.expect)[0]
    const { detUuid } = info.get(name)
    const main = detUuid.get(mainKey)
    const D = dateOf(name)
    const tbl = `fx_c10c_${name.replace(/[^a-z0-9]/g, '_')}`
    const lines = [
      { req: 'increase', post: 'permanent', ds: Array(7).fill(C10C_EXTRA_REGULAR), ns: Array(7).fill(0) },
      { req: 'increase', post: 'temporary', ds: Array(7).fill(C10C_EXTRA_TEMP), ns: Array(7).fill(0) },
    ]
    emit(`
-- ---- stored history is never re-derived: ${name} ----
create temp table ${tbl} on commit drop as
  select pool_reg_ds, pool_reg_ns, pool_aug_ds, pool_aug_ns from public.demand_snapshots where detachment_id = ${lit(main)} and snapshot_date = ${D};
insert into public.idof_entries (${IDOF_COLUMNS}) values
${lines.map((l, i) => idofValuesRow(uuidFor(name, `c10c:${i}`), main, l, name)).join(',\n')};`)
    assertion(`select results_eq(
  $q$ select pool_reg_ds, pool_reg_ns, pool_aug_ds, pool_aug_ns from public.demand_snapshots where detachment_id = ${lit(main)} and snapshot_date = ${D} $q$,
  $q$ select pool_reg_ds, pool_reg_ns, pool_aug_ds, pool_aug_ns from ${tbl} $q$,
  ${lit(`${name} · stored pool_reg_*/pool_aug_* are unchanged after the IDOF lines changed (no recompute)`)});`)
    assertion(`select is((select pool_reg_ds + pool_reg_ns + pool_aug_ds + pool_aug_ns from public.demand_snapshots where detachment_id = ${lit(main)} and snapshot_date = ${D}), ${e.neededToday},
  ${lit(`${name} · the stored pool figures still sum to the stored needed-today`)});`)
    emit(`do $$ begin perform public.compute_demand_snapshot(${D}); end $$;`)
    assertion(`select is((select concat_ws('|', pool_reg_ds, pool_aug_ds) from public.demand_snapshots where detachment_id = ${lit(main)} and snapshot_date = ${D}),
  ${lit(`${e.regDs + C10C_EXTRA_REGULAR}|${C10C_EXTRA_TEMP}`)}, ${lit(`${name} · an explicit recompute DOES pick the new lines up (so the unchanged check above is not vacuous)`)});`)
  }

  // ---- mid-day link: a detachment linked as a sub loses its same-day pool columns on recompute -------------------------
  const linkFx = sharedFixtures.find((f) => f.name === 'cybergate-two-adhoc')
  if (!linkFx) throw new Error('gen-tap: fixture cybergate-two-adhoc is required (mid-day link date)')
  const L = 'midday-link'
  const P = uuidFor(L, 'det:P')
  const Q = uuidFor(L, 'det:Q')
  const linkClient = uuidFor(L, 'client')
  const linkDate = dateOf(linkFx.name)
  const twoPosts = { req: 'increase', post: 'permanent', ds: Array(7).fill(2), ns: Array(7).fill(0) }
  emit(`
-- ---- mid-day link ----
insert into public.clients (id, name) values (${lit(linkClient)}, 'pgtap-subdet midday-link client');
insert into public.detachments (id, name, area, city, client_id, start_date, status, reliever_ratio) values
  (${lit(P)}, 'pgtap-subdet midday-link P', 'NCR', 'Pgtap City', ${lit(linkClient)}, '2025-01-01', 'operational', '4:1'),
  (${lit(Q)}, 'pgtap-subdet midday-link Q', 'NCR', 'Pgtap City', ${lit(linkClient)}, '2025-01-01', 'operational', '4:1');
insert into public.idof_entries (${IDOF_COLUMNS}) values
${idofValuesRow(uuidFor(L, 'idof:P'), P, twoPosts, linkFx.name)},
${idofValuesRow(uuidFor(L, 'idof:Q'), Q, twoPosts, linkFx.name)};
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name) values
  (${lit(uuidFor(L, 'emp:P1'))}, 'guard', 'on_duty', ${lit(P)}, 'pgtap', 'midday-P1'),
  (${lit(uuidFor(L, 'emp:P2'))}, 'guard', 'on_duty', ${lit(P)}, 'pgtap', 'midday-P2'),
  (${lit(uuidFor(L, 'emp:Q1'))}, 'guard', 'on_duty', ${lit(Q)}, 'pgtap', 'midday-Q1'),
  (${lit(uuidFor(L, 'emp:Q2'))}, 'guard', 'on_duty', ${lit(Q)}, 'pgtap', 'midday-Q2');
do $$ begin perform public.compute_demand_snapshot(${linkDate}); end $$;`)
  assertion(`select is((select concat_ws('|', (pool_detachment_id = detachment_id)::text, pool_on_duty, pool_member_count) from public.demand_snapshots where detachment_id = ${lit(Q)} and snapshot_date = ${linkDate}),
  'true|2|1', 'mid-day link · unlinked Q is its own pool before the link');`)
  emit(`update public.detachments set parent_detachment_id = ${lit(P)} where id = ${lit(Q)};
do $$ begin perform public.compute_demand_snapshot(${linkDate}); end $$;`)
  assertion(`select is((select concat_ws('|', (pool_detachment_id = ${lit(P)})::text, (pool_on_duty is null)::text, (pool_reg_ds is null)::text) from public.demand_snapshots where detachment_id = ${lit(Q)} and snapshot_date = ${linkDate}),
  'true|true|true', 'mid-day link · after Q becomes a sub, a recompute stamps P and clears Q''s same-day pool figures');`)
  assertion(`select is((select concat_ws('|', pool_on_duty, pool_member_count) from public.demand_snapshots where detachment_id = ${lit(P)} and snapshot_date = ${linkDate}),
  '4|2', 'mid-day link · P now pools both detachments (on duty 4, 2 members)');`)

  // ---- unlink: an empty main that was only active through its pool must not keep a stale stamped row (R1-B1) --------------
  // M has no staff and no IDOF of its own, so it is in active_dets ONLY through its populated sub S. After S is unlinked M drops out of
  // active_dets while its stamped row for the date survives the upsert; that row is still read as a pool, and S now counts on its own
  // => the same guards twice. The recompute deletes STAMPED rows for the date that fall outside active_dets. LEGACY rows (no stamp) are
  // never deleted. Y is an inactive detachment holding a stamped row (what an empty sub leaves behind once linked); X holds a legacy row.
  const U = 'unlink'
  const UM = uuidFor(U, 'det:M')
  const US = uuidFor(U, 'det:S')
  const UX = uuidFor(U, 'det:X')
  const UY = uuidFor(U, 'det:Y')
  const unlinkClient = uuidFor(U, 'client')
  emit(`
-- ---- unlink after pooling ----
insert into public.clients (id, name) values (${lit(unlinkClient)}, 'pgtap-subdet unlink client');
insert into public.detachments (id, name, area, city, client_id, start_date, status, reliever_ratio, parent_detachment_id) values
  (${lit(UM)}, 'pgtap-subdet unlink M', 'NCR', 'Pgtap City', ${lit(unlinkClient)}, '2025-01-01', 'operational', '4:1', null),
  (${lit(UX)}, 'pgtap-subdet unlink X', 'NCR', 'Pgtap City', ${lit(unlinkClient)}, '2025-01-01', 'operational', '4:1', null),
  (${lit(UY)}, 'pgtap-subdet unlink Y', 'NCR', 'Pgtap City', ${lit(unlinkClient)}, '2025-01-01', 'operational', '4:1', null),
  (${lit(US)}, 'pgtap-subdet unlink S', 'NCR', 'Pgtap City', ${lit(unlinkClient)}, '2025-01-01', 'operational', '4:1', ${lit(UM)});
insert into public.idof_entries (${IDOF_COLUMNS}) values
${idofValuesRow(uuidFor(U, 'idof:S'), US, twoPosts, linkFx.name)};
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name) values
  (${lit(uuidFor(U, 'emp:S1'))}, 'guard', 'on_duty', ${lit(US)}, 'pgtap', 'unlink-S1'),
  (${lit(uuidFor(U, 'emp:S2'))}, 'guard', 'on_duty', ${lit(US)}, 'pgtap', 'unlink-S2'),
  (${lit(uuidFor(U, 'emp:S3'))}, 'guard', 'on_duty', ${lit(US)}, 'pgtap', 'unlink-S3');
insert into public.demand_snapshots (detachment_id, snapshot_date, on_duty_count) values (${lit(UX)}, ${linkDate}, 99);
insert into public.demand_snapshots (detachment_id, snapshot_date, on_duty_count, pool_detachment_id, pool_on_duty) values (${lit(UY)}, ${linkDate}, 0, ${lit(UY)}, 0);
do $$ begin perform public.compute_demand_snapshot(${linkDate}); end $$;`)
  assertion(`select is((select concat_ws('|', (pool_detachment_id = detachment_id)::text, pool_on_duty, pool_member_count) from public.demand_snapshots where detachment_id = ${lit(UM)} and snapshot_date = ${linkDate}),
  'true|3|2', 'unlink · while linked, the empty main M carries the pool (on duty 3, 2 members)');`)
  assertion(`select is((select concat_ws('|', pool_detachment_id, (pool_on_duty is null)::text) from public.demand_snapshots where detachment_id = ${lit(US)} and snapshot_date = ${linkDate}),
  ${lit(`${UM}|true`)}, 'unlink · while linked, the sub S is stamped with M and carries no pool figures');`)
  assertion(`select is((select count(*)::int from public.demand_snapshots where detachment_id = ${lit(UY)} and snapshot_date = ${linkDate}), 0,
  'unlink · a STAMPED row for a detachment outside active_dets is cleared by the recompute');`)
  assertion(`select is((select on_duty_count from public.demand_snapshots where detachment_id = ${lit(UX)} and snapshot_date = ${linkDate}), 99,
  'unlink · a LEGACY (unstamped) row for a detachment outside active_dets is left alone');`)
  emit(`update public.detachments set parent_detachment_id = null where id = ${lit(US)};
do $$ begin perform public.compute_demand_snapshot(${linkDate}); end $$;`)
  assertion(`select is((select count(*)::int from public.demand_snapshots where detachment_id = ${lit(UM)} and snapshot_date = ${linkDate}), 0,
  'unlink · after S is unlinked, the empty former main M has no stamped pool row left');`)
  assertion(`select is((select concat_ws('|', (pool_detachment_id = detachment_id)::text, pool_on_duty, pool_member_count) from public.demand_snapshots where detachment_id = ${lit(US)} and snapshot_date = ${linkDate}),
  'true|3|1', 'unlink · S carries its own pool figures (on duty 3, 1 member)');`)
  assertion(`select is((select coalesce(sum(pool_on_duty), 0)::int from public.demand_snapshots where detachment_id in (${lit(UM)}, ${lit(US)}) and snapshot_date = ${linkDate}), 3,
  'unlink · nothing is double-counted: the 3 guards of the former pool appear in exactly one row');`)
  assertion(`select is((select on_duty_count from public.demand_snapshots where detachment_id = ${lit(UX)} and snapshot_date = ${linkDate}), 99,
  'unlink · the legacy row is still there after the second recompute');`)

  // ---- unlink after a SAVED-COUNT-only pool (Codex P1-4): the empty main is active only through its saved-count sub ----------------------
  // empty-main-saved-sub: the main has no staff, IDOF or saved count; the sub has a saved count only. The main's stamped row exists while linked
  // (asserted with the shared fixtures above). After the sub is unlinked the main leaves active_dets (a live detachment that is not active), so the
  // recompute deletes its stamped row, and the sub carries its own pool through its own stand-in.
  const scFx = sharedFixtures.find((f) => f.name === 'empty-main-saved-sub')
  if (!scFx) throw new Error('gen-tap: fixture empty-main-saved-sub is required (saved-count unlink check)')
  const scMain = info.get(scFx.name).detUuid.get(Object.keys(scFx.expect)[0])
  const scSub = info.get(scFx.name).detUuid.get(scFx.subsStamped[0])
  const scDate = dateOf(scFx.name)
  emit(`
-- ---- unlink after a saved-count-only pool ----
update public.detachments set parent_detachment_id = null where id = ${lit(scSub)};
do $$ begin perform public.compute_demand_snapshot(${scDate}); end $$;`)
  assertion(`select is((select count(*)::int from public.demand_snapshots where detachment_id = ${lit(scMain)} and snapshot_date = ${scDate}), 0,
  'saved-count unlink · after the sub is unlinked, the empty former main (active only through its saved-count sub) has no stamped pool row left');`)
  assertion(`select is((select concat_ws('|', (pool_detachment_id = detachment_id)::text, pool_reg_ds, pool_member_count) from public.demand_snapshots where detachment_id = ${lit(scSub)} and snapshot_date = ${scDate}),
  'true|2|1', 'saved-count unlink · the unlinked sub carries its own pool through its own stand-in (reg DS 2, 1 member)');`)

  // ---- empty live sub (#3418): pool_member_ids lists EVERY live member, the set pool_member_count counts ----------------------
  // M is a main with IDOF + a guard, S a sub with IDOF + a guard, E a live sub with no IDOF line, no employee and no saved count: the pool counts 3 live members,
  // but only M and S are in active_dets, so only they get a row. Before the list, the reader compared the count (3) with 1 + the sub rows it found (2) and hid the
  // split of the whole pool every day. The list must name all three (sorted, so its length is the count), E must have no row (it reads as 0 posts), and only the
  // main row carries the list.
  const EMP = 'empty-live-sub'
  const EM = uuidFor(EMP, 'det:M')
  const ES = uuidFor(EMP, 'det:S')
  const EE = uuidFor(EMP, 'det:E')
  const emptySubClient = uuidFor(EMP, 'client')
  emit(`
-- ---- empty live sub ----
insert into public.clients (id, name) values (${lit(emptySubClient)}, 'pgtap-subdet empty-live-sub client');
insert into public.detachments (id, name, area, city, client_id, start_date, status, reliever_ratio, parent_detachment_id) values
  (${lit(EM)}, 'pgtap-subdet empty-live-sub M', 'NCR', 'Pgtap City', ${lit(emptySubClient)}, '2025-01-01', 'operational', '4:1', null);
insert into public.detachments (id, name, area, city, client_id, start_date, status, reliever_ratio, parent_detachment_id) values
  (${lit(ES)}, 'pgtap-subdet empty-live-sub S', 'NCR', 'Pgtap City', ${lit(emptySubClient)}, '2025-01-01', 'operational', '4:1', ${lit(EM)}),
  (${lit(EE)}, 'pgtap-subdet empty-live-sub E', 'NCR', 'Pgtap City', ${lit(emptySubClient)}, '2025-01-01', 'operational', '4:1', ${lit(EM)});
insert into public.idof_entries (${IDOF_COLUMNS}) values
${idofValuesRow(uuidFor(EMP, 'idof:M'), EM, twoPosts, linkFx.name)},
${idofValuesRow(uuidFor(EMP, 'idof:S'), ES, twoPosts, linkFx.name)};
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name) values
  (${lit(uuidFor(EMP, 'emp:M1'))}, 'guard', 'on_duty', ${lit(EM)}, 'pgtap', 'emptysub-M1'),
  (${lit(uuidFor(EMP, 'emp:S1'))}, 'guard', 'on_duty', ${lit(ES)}, 'pgtap', 'emptysub-S1');
do $$ begin perform public.compute_demand_snapshot(${linkDate}); end $$;`)
  const emptySubIds = [EM, ES, EE].sort()
  assertion(`select is((select pool_member_ids from public.demand_snapshots where detachment_id = ${lit(EM)} and snapshot_date = ${linkDate}),
  array[${emptySubIds.map(lit).join(', ')}]::uuid[], 'empty live sub (#3418) · the main row lists every live member (M, S and the empty live sub E, sorted)');`)
  assertion(`select is((select pool_member_count from public.demand_snapshots where detachment_id = ${lit(EM)} and snapshot_date = ${linkDate}), 3,
  'empty live sub (#3418) · pool_member_count keeps its meaning (every live member: M, S and E)');`)
  assertion(`select is((select cardinality(pool_member_ids) = pool_member_count from public.demand_snapshots where detachment_id = ${lit(EM)} and snapshot_date = ${linkDate}), true,
  'empty live sub (#3418) · the list length equals pool_member_count');`)
  assertion(`select is((select count(*)::int from public.demand_snapshots where detachment_id = ${lit(EE)} and snapshot_date = ${linkDate}), 0,
  'empty live sub (#3418) · the empty live sub E is in the list but has no row (it reads as 0 posts)');`)
  assertion(`select is((select pool_member_ids is null from public.demand_snapshots where detachment_id = ${lit(ES)} and snapshot_date = ${linkDate}), true,
  'empty live sub (#3418) · only a pool MAIN row carries the list: the sub row has none');`)
  emit(`update public.detachments set parent_detachment_id = null where id = ${lit(ES)};
do $$ begin perform public.compute_demand_snapshot(${linkDate}); end $$;`)
  assertion(`select is((select pool_member_ids from public.demand_snapshots where detachment_id = ${lit(EM)} and snapshot_date = ${linkDate}), array[${[EM, EE].sort().map(lit).join(', ')}]::uuid[],
  'empty live sub (#3418) · a recompute after S is unlinked rewrites the list on conflict: M and the empty live sub E (still its child)');`)
  assertion(`select is((select pool_member_ids from public.demand_snapshots where detachment_id = ${lit(ES)} and snapshot_date = ${linkDate}), array[${lit(ES)}]::uuid[],
  'empty live sub (#3418) · S, now its own pool main, carries a list of its own');`)

  // ---- terminated mid-day: the stamped row of a detachment that is no longer live SURVIVES (final review) --------------------
  // T is stamped by a first recompute, then terminated today, and a second detachment E is terminated with last day yesterday (the termination
  // guard requires a date with the status), then the recompute runs again. Both fall out of live_dets, hence out of active_dets, but the old writer always left their same-day rows and the Demand
  // chart / compute_deployment_stats read them, so the cleanup (live-but-inactive only) must not touch them.
  const T = 'terminated'
  const TT = uuidFor(T, 'det:T')
  const TE = uuidFor(T, 'det:E')
  const termClient = uuidFor(T, 'client')
  emit(`
-- ---- terminated after stamping ----
insert into public.clients (id, name) values (${lit(termClient)}, 'pgtap-subdet terminated client');
insert into public.detachments (id, name, area, city, client_id, start_date, status, reliever_ratio) values
  (${lit(TT)}, 'pgtap-subdet terminated T', 'NCR', 'Pgtap City', ${lit(termClient)}, '2025-01-01', 'operational', '4:1'),
  (${lit(TE)}, 'pgtap-subdet terminated E', 'NCR', 'Pgtap City', ${lit(termClient)}, '2025-01-01', 'operational', '4:1');
insert into public.idof_entries (${IDOF_COLUMNS}) values
${idofValuesRow(uuidFor(T, 'idof:T'), TT, twoPosts, linkFx.name)},
${idofValuesRow(uuidFor(T, 'idof:E'), TE, twoPosts, linkFx.name)};
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name) values
  (${lit(uuidFor(T, 'emp:T1'))}, 'guard', 'on_duty', ${lit(TT)}, 'pgtap', 'term-T1'),
  (${lit(uuidFor(T, 'emp:E1'))}, 'guard', 'on_duty', ${lit(TE)}, 'pgtap', 'term-E1');
do $$ begin perform public.compute_demand_snapshot(${linkDate}); end $$;`)
  assertion(`select is((select concat_ws('|', (pool_detachment_id = detachment_id)::text, pool_on_duty, on_duty_count) from public.demand_snapshots where detachment_id = ${lit(TT)} and snapshot_date = ${linkDate}),
  'true|1|1', 'terminated · before termination, T has its stamped row for the date');`)
  emit(`update public.detachments set status = 'terminated', end_date = public.detachment_today_pht() where id = ${lit(TT)};
update public.detachments set status = 'terminated', end_date = public.detachment_today_pht() - 1 where id = ${lit(TE)};
create temp table pgtap_term_before as
  select detachment_id, to_jsonb(s) - 'computed_at' as row_json from public.demand_snapshots s
   where detachment_id in (${lit(TT)}, ${lit(TE)}) and snapshot_date = ${linkDate};
do $$ begin perform public.compute_demand_snapshot(${linkDate}); end $$;`)
  assertion(`select is((select count(*)::int from public.demand_snapshots where detachment_id = ${lit(TT)} and snapshot_date = ${linkDate}), 1,
  'terminated · a detachment terminated after it was stamped keeps its same-day row through the recompute');`)
  assertion(`select is((select count(*)::int from public.demand_snapshots where detachment_id = ${lit(TE)} and snapshot_date = ${linkDate}), 1,
  'terminated · a detachment whose last day was yesterday keeps its same-day row through the recompute');`)
  assertion(`select is((select count(*)::int from pgtap_term_before b join public.demand_snapshots s on s.detachment_id = b.detachment_id and s.snapshot_date = ${linkDate} and to_jsonb(s) - 'computed_at' = b.row_json), 2,
  'terminated · both surviving rows are unchanged (the recompute does not touch a detachment that is no longer live)');`)

  // ---- terminated multi-member pool rows are UN-POOLED, not kept stamped and not deleted (R3-B1) ------------------------------------
  // A stamped row that belonged to a MULTI-member pool (a former main, or a sub pooled into a main) and whose detachment is no longer live keeps
  // its same-day row (the old writer left it) but must stop reading as a pool: otherwise the guards it pooled are counted again by the detachment
  // that now counts them on its own. The recompute sets every pool_* column of that row to NULL, so it reads as a LEGACY row whose legacy columns
  // are untouched. Both cases below compare the legacy columns before and after (to_jsonb minus the pool_* keys and computed_at).
  const POOL_KEYS = ['pool_detachment_id', 'pool_on_duty', 'pool_incoming', 'pool_reg_ds', 'pool_reg_ns', 'pool_aug_ds', 'pool_aug_ns',
    'pool_week_peak_ds', 'pool_week_peak_ns', 'pool_week_red', 'pool_today_red', 'pool_k', 'pool_reliever_demand_frac', 'pool_member_count', 'pool_member_ids']
  const legacyJson = `to_jsonb(s) - 'computed_at' - array[${POOL_KEYS.map(lit).join(', ')}]`
  const anyPoolCol = POOL_KEYS.map((c) => `${c} is not null`).join(' or ')
  const statAt = (metric, d) => `(select value::text from public.deployment_stat_daily where day = ${d} and metric_key = ${lit(metric)} and dim = 'prov_pililia' and source = 'app')`

  // (1) former main: M (posts only, no staff) is pooled with S (own posts, 3 guards); S is unlinked, M terminated, the date recomputed.
  // The stats group is its own (area Luzon, city Pililia -> prov_pililia), so the deployment-stats figure below is this pool alone.
  // Linked: one pool, posts 8 + 4 = 12, 3 on duty -> 12/4 = 3.00 (4:1).
  // After: M's un-pooled legacy row says 8/4 = 2.00 (6:1 1.33; nothing on duty), S alone says 4/4 - 0 = 1.00 (6:1 0.67) => 3.00 and 2.00.
  // A stale M row that still read as a pool would add the pool's 3.00 / 2.00 to S's 1.00 / 0.67 => 4.00 and 2.67 (S's posts and guards twice).
  const F = 'former-main'
  const FM = uuidFor(F, 'det:M')
  const FS = uuidFor(F, 'det:S')
  const formerClient = uuidFor(F, 'client')
  emit(`
-- ---- terminated former main ----
insert into public.clients (id, name) values (${lit(formerClient)}, 'pgtap-subdet former-main client');
insert into public.detachments (id, name, area, city, client_id, start_date, status, reliever_ratio, parent_detachment_id) values
  (${lit(FM)}, 'pgtap-subdet former-main M', 'Luzon', 'Pililia', ${lit(formerClient)}, '2025-01-01', 'operational', '4:1', null);
insert into public.detachments (id, name, area, city, client_id, start_date, status, reliever_ratio, parent_detachment_id) values
  (${lit(FS)}, 'pgtap-subdet former-main S', 'Luzon', 'Pililia', ${lit(formerClient)}, '2025-01-01', 'operational', '4:1', ${lit(FM)});
insert into public.idof_entries (${IDOF_COLUMNS}) values
${idofValuesRow(uuidFor(F, 'idof:M'), FM, { ...twoPosts, ds: Array(7).fill(8) }, linkFx.name)},
${idofValuesRow(uuidFor(F, 'idof:S'), FS, { ...twoPosts, ds: Array(7).fill(4) }, linkFx.name)};
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name) values
  (${lit(uuidFor(F, 'emp:S1'))}, 'guard', 'on_duty', ${lit(FS)}, 'pgtap', 'former-S1'),
  (${lit(uuidFor(F, 'emp:S2'))}, 'guard', 'on_duty', ${lit(FS)}, 'pgtap', 'former-S2'),
  (${lit(uuidFor(F, 'emp:S3'))}, 'guard', 'on_duty', ${lit(FS)}, 'pgtap', 'former-S3');
do $$ begin perform public.compute_demand_snapshot(${linkDate}); perform public.compute_deployment_stats(${linkDate}); end $$;`)
  assertion(`select is((select concat_ws('|', (pool_detachment_id = detachment_id)::text, pool_on_duty, pool_member_count) from public.demand_snapshots where detachment_id = ${lit(FM)} and snapshot_date = ${linkDate}),
  'true|3|2', 'former main · while linked, M carries the pool (on duty 3, 2 members)');`)
  assertion(`select is(${statAt('lacking_relievers_4_1', linkDate)}, '3.00', 'former main · while linked, the pool counts once: 12 posts / 4 - 0 spare = 3.00');`)
  emit(`create temp table pgtap_former_before as
  select ${legacyJson} as row_json from public.demand_snapshots s
   where detachment_id = ${lit(FM)} and snapshot_date = ${linkDate};
update public.detachments set parent_detachment_id = null where id = ${lit(FS)};
update public.detachments set status = 'terminated', end_date = public.detachment_today_pht() where id = ${lit(FM)};
do $$ begin perform public.compute_demand_snapshot(${linkDate}); perform public.compute_deployment_stats(${linkDate}); end $$;`)
  assertion(`select is((select count(*)::int from public.demand_snapshots where detachment_id = ${lit(FM)} and snapshot_date = ${linkDate}), 1,
  'former main · the terminated former main keeps its same-day row (the old writer left it)');`)
  assertion(`select is((select count(*)::int from public.demand_snapshots where detachment_id = ${lit(FM)} and snapshot_date = ${linkDate} and (${anyPoolCol})), 0,
  'former main · that row is un-pooled: every pool_* column is NULL, so it reads as a legacy row');`)
  assertion(`select is((select count(*)::int from pgtap_former_before b join public.demand_snapshots s on s.detachment_id = ${lit(FM)} and s.snapshot_date = ${linkDate} and ${legacyJson} = b.row_json), 1,
  'former main · un-pooling leaves every legacy column of the row exactly as it was');`)
  assertion(`select is((select concat_ws('|', (pool_detachment_id = detachment_id)::text, pool_on_duty, pool_member_count) from public.demand_snapshots where detachment_id = ${lit(FS)} and snapshot_date = ${linkDate}),
  'true|3|1', 'former main · the unlinked S stands alone with its 3 guards (on duty 3, 1 member)');`)
  assertion(`select is(${statAt('lacking_relievers_4_1', linkDate)}, '3.00',
  'former main · deployment stats count the former pool once at 4:1: M legacy 2.00 + S 1.00 (a stale pooled M row would give 4.00)');`)
  assertion(`select is(${statAt('lacking_relievers_6_1', linkDate)}, '2.00',
  'former main · deployment stats count the former pool once at 6:1: M legacy 1.33 + S 0.67 (a stale pooled M row would give 2.67)');`)

  // (2) terminated sub: S2 is linked to a live main M2, stamped, then terminated today while still linked. Its stamped sub row is un-pooled
  // (kept, pool_* NULL), and M2's recomputed pool no longer includes S2's two guards.
  const G = 'term-sub'
  const GM = uuidFor(G, 'det:M')
  const GS = uuidFor(G, 'det:S')
  const gClient = uuidFor(G, 'client')
  emit(`
-- ---- terminated sub linked to a live main ----
insert into public.clients (id, name) values (${lit(gClient)}, 'pgtap-subdet term-sub client');
insert into public.detachments (id, name, area, city, client_id, start_date, status, reliever_ratio, parent_detachment_id) values
  (${lit(GM)}, 'pgtap-subdet term-sub M', 'NCR', 'Pgtap City', ${lit(gClient)}, '2025-01-01', 'operational', '4:1', null);
insert into public.detachments (id, name, area, city, client_id, start_date, status, reliever_ratio, parent_detachment_id) values
  (${lit(GS)}, 'pgtap-subdet term-sub S', 'NCR', 'Pgtap City', ${lit(gClient)}, '2025-01-01', 'operational', '4:1', ${lit(GM)});
insert into public.idof_entries (${IDOF_COLUMNS}) values
${idofValuesRow(uuidFor(G, 'idof:M'), GM, twoPosts, linkFx.name)},
${idofValuesRow(uuidFor(G, 'idof:S'), GS, twoPosts, linkFx.name)};
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name) values
  (${lit(uuidFor(G, 'emp:M1'))}, 'guard', 'on_duty', ${lit(GM)}, 'pgtap', 'tsub-M1'),
  (${lit(uuidFor(G, 'emp:M2'))}, 'guard', 'on_duty', ${lit(GM)}, 'pgtap', 'tsub-M2'),
  (${lit(uuidFor(G, 'emp:S1'))}, 'guard', 'on_duty', ${lit(GS)}, 'pgtap', 'tsub-S1'),
  (${lit(uuidFor(G, 'emp:S2'))}, 'guard', 'on_duty', ${lit(GS)}, 'pgtap', 'tsub-S2');
do $$ begin perform public.compute_demand_snapshot(${linkDate}); end $$;`)
  assertion(`select is((select concat_ws('|', (pool_detachment_id = detachment_id)::text, pool_on_duty, pool_member_count) from public.demand_snapshots where detachment_id = ${lit(GM)} and snapshot_date = ${linkDate}),
  'true|4|2', 'terminated sub · while linked, M carries the pool (on duty 4, 2 members)');`)
  assertion(`select is((select pool_detachment_id::text from public.demand_snapshots where detachment_id = ${lit(GS)} and snapshot_date = ${linkDate}), ${lit(GM)},
  'terminated sub · while linked, S has a stamped sub row');`)
  emit(`create temp table pgtap_tsub_before as
  select ${legacyJson} as row_json from public.demand_snapshots s
   where detachment_id = ${lit(GS)} and snapshot_date = ${linkDate};
update public.detachments set status = 'terminated', end_date = public.detachment_today_pht() where id = ${lit(GS)};
do $$ begin perform public.compute_demand_snapshot(${linkDate}); end $$;`)
  assertion(`select is((select count(*)::int from public.demand_snapshots where detachment_id = ${lit(GS)} and snapshot_date = ${linkDate}), 1,
  'terminated sub · the terminated sub keeps its same-day row');`)
  assertion(`select is((select count(*)::int from public.demand_snapshots where detachment_id = ${lit(GS)} and snapshot_date = ${linkDate} and (${anyPoolCol})), 0,
  'terminated sub · that row is un-pooled: every pool_* column is NULL (it no longer points at M)');`)
  assertion(`select is((select count(*)::int from pgtap_tsub_before b join public.demand_snapshots s on s.detachment_id = ${lit(GS)} and s.snapshot_date = ${linkDate} and ${legacyJson} = b.row_json), 1,
  'terminated sub · un-pooling leaves every legacy column of the row exactly as it was');`)
  assertion(`select is((select concat_ws('|', (pool_detachment_id = detachment_id)::text, pool_on_duty, pool_member_count) from public.demand_snapshots where detachment_id = ${lit(GM)} and snapshot_date = ${linkDate}),
  'true|2|1', 'terminated sub · M recomputes as its own pool without S''s guards (on duty 2, 1 member)');`)
  emit(`do $$ begin perform public.compute_demand_snapshot(${linkDate}); end $$;`)
  assertion(`select is((select count(*)::int from pgtap_tsub_before b join public.demand_snapshots s on s.detachment_id = ${lit(GS)} and s.snapshot_date = ${linkDate} and ${legacyJson} = b.row_json), 1,
  'terminated sub · a further recompute leaves the un-pooled row alone (idempotent)');`)

  // ---- pool_k mirrors lib/demand/relievers.ts parseRelieverRatio (/^\\s*(\\d+)\\s*:/, n > 0); legacy k is untouched ----
  // detachments.reliever_ratio is CHECKed to 4:1 / 5:1 / 6:1 today, so the CHECK is dropped inside this rolled-back transaction to prove
  // the pool columns would still be safe if it were ever relaxed. ('abc' is left out on purpose: the LEGACY split_part(...)::numeric cast
  // would raise on it before any pool column existed, which this change must not touch.)
  const K = 'k-parse'
  const kCases = [
    ['0:1', 'null|0.0000'], ['00:1', 'null|0.0000'], ['4.5:1', 'null|0.0000'], ['-4:1', 'null|0.0000'], ['', 'null|0.0000'],
    [' 6 :1', '6|0.6667'], ['04:1', '4|1.0000'], ['4:2', '4|1.0000'],
  ]
  const kClient = uuidFor(K, 'client')
  emit(`
-- ---- pool_k parse parity ----
set constraints all immediate;
alter table public.detachments drop constraint detachments_reliever_ratio_check;
insert into public.clients (id, name) values (${lit(kClient)}, 'pgtap-subdet k-parse client');
insert into public.detachments (id, name, area, city, client_id, start_date, status, reliever_ratio) values
${kCases.map(([ratio], i) => `  (${lit(uuidFor(K, `det:${i}`))}, ${lit(`pgtap-subdet k-parse ${i}`)}, 'NCR', 'Pgtap City', ${lit(kClient)}, '2025-01-01', 'operational', ${lit(ratio)})`).join(',\n')};
insert into public.idof_entries (${IDOF_COLUMNS}) values
${kCases.map((_, i) => idofValuesRow(uuidFor(K, `idof:${i}`), uuidFor(K, `det:${i}`), { req: 'increase', post: 'permanent', ds: Array(7).fill(4), ns: Array(7).fill(0) }, linkFx.name)).join(',\n')};
do $$ begin perform public.compute_demand_snapshot(${linkDate}); end $$;`)
  kCases.forEach(([ratio, expected], i) => {
    assertion(`select is((select concat_ws('|', coalesce(pool_k::text, 'null'), round(pool_reliever_demand_frac, 4)) from public.demand_snapshots where detachment_id = ${lit(uuidFor(K, `det:${i}`))} and snapshot_date = ${linkDate}),
  ${lit(expected)}, ${lit(`pool_k parse · ratio '${ratio}' gives ${expected.startsWith('null') ? 'pool_k NULL and demand 0' : 'the parseRelieverRatio K'}`)});`)
  })
  assertion(`select is((select round(required_relievers_count, 4)::text from public.demand_snapshots where detachment_id = ${lit(uuidFor(K, `det:${kCases.findIndex(([r]) => r === '4.5:1')}`))} and snapshot_date = ${linkDate}),
  '0.8889', 'pool_k parse · the LEGACY k expression is untouched (ratio 4.5:1 still gives required_relievers_count 4 / 4.5)');`)

  return `-- GENERATED by scripts/sub-detachments/gen-tap.mjs from lib/demand/__fixtures__/pool-fixtures.json — do not edit. Regenerate: node scripts/sub-detachments/gen-tap.mjs
-- Proof that compute_demand_snapshot (supabase/migrations/20261222100200_saved_count_standin_sql.sql: the 20261012120100_sub_detachments_snapshot.sql
-- body plus the saved-count stand-in of the per-store guard-count rule) writes the same per-pool figures as the
-- TypeScript core (lib/demand/pool-inputs.ts, lib/demand/relievers.ts) for every shared fixture, that its LEGACY columns still equal what the OLD
-- function produced (the old body is sliced from ${LEGACY_MIGRATION} and run on the new schema), that past dates are refused,
-- and that a stored snapshot is never re-derived. Synthetic data only (.invalid addresses, deterministic uuids); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(${planned});

${body.join('\n')}

select * from finish();
rollback;
`
}

// ---- deployment stats: legacy-day parity, pooled numerator, rollback keeps pooled history ---------------------------------

/** Removes the rollback runbook's two OUTER transaction lines (the test supplies its own transaction and rolls it back).
 *  Exactly one BEGIN; and one COMMIT; line must exist: a stray extra one would be silently swallowed by the global replace. */
export function stripOuterTransaction(rollbackSql) {
  const begins = rollbackSql.match(/^BEGIN;\s*$/gim) ?? []
  const commits = rollbackSql.match(/^COMMIT;\s*$/gim) ?? []
  if (begins.length !== 1 || commits.length !== 1) {
    throw new Error(`gen-tap: the rollback file must have exactly one outer BEGIN; and one COMMIT; line (found ${begins.length} and ${commits.length})`)
  }
  return rollbackSql.replace(/^(BEGIN|COMMIT);\s*$/gim, '')
}

/** Everything that can hide a transaction keyword from (or fake one for) a text scan, in ONE left-to-right pass so that whichever starts first wins:
 *  a -- line comment, a block comment, a single-quoted string, a quoted identifier, or a dollar-quoted body (the restored function's own plpgsql
 *  BEGIN / END; live inside one). A \`$$\` inside a comment therefore cannot open a "body" that swallows a later COMMIT, and an apostrophe inside a
 *  comment or a body cannot open a "string". */
const TX_NOISE = /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"|\$([A-Za-z_]*)\$[\s\S]*?\$\1\$/g
/** A transaction-control statement at the START of a statement (start of text, or right after a \`;\`): BEGIN / START TRANSACTION with any options, or
 *  COMMIT / ROLLBACK / END / ABORT with the optional WORK | TRANSACTION and AND [NO] CHAIN, ended by \`;\` or the end of the text. Anchoring at the
 *  statement start keeps a CASE ... END expression (even one that ends a statement) from being mistaken for one. */
const TX_STATEMENT = /(?:^|;)\s*(BEGIN|START\s+TRANSACTION)\b[^;]*(?:;|$)|(?:^|;)\s*(COMMIT|ROLLBACK|END|ABORT)\b(?:\s+(?:WORK|TRANSACTION))?(?:\s+AND\s+(?:NO\s+)?CHAIN)?\s*(?:;|$)/i

/** Throws when a TOP-LEVEL transaction statement is left in \`sql\` (comments, strings and dollar-quoted bodies are blanked first). A surviving
 *  top-level COMMIT would commit the test's fixtures and the restored writer and contaminate every test file that runs after this one. */
export function assertNoTopLevelTxControl(sql) {
  const top = sql.replace(TX_NOISE, ' ')
  const m = TX_STATEMENT.exec(top)
  if (m) {
    const kw = (m[1] ?? m[2]).toUpperCase().replace(/\s+/g, ' ')
    throw new Error(`gen-tap: the rollback file has a top-level ${kw} statement left after its outer BEGIN/COMMIT were removed; it would escape the test's transaction`)
  }
}

/** supabase/tests/sub_detachments_stats_rollback.test.sql — spec sections 5.5, 11 ("Deployment stats") and 12.
 *  1. Legacy-day parity: the OLD compute_deployment_stats (sliced from 20260904110000, never hand-copied) runs on a legacy-only day BEFORE the
 *     zero floor (2026-08-13: from there on the function also writes zero rows and `estimated`); every deployment_stat_daily row it writes (all metric
 *     keys and dims) is captured, cleared, and compared with what the NEW function writes, over (day, metric_key, dim, value, source) only.
 *  2. The pooled numerator (a stamped pool counts once, at its main; stamped subs are skipped; clamped per pool, then summed).
 *  3. The coordinated rollback file (docs/runbooks/...-rollback.sql, passed in) is applied inside the test transaction, then the nightly
 *     rollup is replayed: pooled history is unchanged and the rollback day takes the legacy branch. */
export function renderStatsRollbackTap(rollbackSql) {
  const drift = statsCopyProblems()
  if (drift.length) throw new Error(`gen-tap: compute_deployment_stats is not the live body copied verbatim: ${drift.join('; ')}`)
  const rollbackBody = stripOuterTransaction(rollbackSql)
  assertNoTopLevelTxControl(rollbackBody)

  const S = 'subdet-stats'
  const id = (key) => uuidFor(S, key)
  const [AUTH, CLIENT, A, B, M, SUB] = ['auth', 'client', 'det:A', 'det:B', 'det:M', 'det:S'].map(id)
  const NAME = { A: 'pgtap-subdet stats A', B: 'pgtap-subdet stats B', M: 'pgtap-subdet stats M', S: 'pgtap-subdet stats S' }
  const AREA = 'NCR'
  const CITY = 'Pgtap City'
  // the reporting dimension of every fixture detachment (client_group_for_detachment keys on client name, area, city and detachment name)
  const DIM = `(select client_group_for_detachment('pgtap-subdet-stats', '${AREA}', '${CITY}', ${lit(NAME.A)}))`
  const day = (k) => `(select d from st_day where k = ${lit(k)})`
  const body = []
  let planned = 0
  const emit = (sql) => body.push(sql)
  const assertion = (sql) => { planned++; body.push(sql) }
  const valueOf = (metric, dim, d) => `(select value::text from public.deployment_stat_daily where day = ${day(d)} and metric_key = ${lit(metric)} and dim = ${dim} and source = 'app')`
  const lacking = (d, dim, v41, v61, label) => {
    assertion(`select is(${valueOf('lacking_relievers_4_1', dim, d)}, ${lit(v41)}, ${lit(`${label} · lacking_relievers_4_1 = ${v41}`)});`)
    assertion(`select is(${valueOf('lacking_relievers_6_1', dim, d)}, ${lit(v61)}, ${lit(`${label} · lacking_relievers_6_1 = ${v61}`)});`)
  }
  const poolCols = (poolDet, o) => `${poolDet}, ${o.onDuty}, 0, ${o.reg}, 0, 0, 0, ${o.peak}, 0, 0, 0, 4, ${o.frac}, ${o.members}`
  const POOL_COLUMNS = 'pool_detachment_id, pool_on_duty, pool_incoming, pool_reg_ds, pool_reg_ns, pool_aug_ds, pool_aug_ns, pool_week_peak_ds, pool_week_peak_ns, pool_week_red, pool_today_red, pool_k, pool_reliever_demand_frac, pool_member_count'

  emit(`-- ---- days: D1 legacy-only (8 days BEFORE the zero floor, 2026-08-13), D2 completed pooled day (today-2), D3 two stamped singletons (today-1), D0 today ----
-- D1 sits before the zero floor on purpose: from the floor on compute_deployment_stats also writes zero rows and the 'estimated' column
-- (docs/brainstorms/2026-10-30-stats-import-days-design.md D1, F13), and before it the function must write exactly what the OLD one did.
create temp table st_day(k text primary key, d date not null) on commit drop;
insert into st_day select 'd1', public._deployment_stat_zero_floor() - 8;
insert into st_day select v.k, ${PHT_TODAY} + v.off from (values ('d2', -2), ('d3', -1), ('d0', 0)) as v(k, off);

insert into auth.users (id, email, aud, role) values
  (${lit(AUTH)}, 'pgtap-subdet-stats@pgtap.invalid', 'authenticated', 'authenticated');
insert into public.clients (id, name) values (${lit(CLIENT)}, 'pgtap-subdet-stats');
-- A and B stay unlinked; M is a main and SUB is its sub (SUB is inserted after M so the integrity trigger can see the parent)
insert into public.detachments (id, name, area, city, client_id, start_date, status, reliever_ratio) values
  (${lit(A)}, ${lit(NAME.A)}, '${AREA}', '${CITY}', ${lit(CLIENT)}, '2025-01-01', 'operational', '4:1'),
  (${lit(B)}, ${lit(NAME.B)}, '${AREA}', '${CITY}', ${lit(CLIENT)}, '2025-01-01', 'operational', '4:1'),
  (${lit(M)}, ${lit(NAME.M)}, '${AREA}', '${CITY}', ${lit(CLIENT)}, '2025-01-01', 'operational', '4:1');
insert into public.detachments (id, name, area, city, client_id, start_date, status, reliever_ratio, parent_detachment_id) values
  (${lit(SUB)}, ${lit(NAME.S)}, '${AREA}', '${CITY}', ${lit(CLIENT)}, '2025-01-01', 'operational', '4:1', ${lit(M)});

-- D1: LEGACY rows (every pool column NULL), written as the old function would have. Non-zero status_* columns exercise section 2a; B's surplus
-- (actual_reliever 2 against a requirement of 1) exercises the per-detachment clamp.
insert into public.demand_snapshots (detachment_id, snapshot_date, req_reliever_4_1, req_reliever_6_1, actual_reliever, status_trg, status_susp, status_sl, status_vl, status_el, status_awol, status_other) values
  (${lit(A)}, ${day('d1')}, 2.5, 1.6667, 1, 1, 1, 2, 1, 0, 0, 0),
  (${lit(B)}, ${day('d1')}, 1.0, 0.6667, 2, 0, 0, 0, 0, 1, 1, 3);
-- one applied resignation on D1: section 1 (movement events) and 1d (answered desirable checkbox) write rows too, so the parity covers them
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name) values
  (${lit(id('emp:A'))}, 'guard', 'on_duty', ${lit(A)}, 'pgtap', 'stats-A');
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, prior_status, desirable) values
  (${lit(id('mov:resigned'))}, ${lit(id('emp:A'))}, ${lit(A)}, 'resigned', ${day('d1')}, 'acknowledged', ${lit(AUTH)}, 'on_duty', true);

-- D2: a completed POOLED day (stamped). M is the pool main (12 guards, 12 posts, week peak 12); SUB is stamped with M and carries no pool figures.
-- Legacy columns are the per-detachment arithmetic the OLD reader would have used: M 1.5 - 6 -> 0, SUB 1.5 - 0 -> 1.5, so the old numerator reads 1.50, not 3.00.
insert into public.demand_snapshots (detachment_id, snapshot_date, req_reliever_4_1, req_reliever_6_1, actual_reliever, ${POOL_COLUMNS}) values
  (${lit(M)}, ${day('d2')}, 1.5, 1, 6, ${poolCols(lit(M), { onDuty: 12, reg: 12, peak: 12, frac: 3, members: 2 })}),
  (${lit(SUB)}, ${day('d2')}, 1.5, 1, 0, ${lit(M)}, null, null, null, null, null, null, null, null, null, null, null, null, null);

-- D3: two stamped singletons (each its own pool). Their LEGACY columns are poisoned (99): a stamped row must never read them.
-- A: 8 posts, 2 on duty -> 8/4 - 0 = 2.00 and 8/6 = 1.3333.  B: 4 posts, 10 on duty (cushion 6) -> 4/4 - 6 clamps to 0 per pool, it must not mask A.
-- The third row is a stamped row of ANOTHER pool (SUB stamped with A) that wrongly carries pool figures (40 posts): the reader skips every stamped row whose
-- pool_detachment_id is not its own, so those figures must add nothing (the snapshot writer itself leaves a sub's pool columns NULL).
insert into public.demand_snapshots (detachment_id, snapshot_date, req_reliever_4_1, req_reliever_6_1, actual_reliever, ${POOL_COLUMNS}) values
  (${lit(A)}, ${day('d3')}, 99, 99, 0, ${poolCols(lit(A), { onDuty: 2, reg: 8, peak: 8, frac: 2, members: 1 })}),
  (${lit(B)}, ${day('d3')}, 99, 99, 0, ${poolCols(lit(B), { onDuty: 10, reg: 4, peak: 4, frac: 1, members: 1 })}),
  (${lit(SUB)}, ${day('d3')}, 99, 99, 0, ${poolCols(lit(A), { onDuty: 0, reg: 40, peak: 40, frac: 10, members: 1 })});

-- D0 (today): the pool as it stands the day the rollback is applied. M and SUB are stamped, SUB's coverage health reads 'pooled', and M has
-- one IDOF line (8 permanent day posts, every weekday) and one on-duty guard so the restored legacy writer has something to recompute.
insert into public.demand_snapshots (detachment_id, snapshot_date, ${POOL_COLUMNS}) values
  (${lit(M)}, ${day('d0')}, ${poolCols(lit(M), { onDuty: 12, reg: 12, peak: 12, frac: 3, members: 2 })}),
  (${lit(SUB)}, ${day('d0')}, ${lit(M)}, null, null, null, null, null, null, null, null, null, null, null, null, null);
insert into public.detachment_coverage_health (detachment_id, authorized, on_duty, health, pooled_into_detachment_id) values
  (${lit(SUB)}, 0, 0, 'pooled', ${lit(M)});
insert into public.idof_entries (${IDOF_COLUMNS}) values
  (${lit(id('idof:M'))}, ${lit(M)}, 'increase', 'day', 'permanent', ${day('d0')} - 30, null, 8, 8, 8, 8, 8, 8, 8, 0, 0, 0, 0, 0, 0, 0);
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name) values
  (${lit(id('emp:M'))}, 'guard', 'on_duty', ${lit(M)}, 'pgtap', 'stats-M');`)

  // ---- the OLD function, on a legacy-only day -----------------------------------------------------------------------------
  emit(`
-- ---- the OLD compute_deployment_stats (sliced from ${LEGACY_STATS_MIGRATION}), run on the NEW schema ----
${legacyStatsFunctionSql()}

do $$ begin perform pg_temp.legacy_compute_deployment_stats(${day('d1')}); end $$;
create temp table fx_old_stats on commit drop as
  select day, metric_key, dim, value, source from public.deployment_stat_daily where day = ${day('d1')} and source = 'app';
delete from public.deployment_stat_daily where day = ${day('d1')} and source = 'app';
do $$ begin perform public.compute_deployment_stats(${day('d1')}); end $$;`)

  assertion(`select ok((select prosrc from pg_proc where oid = 'pg_temp.legacy_compute_deployment_stats(date)'::regprocedure) not like '%pool_detachment_id%', 'the reference function is the OLD definition (no pool branch)');`)
  assertion(`select ok((select prosrc from pg_proc where oid = 'public.compute_deployment_stats(date)'::regprocedure) like '%pool_detachment_id%', 'the live function is the NEW definition (pool branch present)');`)
  assertion(`select is((select count(*)::int from fx_old_stats where metric_key in ('lacking_relievers_4_1', 'lacking_relievers_6_1')), 4, 'D1 · the OLD function wrote lacking-relievers rows for the group and the total');`)
  assertion(`select is((select value from fx_old_stats where metric_key = 'temporary_out' and dim = 'total'), '10', 'D1 · the OLD function wrote non-zero temporary_out rows (section 2a is not vacuous)');`)
  assertion(`select ok((select count(*) from fx_old_stats where metric_key in ('resigned', 'movement_out', 'backout')) > 0, 'D1 · the OLD function wrote movement-event rows (section 1 is not vacuous)');`)
  assertion(`select results_eq(
  $q$ select day, metric_key, dim, value, source from fx_old_stats order by 2, 3 $q$,
  $q$ select day, metric_key, dim, value, source from public.deployment_stat_daily where day = ${day('d1')} and source = 'app' order by 2, 3 $q$,
  'D1 · legacy-day parity (a day before the zero floor): the rows, over (day, metric_key, dim, value, source), the NEW function writes equal what the OLD function wrote, none extra');`)
  lacking('d1', DIM, '1.50', '0.67', 'D1 · legacy day by hand (A 2.5-1 = 1.5, B clamps to 0; A 1.6667-1 = 0.67)')
  lacking('d1', `'total'`, '1.50', '0.67', 'D1 · legacy day, total dimension')

  // ---- the pooled numerator -------------------------------------------------------------------------------------------------
  emit(`
do $$ begin perform public.compute_deployment_stats(${day('d2')}); perform public.compute_deployment_stats(${day('d3')}); perform public.compute_deployment_stats(${day('d0')}); end $$;`)
  lacking('d2', DIM, '3.00', '2.00', 'D2 · pooled day, counted once at its main; the sub adds nothing (the old reader gave 1.50)')
  lacking('d2', `'total'`, '3.00', '2.00', 'D2 · pooled day, total dimension')
  lacking('d3', DIM, '2.00', '1.33', `D3 · stamped singletons are clamped per pool, then summed (B's surplus does not mask A; the 99 legacy columns are ignored; another pool's stamped row is skipped)`)
  lacking('d0', DIM, '3.00', '2.00', `D0 before the rollback · today's stamped pool`)

  // ---- the coordinated rollback, applied inside this transaction ----------------------------------------------------------------
  emit(`
-- ====================================== BEGIN ${ROLLBACK_SQL_PATH} (outer BEGIN/COMMIT removed) ======================================
${rollbackBody.replace(/^\n+/, '').replace(/\s+$/, '')}
-- ====================================== END ${ROLLBACK_SQL_PATH} ======================================
`)
  assertion(`select ok((select prosrc from pg_proc where oid = 'public.compute_demand_snapshot(date)'::regprocedure) not like '%past snapshots are never rewritten%', 'old snapshot writer restored');`)
  assertion(`select ok((select prosrc from pg_proc where oid = 'public.compute_deployment_stats(date)'::regprocedure) like '%pool_detachment_id%', 'the rollback keeps the NEW deployment-stats definition');`)
  assertion(`select is((select pool_detachment_id from public.demand_snapshots where detachment_id = ${lit(M)} and snapshot_date = ${day('d0')}), null, 'today cleared');`)
  assertion(`select is((select count(*)::int from public.demand_snapshots where snapshot_date = ${day('d0')} and (${POOL_COLUMNS.split(', ').map((c) => `${c} is not null`).join(' or ')})), 0, 'today · every pool field is NULL on every row');`)
  assertion(`select is((select concat_ws('|', actual_gds, req_reg_gds, round(req_reliever_4_1, 2)) from public.demand_snapshots where detachment_id = ${lit(M)} and snapshot_date = ${day('d0')}), '1|8|2.00', 'today · the restored legacy writer recomputed M''s row (legacy columns)');`)
  assertion(`select is((select concat_ws('|', health, coalesce(pooled_into_detachment_id::text, 'null')) from public.detachment_coverage_health where detachment_id = ${lit(SUB)}), 'grey|null', 'pooled coverage rows read grey');`)
  assertion(`select is((select count(*)::int from public.demand_snapshots where snapshot_date = ${day('d2')} and pool_detachment_id is not null), 2, 'the rollback never touches past rows (D2 stays stamped)');`)

  // ---- the nightly rollup, replayed over the whole window ----------------------------------------------------------------------------
  emit(`
-- the nightly rollup (lib/deployment-stats/rollup.ts) recomputes the trailing window, today included
do $$ declare r record; begin for r in select d from st_day order by d loop perform public.compute_deployment_stats(r.d); end loop; end $$;`)
  lacking('d2', DIM, '3.00', '2.00', 'pooled history survives the rollback + nightly rollup')
  lacking('d3', DIM, '2.00', '1.33', 'D3 stamped singletons survive the rollback + nightly rollup')
  lacking('d1', DIM, '1.50', '0.67', 'legacy history survives the rollback + nightly rollup')
  lacking('d0', DIM, '2.00', '1.33', 'the rollback day takes the legacy branch (8 posts / 4 = 2.00; the pooled 3.00 is gone)')

  return `-- GENERATED by scripts/sub-detachments/gen-tap.mjs from ${ROLLBACK_SQL_PATH} — do not edit. Regenerate: node scripts/sub-detachments/gen-tap.mjs
-- Proof for compute_deployment_stats (supabase/migrations/20261012120100_sub_detachments_snapshot.sql, spec sections 5.5, 11, 12):
--   * legacy-day parity: the OLD definition (sliced from ${LEGACY_STATS_MIGRATION}) and the NEW one write identical rows (day, metric_key, dim, value,
--     source) on a legacy-only day before the zero floor, every metric key and dim, so a recompute cannot move pre-launch history;
--   * the pooled numerator: a stamped pool counts once at its main (12 posts, 12 guards, 4:1 -> 3.00), stamped subs are skipped, clamped per pool;
--   * the coordinated rollback file is applied in this transaction, then the nightly rollup is replayed: pooled history is unchanged (never 1.50)
--     and the rollback day uses the legacy branch.
-- Synthetic data only (.invalid address, deterministic uuids); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(${planned});

${body.join('\n')}

select * from finish();
rollback;
`
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const fixtures = JSON.parse(read(FIXTURES_PATH)).fixtures
  const parityOut = join(ROOT, PARITY_TAP_PATH)
  writeFileSync(parityOut, renderParityTap(fixtures))
  console.log(parityOut)
  const statsOut = join(ROOT, STATS_ROLLBACK_TAP_PATH)
  writeFileSync(statsOut, renderStatsRollbackTap(read(ROLLBACK_SQL_PATH)))
  console.log(statsOut)
}
