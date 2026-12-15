#!/usr/bin/env node
// EW #2355 (plan Rev 3 F6): the REAL app loader's snapshot is exactly what the SQL pin accepts.
//
// WHY THIS EXISTS. The unit tests prove the loader (lib/soundoff/edit-lock.ts loadGuardStartEndRows) and the pgTAP file proves the pin
// (guard_soundoff_pin_check in supabase/migrations/20261223100000_guard_soundoff_locked_writes.sql) on hand-built snapshots; neither shows
// that the TWO agree. A loader window one microsecond narrower than the SQL window, a different tie-break, or a predecessor chosen
// differently makes EVERY valid delete answer `conflict`, and the app then reports "busy" for a delete nothing else touched. This script
// feeds the real loader's output, through the real argument builders of lib/soundoff/locked-write.ts, to trash_guard_soundoff_locked /
// edit_guard_soundoff_locked on a local stack (service-role supabase-js client, like the app) and asserts status 'ok' for:
//   1 us-boundary   target at ...00.000500 with a neighbour Start at target + 2 days - 100 us (...00.000400): inside the SQL window, outside
//                   a millisecond-precision loader window
//   2 old-pred      the Start an End closes lies more than 31 days before it (the loader's "latest Start before the window")
//   3 tied-window   a Start and an End at the same submitted_at inside the window (the id breaks the tie on both sides); the End is trashed
//   4 tied-pred     a tied Start / End pair BEFORE the window, ids ordered against the type order; a later Start is trashed
//   5 day-off       a day-off target at the stored detachment (own-site refuses a day-off with no store, by design)
//   6 end-target    an End target closing a same-day Start (own-site right: the period-lock cells and dates are judged and pinned too)
//   7 edit-admin    edit_guard_soundoff_locked (admin) with the editJudgement cells / dates on the End of fixture 6's shape
// and ONE deny control (8 stale): a neighbour is inserted AFTER the load, the call must answer 'conflict' and write nothing (proves the
// arm can fail).
//
// Not a vitest file on purpose: vitest.no-network.ts blocks every loopback port a test worker does not listen on itself, and it has no
// escape hatch. Not a sql-arms spec either (those run on a throw-away mini schema without the app's TypeScript). Nothing runs it in CI.
//
// USAGE (all three required; the script refuses to start without them, and refuses a non-loopback URL or the shared stack's ports):
//   SOUNDOFF_PIN_DB_URL=postgresql://postgres:postgres@127.0.0.1:<dbport>/postgres \
//   SOUNDOFF_PIN_API_URL=http://127.0.0.1:<apiport> \
//   SOUNDOFF_PIN_SERVICE_ROLE_KEY=<service role key of THAT stack, from `supabase status -o env`> \
//   node scripts/race/soundoff-locked-loader-pin.mjs
//   PSQL_BIN  psql binary (default /opt/homebrew/opt/libpq/bin/psql)
//
// Synthetic data only: every id carries a RANDOM per-run 8-hex prefix (RUN), and the cleanup after the run deletes only the EXACT ids this run built (R1-B12 / R2-B8:
// never a LIKE on the prefix, so a second run on the same stack or an unrelated row is never touched). The actor SA_U is seeded as the real own-site
// right needs it: an sa profile PLUS an employees row assigned to DET (detachment_supervisors), which is what actor_scope_detachment_ids reads (R2-B7).
// Exit 0 only when every fixture printed PASS.
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { register } from 'node:module'
import { checkDbUrl } from './lib/race-guard.mjs'

const DB_URL = process.env.SOUNDOFF_PIN_DB_URL
const API_URL = process.env.SOUNDOFF_PIN_API_URL
const KEY = process.env.SOUNDOFF_PIN_SERVICE_ROLE_KEY
const PSQL = process.env.PSQL_BIN ?? '/opt/homebrew/opt/libpq/bin/psql'

const die = (msg) => { console.error(`soundoff-locked-loader-pin: ${msg}`); process.exit(2) }
if (!DB_URL || !API_URL || !KEY) die('set SOUNDOFF_PIN_DB_URL, SOUNDOFF_PIN_API_URL and SOUNDOFF_PIN_SERVICE_ROLE_KEY (see the header)')
const dbCheck = checkDbUrl(DB_URL)
if (!dbCheck.ok) die(`SOUNDOFF_PIN_DB_URL refused: ${dbCheck.reason}`)
let apiUrl
try { apiUrl = new URL(API_URL) } catch { die('SOUNDOFF_PIN_API_URL is not a URL') }
if (!['127.0.0.1', 'localhost'].includes(apiUrl.hostname)) die('SOUNDOFF_PIN_API_URL must be 127.0.0.1 / localhost')
if (['55321', '54321'].includes(apiUrl.port)) die(`API port ${apiUrl.port} is a shared stack's; use a private stack`)

register('./lib/ts-resolve-hook.mjs', import.meta.url)
const { createClient } = await import('@supabase/supabase-js')
const edit = await import('@/lib/soundoff/edit-lock')
const lw = await import('@/lib/soundoff/locked-write')

const admin = createClient(API_URL, KEY, { auth: { persistSession: false, autoRefreshToken: false } })

// ---- fixtures -----------------------------------------------------------------------------------------------------------------------
const RUN = randomBytes(4).toString('hex')
const uuid = (kind, n) => `${RUN}-0000-4000-8000-${kind}${String(n).padStart(8, '0')}`.slice(0, 36) // pii-ok: synthetic uuid tail (a random run prefix + fixed nibbles), not an id number
const USER = (n) => uuid('0001', n) // <RUN>-0000-4000-8000-0001000000nn
const GUARD = (n) => uuid('0002', n)
const SO = (n) => uuid('0003', n)
const DET = uuid('0004', 1)
const ADMIN_U = USER(1), SA_U = USER(2), SUB_U = USER(3)
const STAFF_EMP = uuid('0002', 99) // SA_U's employees row (the site assignment hangs on it)
const guardCount = 8
// R3-B4: what THIS run actually inserted, recorded only after each insert succeeded, so a failed seed (e.g. a duplicate id) never makes the cleanup
// delete rows another run owns
const seededSoundoffs = new Set()
const seeded = { users: [], guards: [], staffEmp: [], det: false, supervisor: false }

function psql(sql) {
  const r = spawnSync(PSQL, [DB_URL, '-v', 'ON_ERROR_STOP=1', '-q', '-At', '-f', '-'], { input: sql, encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } })
  if (r.status !== 0) throw new Error(`psql failed: ${(r.stderr || r.stdout).trim().slice(0, 500)}`)
  return r.stdout.trim()
}

// exact ids only: the guards / users / employees / detachment this run built and the soundoffs insertRows recorded
const cleanup = () => {
  const lit = (ids) => ids.map((id) => `'${id}'`).join(', ')
  const { guards } = seeded
  const sos = [...seededSoundoffs]
  const emps = [...guards, ...seeded.staffEmp]
  return [
    guards.length ? `delete from public.dtr_entries where guard_id in (${lit(guards)});` : '',
    sos.length ? `delete from public.guard_soundoffs where id in (${lit(sos)});` : '',
    guards.length ? `delete from public.guard_soundoffs where guard_id in (${lit(guards)});` : '',
    seeded.supervisor ? `delete from public.detachment_supervisors where detachment_id = '${DET}';` : '',
    emps.length ? `delete from public.employees where id in (${lit(emps)});` : '',
    seeded.det ? `delete from public.detachments where id = '${DET}';` : '',
    seeded.users.length ? `delete from auth.users where id in (${lit(seeded.users)});` : '',
  ].filter(Boolean).join('\n  ')
}

function seedBase() {
  psql(`insert into auth.users (id, email, aud, role) select ('${RUN}-0000-4000-8000-0001' || lpad(n::text, 8, '0'))::uuid, 'pin-${RUN}-' || n || '@pin.invalid', 'authenticated', 'authenticated' from generate_series(1, 3) n;`)
  seeded.users.push(ADMIN_U, SA_U, SUB_U)
  psql(`update public.profiles set roles = array['admin'], status = 'active' where id = '${ADMIN_U}';
  update public.profiles set roles = array['sa'], status = 'active' where id = '${SA_U}';
  update public.profiles set roles = array['guard'], status = 'active' where id = '${SUB_U}';`)
  psql(`insert into public.detachments (id, name, area, city, start_date, batch_id) values ('${DET}', 'Pin Loader Det', 'NCR', 'Pin City', '2025-01-01', null);`)
  seeded.det = true
  psql(`insert into public.employees (id, employee_type, full_name, guard_code)
    select ('${RUN}-0000-4000-8000-0002' || lpad(n::text, 8, '0'))::uuid, 'guard', 'Pin Guard ' || n, 'PIN-${RUN}-' || n from generate_series(1, ${guardCount}) n;`)
  for (let i = 1; i <= guardCount; i++) seeded.guards.push(GUARD(i))
  psql(`insert into public.employees (id, employee_type, full_name, guard_code, user_id) values ('${STAFF_EMP}', 'guard', 'Pin Staff', 'PIN-${RUN}-S', '${SA_U}');`)
  seeded.staffEmp.push(STAFF_EMP)
  psql(`insert into public.detachment_supervisors (detachment_id, employee_id) values ('${DET}', '${STAFF_EMP}');`)
  seeded.supervisor = true
}

// rows: [soundoff number, guard number, type, 'timestamptz literal', detachment ('d' | null), shift]
function insertRows(rows) {
  const values = rows.map(([n, g, type, at, det]) =>
    `('${SO(n)}', '${GUARD(g)}', '${SUB_U}', ${det ? `'${DET}'` : 'null'}, ${type === 'day_off' ? 'null' : "'DS'"}, '${type}', '${at}')`).join(',\n  ')
  psql(`insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values\n  ${values};`)
  for (const r of rows) seededSoundoffs.add(SO(r[0])) // after the insert succeeded (one statement: all or none)
}

const state = (id) => psql(`select coalesce(deleted_at is not null, false)::text || '|' || coalesce(hours_rendered::text, '') from public.guard_soundoffs where id = '${id}'`)

// ---- the app's side, exactly as trashGuardSoundoffLocked / editGuardSoundoffLocked build it ---------------------------------------------
async function judge(id) {
  const live = await lw.readLiveRow(admin, id)
  if (live.kind !== 'row') throw new Error(`fixture row ${id} is not live: ${live.kind}`)
  const row = live.row
  const rows = await edit.loadGuardStartEndRows(admin, row.guard_id, row.submitted_at)
  if (!rows) throw new Error('loadGuardStartEndRows returned null')
  const anchor = edit.anchorFromSnapshot(rows, row)
  if (!anchor) throw new Error('anchorFromSnapshot returned null (target missing from the loaded window)')
  return { row, rows, anchor }
}

async function callTrash({ row, rows, anchor }, right, actor) {
  let cells = []
  let dates = []
  if (right !== 'admin') {
    const judged = await edit.deleteCellsAndDates(admin, { id: row.id, guard_id: row.guard_id, type: row.type, submitted_at: row.submitted_at, detachment_id: row.detachment_id }, anchor, rows)
    if (!judged) throw new Error('deleteCellsAndDates returned null')
    cells = judged.cells
    dates = judged.dates
  }
  const out = await lw.callLockedRpc(admin, 'trash_guard_soundoff_locked', {
    p_actor: actor, p_id: row.id, p_right: right,
    p_expected_row: lw.expectedRowArg(row), p_rows: lw.rowsArg(rows), p_cells: lw.cellsArg(cells), p_dates: dates,
  })
  return out.kind === 'status' ? out.status : `${out.kind}: ${JSON.stringify(out.error ?? '')}`
}

async function callEdit({ row, rows }, patch) {
  const judged = await lw.editJudgement(admin, rows, row)
  if (!judged) throw new Error('editJudgement returned null')
  const out = await lw.editGuardSoundoffLocked(admin, { actorId: ADMIN_U, right: 'admin', row, patch, rows, cells: judged.cells, dates: judged.dates, unconfirmDate: null })
  return out.status === 'ok' ? 'ok' : `${out.status}: ${JSON.stringify(out.error ?? '')}`
}

// ---- scenarios ----------------------------------------------------------------------------------------------------------------------
const results = []
const run = async (name, fn) => {
  try {
    const { got, want, note } = await fn()
    const pass = got === want
    results.push(pass)
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}: ${got}${pass ? '' : ` (want ${want})`}${note ? `  [${note}]` : ''}`)
  } catch (e) {
    results.push(false)
    console.log(`FAIL  ${name}: threw ${e instanceof Error ? e.message : e}`)
  }
}
const trashed = (id) => state(id).startsWith('true')

try {
  seedBase()

  // 1 us-boundary: target Start at 02:00:00.000500Z, neighbour Start at target + 2d - 100us
  insertRows([
    [1, 1, 'start', '2026-03-10 02:00:00.000500+00', 'd'],
    [2, 1, 'start', '2026-03-12 02:00:00.000400+00', 'd'],
  ])
  await run('1 us-boundary (target ...00.000500, neighbour Start +2d at ...00.000400) -> trash own-site', async () => {
    const j = await judge(SO(1))
    const inWindow = j.rows.some((r) => r.id === SO(2))
    const got = await callTrash(j, 'own-site', SA_U)
    return { got: got === 'ok' && inWindow && trashed(SO(1)) ? 'ok' : `${got}${inWindow ? '' : ' (neighbour missing from the loaded window)'}`, want: 'ok' }
  })

  // 2 old-pred: Start more than 31 days before the End that closes it
  // the End goes in FIRST: the app's DTR derive would overflow hours_rendered (numeric(5,2)) on a Start -> End gap of 64 days
  insertRows([[12, 2, 'end', '2026-03-10 17:00:00.000750+08', 'd']])
  insertRows([[11, 2, 'start', '2026-01-05 08:00:00.000250+08', 'd']])
  await run('2 old-pred (predecessor Start > 31 days before the End target) -> trash own-site', async () => {
    const j = await judge(SO(12))
    const preds = j.rows.filter((r) => r.id === SO(11)).length
    const got = await callTrash(j, 'own-site', SA_U)
    return { got: got === 'ok' && preds === 1 && trashed(SO(12)) ? 'ok' : `${got}${preds === 1 ? '' : ' (predecessor not loaded)'}`, want: 'ok' }
  })

  // 3 tied-window: Start and End at the same submitted_at; the End id sorts BEFORE the Start id (the tie-break must agree)
  insertRows([
    [21, 3, 'end', '2026-03-12 08:00:00.000700+08', 'd'],
    [22, 3, 'start', '2026-03-12 08:00:00.000700+08', 'd'],
  ])
  await run('3 tied-window (Start and End at the same submitted_at) -> trash the End own-site', async () => {
    const j = await judge(SO(21))
    const got = await callTrash(j, 'own-site', SA_U)
    return { got: got === 'ok' && trashed(SO(21)) ? 'ok' : got, want: 'ok' }
  })

  // 4 tied-pred: a tied Start/End pair before the window (Start id sorts BEFORE the End id: the opposite of the type order), a later Start is the target
  insertRows([
    [31, 4, 'start', '2026-01-10 08:00:00.000700+08', 'd'],
    [32, 4, 'end', '2026-01-10 08:00:00.000700+08', 'd'],
    [33, 4, 'start', '2026-03-20 08:00:00.000100+08', 'd'],
  ])
  await run('4 tied-pred (Start/End pair at one instant before the window) -> trash the later Start own-site', async () => {
    const j = await judge(SO(33))
    const loaded = [SO(31), SO(32)].every((id) => j.rows.some((r) => r.id === id))
    const got = await callTrash(j, 'own-site', SA_U)
    return { got: got === 'ok' && loaded && trashed(SO(33)) ? 'ok' : `${got}${loaded ? '' : ' (tied predecessors not both loaded)'}`, want: 'ok' }
  })

  // 5 day-off target
  insertRows([
    [41, 5, 'start', '2026-03-12 08:00:00.000100+08', 'd'],
    [42, 5, 'day_off', '2026-03-14 09:00:00.000300+08', 'd'],
  ])
  await run('5 day-off target -> trash own-site', async () => {
    const j = await judge(SO(42))
    const got = await callTrash(j, 'own-site', SA_U)
    return { got: got === 'ok' && trashed(SO(42)) ? 'ok' : got, want: 'ok' }
  })

  // 6 End target closing a same-day Start (own-site: cells and dates judged and pinned), then the admin right on the same shape
  insertRows([
    [51, 6, 'start', '2026-03-15 08:00:00.000100+08', 'd'],
    [52, 6, 'end', '2026-03-15 17:00:00.000200+08', 'd'],
    [53, 7, 'start', '2026-03-15 08:00:00.000100+08', 'd'],
    [54, 7, 'end', '2026-03-15 17:00:00.000200+08', 'd'],
  ])
  await run('6 End target -> trash own-site (cells + dates pinned)', async () => {
    const j = await judge(SO(52))
    const got = await callTrash(j, 'own-site', SA_U)
    return { got: got === 'ok' && trashed(SO(52)) ? 'ok' : got, want: 'ok' }
  })

  // 7 edit_guard_soundoff_locked, admin, with the editJudgement cells / dates
  await run('7 edit admin (hours_rendered on the End) with editJudgement cells + dates', async () => {
    const j = await judge(SO(54))
    // #3342: an admin's hours change of an End is a material correction and carries a reason at the database boundary (reason_required without one)
    const got = await callEdit(j, { hours_rendered: 8, edit_reason_code: 'incorrect_soundoff_data' })
    const wrote = state(SO(54)).endsWith('|8.00')
    return { got: got === 'ok' && wrote ? 'ok' : `${got}${wrote ? '' : ' (hours_rendered not written)'}`, want: 'ok' }
  })

  // 8 deny control: a neighbour appears between the load and the call -> conflict, nothing written
  insertRows([
    [61, 8, 'start', '2026-03-10 08:00:00.000100+08', 'd'],
    [62, 8, 'start', '2026-03-11 08:00:00.000100+08', 'd'],
  ])
  await run('8 stale snapshot (a Start inserted after the load) -> conflict, nothing written', async () => {
    const j = await judge(SO(61))
    insertRows([[63, 8, 'start', '2026-03-11 12:00:00.000100+08', 'd']])
    const got = await callTrash(j, 'admin', ADMIN_U)
    const untouched = !trashed(SO(61))
    return { got: got === 'conflict' && untouched ? 'conflict' : `${got}${untouched ? '' : ' (the row was trashed)'}`, want: 'conflict' }
  })
} finally {
  try { psql(cleanup()) } catch (e) { console.error(`cleanup failed: ${e instanceof Error ? e.message : e}`); results.push(false) }
}

const failed = results.filter((r) => !r).length
console.log(failed === 0 && results.length === 8 ? `ALL ${results.length} PASS` : `${failed} FAILED of ${results.length} ran (8 planned)`)
process.exit(failed === 0 && results.length === 8 ? 0 : 1)
