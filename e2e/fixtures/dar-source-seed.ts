// e2e/fixtures/dar-source-seed.ts
//
// DB helpers for e2e/dar-source-of-truth.spec.ts. The spec owns a DEDICATED
// detachment (ending ...d7) because it flips DAR ownership on and, in its last
// test, off again — side effects that must not leak into the specs sharing
// E2E_TEST_DETACHMENT_ID.
//
// Same production safety as e2e/post-proposals/fixtures.ts: the service-role
// client refuses any non-local Supabase URL unless E2E_ALLOW_PROD=1 (never do).
//
// What the seed builds, with D = the first day of the current payroll period
// (the previous one on the period's first day, so D + 1 is never in the future):
//
//   | Day | Guard | DAR                          | Sound-offs                | Expected on the DMC     |
//   | D   | G1    | present 08:00–20:00, submitted | start 08:00, end 22:00 (14 h) | conflict (≠)            |
//   | D+1 | G1    | none                           | 08:00–20:00 (12 h)            | suggestion (≈12.0)      |
//   | D+1 | G2    | draft                          | 08:00–20:00 (12 h)            | warning "draft not submitted" |
//
// The detachment is inserted with DAR off, gets its post, and is then switched on
// by ONE service-role UPDATE carrying both is_dar_enabled: true and
// dar_owns_hours_from: D (a site with DAR on needs an active post). Never switch
// on first and move the date afterwards: the guard refuses moving an in-effect
// date ("Stop it first"). On a service-role write the guard keeps a supplied date
// (only session roles are refused). Sound-offs go in through the service role so the real
// trigger runs; at an owned date it must write NO cell, which the seed asserts.

import { createClient } from '@supabase/supabase-js'
import { addDaysPHT, todayPHT } from '@/lib/datetime/pht'
import { halfMonthPeriodsThrough } from '@/lib/payroll/periods'
import { isLocalOrPreviewSupabaseUrl } from './local-url.mjs'

// Fixed UUIDs in the same synthetic space as the other fixtures, so a failed run
// leaves rows that are trivially identifiable and re-cleanable.
export const DAR_SRC_DETACHMENT_ID = 'e2e0de70-0000-4000-8000-0000000000d7'
export const DAR_SRC_DETACHMENT_NAME = 'E2E DAR Source Detachment'
export const DAR_SRC_CLIENT_ID = 'e2e0c11e-0000-4000-8000-0000000000d7'
export const DAR_SRC_POST_ID = 'e2e0b0b0-0000-4000-8000-0000000000d7'
export const DAR_SRC_G1_ENTRY_ID = 'e2e0d0a0-0000-4000-8000-0000000000d7'
export const DAR_SRC_G2_ENTRY_ID = 'e2e0d0a0-0000-4000-8000-0000000000d8'
export const DAR_SRC_G2_ID = 'e2e0e3b0-0000-4000-8000-0000000000d7'
export const DAR_SRC_G2_NAME = 'E2E DAR Guard Two'
/** Marker in supervisor_notifications.payload so the spec can tell its rows from everyone else's. */
export const DAR_SRC_NOTIF_MARK = 'dar-source-of-truth'
export const DAR_SRC_NOTIF_UNREAD = 100
export const DAR_SRC_NOTIF_READ = 5

export function darSrcG1Id(): string {
  const id = process.env.E2E_TEST_GUARD_ID
  if (!id) throw new Error('Missing E2E_TEST_GUARD_ID')
  return id
}
export function darSrcG1Name(): string {
  return process.env.E2E_TEST_GUARD_NAME || 'E2E Test Guard'
}

function assertNonProd(url: string) {
  if (process.env.E2E_ALLOW_PROD === '1') return
  if (!isLocalOrPreviewSupabaseUrl(url)) {
    throw new Error(`Refusing to seed against ${url}. Set E2E_ALLOW_PROD=1 to override (don't).`)
  }
}

/** Service-role client (loosely typed — the generated Database type is stale). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function darSrcAdmin(): any {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) throw new Error('Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY')
  assertNonProd(url)
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
}

/** A PHT wall-clock time on a PHT calendar date, as an ISO string with the +08:00 offset. */
export function phtIso(date: string, hhmm: string): string {
  return `${date}T${hhmm}:00+08:00`
}
/** Epoch ms of a PHT wall-clock time — compare instants with this, never raw strings. */
export function phtMs(date: string, hhmm: string): number {
  return Date.parse(phtIso(date, hhmm))
}

export type DarSrcDates = {
  today: string
  /** D — the first day of the period; the day the DAR owns hours from. */
  d: string
  /** D + 1. */
  d1: string
  periodStart: string
  periodEnd: string
}

/** The DMC period the spec drives. Mirrors the supervisor DMC page: the half-month containing today, but never
 *  the one that STARTS today (D + 1 would then be tomorrow), so the previous half-month is used on that day. */
export function darSrcDates(): DarSrcDates {
  const today = todayPHT()
  const [current, previous] = halfMonthPeriodsThrough(today, 2)
  const period = today > current.start_date ? current : previous
  return {
    today,
    d: period.start_date,
    d1: addDaysPHT(period.start_date, 1),
    periodStart: period.start_date,
    periodEnd: period.end_date,
  }
}

export function darSrcDmcUrl(dates: DarSrcDates): string {
  return `/dashboard/supervisors-portal/dmc?det=${DAR_SRC_DETACHMENT_ID}&periodStart=${dates.periodStart}&periodEnd=${dates.periodEnd}`
}
export function darSrcDarUrl(date: string, guardId?: string): string {
  const q = new URLSearchParams({ det: DAR_SRC_DETACHMENT_ID })
  if (guardId) q.set('guard', guardId)
  return `/dashboard/supervisors-portal/daily-reports/${date}/dar?${q.toString()}`
}

/** The supervisor EMPLOYEE row id, resolved from their auth id (seed-db.mjs keeps that UUID internal). */
async function supervisorEmployeeId(): Promise<string> {
  const supervisorUserId = process.env.E2E_TEST_SUPERVISOR_ID
  if (!supervisorUserId) throw new Error('Missing E2E_TEST_SUPERVISOR_ID')
  const { data, error } = await darSrcAdmin()
    .from('employees').select('id').eq('user_id', supervisorUserId).maybeSingle()
  if (error) throw new Error(`dar-source seed: supervisor employee lookup failed: ${error.message}`)
  if (!data?.id) throw new Error(`dar-source seed: no employees row for user_id ${supervisorUserId} — run seed-db.mjs`)
  return data.id as string
}

function supervisorUserId(): string {
  const id = process.env.E2E_TEST_SUPERVISOR_ID
  if (!id) throw new Error('Missing E2E_TEST_SUPERVISOR_ID')
  return id
}

// ── Readers (service role) used by the spec's polls and assertions ──────────

export type DtrCell = {
  id: string
  source: string
  status: string
  time_in: string | null
  time_out: string | null
  hours_worked: number | null
  hours_rendered: number | null
  updated_at: string
  detachment_id: string | null
}

export async function readCell(guardId: string, date: string): Promise<DtrCell | null> {
  const { data, error } = await darSrcAdmin()
    .from('dtr_entries')
    .select('id, source, status, time_in, time_out, hours_worked, hours_rendered, updated_at, detachment_id')
    .eq('guard_id', guardId).eq('work_date', date).maybeSingle()
  if (error) throw new Error(`dar-source: cell read failed: ${error.message}`)
  return (data as DtrCell | null) ?? null
}

export type DarRow = {
  id: string
  time_in: string | null
  time_out: string | null
  status_code: string
  draft_or_submitted: string
  updated_at: string
}

export async function readDar(entryId: string): Promise<DarRow | null> {
  const { data, error } = await darSrcAdmin()
    .from('dar_entries')
    .select('id, time_in, time_out, status_code, draft_or_submitted, updated_at')
    .eq('id', entryId).maybeSingle()
  if (error) throw new Error(`dar-source: DAR read failed: ${error.message}`)
  return (data as DarRow | null) ?? null
}

export type Resolution = { id: string; choice: string; note: string | null; resolved_at: string }

export async function readResolutions(guardId: string, date: string): Promise<Resolution[]> {
  const { data, error } = await darSrcAdmin()
    .from('dtr_conflict_resolutions')
    .select('id, choice, note, resolved_at')
    .eq('guard_id', guardId).eq('work_date', date).eq('detachment_id', DAR_SRC_DETACHMENT_ID)
    .order('resolved_at', { ascending: true })
  if (error) throw new Error(`dar-source: resolutions read failed: ${error.message}`)
  return (data ?? []) as Resolution[]
}

export async function readHistory(): Promise<{ owned_from: string; owned_until: string }[]> {
  const { data, error } = await darSrcAdmin()
    .from('detachment_dar_hours_history')
    .select('owned_from, owned_until')
    .eq('detachment_id', DAR_SRC_DETACHMENT_ID)
  if (error) throw new Error(`dar-source: hours history read failed: ${error.message}`)
  return (data ?? []) as { owned_from: string; owned_until: string }[]
}

/** The supervisor's inbox as the page counts it (not dismissed), split into this spec's rows and everyone else's. */
export async function inboxCounts(): Promise<{ unread: number; total: number; mineUnread: number; mineTotal: number }> {
  const db = darSrcAdmin()
  const head = async (build: (q: any) => any): Promise<number> => { // eslint-disable-line @typescript-eslint/no-explicit-any
    const { count, error } = await build(
      db.from('supervisor_notifications').select('id', { count: 'exact', head: true })
        .eq('recipient_user_id', supervisorUserId()).is('dismissed_at', null),
    )
    if (error) throw new Error(`dar-source: inbox count failed: ${error.message}`)
    return count ?? 0
  }
  const [unread, total, mineUnread, mineTotal] = await Promise.all([
    head((q) => q.is('read_at', null)),
    head((q) => q),
    head((q) => q.is('read_at', null).eq('detachment_id', DAR_SRC_DETACHMENT_ID)),
    head((q) => q.eq('detachment_id', DAR_SRC_DETACHMENT_ID)),
  ])
  return { unread, total, mineUnread, mineTotal }
}

// ── Seed ─────────────────────────────────────────────────────────────────────

/** Creates the whole fixture. Idempotent: clears leftovers first so a crashed earlier run cannot skew anything. */
export async function seedDarSourceFixture(): Promise<DarSrcDates> {
  const db = darSrcAdmin()
  await cleanupDarSourceFixture()

  const g1 = darSrcG1Id()
  const dates = darSrcDates()
  const { d, d1 } = dates

  const ins = async (table: string, row: Record<string, unknown> | Record<string, unknown>[]) => {
    const { error } = await db.from(table).insert(row)
    if (error) throw new Error(`dar-source seed: insert into ${table} failed: ${error.message}`)
  }

  // G1 comes from seed-db.mjs; a missing row would otherwise surface as a confusing FK error further down.
  {
    const { data, error } = await db.from('employees').select('id').eq('id', g1).maybeSingle()
    if (error) throw new Error(`dar-source seed: G1 lookup failed: ${error.message}`)
    if (!data) throw new Error(`dar-source seed: no employees row for E2E_TEST_GUARD_ID ${g1} — run seed-db.mjs`)
  }
  // No cell may pre-exist for either guard on either day: a leftover would turn the DAR insert into an "overwritten"
  // conflict and the expectations below into noise.
  for (const [guard, date] of [[g1, d], [g1, d1], [DAR_SRC_G2_ID, d1]] as const) {
    const stale = await readCell(guard, date)
    if (stale) throw new Error(`dar-source seed: a dtr_entries cell already exists for ${guard} on ${date} (detachment ${stale.detachment_id})`)
  }

  // A client with an on-duty guard makes the DMC's "+ Add Guard" pool non-empty, so "no + Add Guard at a DAR site"
  // is a real assertion (without a client the button could never render, DAR or not).
  await ins('clients', { id: DAR_SRC_CLIENT_ID, name: 'E2E DAR Source Client' })

  // DAR off until the post exists.
  await ins('detachments', {
    id: DAR_SRC_DETACHMENT_ID,
    name: DAR_SRC_DETACHMENT_NAME,
    area: 'NCR',
    city: 'Makati',
    status: 'operational',
    allows_consecutive_do: false,
    client_id: DAR_SRC_CLIENT_ID,
  })
  await ins('detachment_posts', {
    id: DAR_SRC_POST_ID,
    detachment_id: DAR_SRC_DETACHMENT_ID,
    post_code: 'P1',
    post_name: 'E2E DAR Post',
    display_order: 1,
    is_active: true,
  })
  // ONE update: enabled AND owning hours from D.
  {
    const { error } = await db.from('detachments')
      .update({ is_dar_enabled: true, dar_enabled_at: new Date().toISOString(), dar_owns_hours_from: d })
      .eq('id', DAR_SRC_DETACHMENT_ID)
    if (error) throw new Error(`dar-source seed: switching DAR on failed: ${error.message}`)
  }
  {
    const { data, error } = await db.from('detachments')
      .select('dar_owns_hours_from, is_dar_enabled').eq('id', DAR_SRC_DETACHMENT_ID).single()
    if (error) throw new Error(`dar-source seed: detachment re-read failed: ${error.message}`)
    if (data.dar_owns_hours_from !== d || data.is_dar_enabled !== true) {
      throw new Error(`dar-source seed: detachment should own hours from ${d}, got ${data.dar_owns_hours_from} (enabled=${data.is_dar_enabled})`)
    }
    const history = await readHistory()
    if (history.length !== 0) throw new Error(`dar-source seed: expected no hours-history row, found ${history.length}`)
  }

  await ins('detachment_supervisors', {
    detachment_id: DAR_SRC_DETACHMENT_ID,
    employee_id: await supervisorEmployeeId(),
  })

  await ins('employees', {
    id: DAR_SRC_G2_ID,
    full_name: DAR_SRC_G2_NAME,
    employee_type: 'guard',
    status: 'on_duty',
    detachment_id: DAR_SRC_DETACHMENT_ID,
    guard_code: 'E2E-G-00D7',
  })

  const supervisorEmpId = await supervisorEmployeeId()

  // D: G1's submitted DAR. Submitting writes the DTR cell (source 'dar').
  await ins('dar_entries', {
    id: DAR_SRC_G1_ENTRY_ID,
    detachment_id: DAR_SRC_DETACHMENT_ID,
    post_id: DAR_SRC_POST_ID,
    work_date: d,
    shift: 'DS',
    guard_id: g1,
    time_in: phtIso(d, '08:00'),
    time_out: phtIso(d, '20:00'),
    status_code: 'present',
    draft_or_submitted: 'submitted',
    post_name_at_submit: 'E2E DAR Post',
    signed_by_supervisor_id: supervisorEmpId,
    signed_at: new Date().toISOString(),
  })
  // D+1: G2's DRAFT — it claims nothing, so the DMC must say "draft not submitted".
  await ins('dar_entries', {
    id: DAR_SRC_G2_ENTRY_ID,
    detachment_id: DAR_SRC_DETACHMENT_ID,
    post_id: DAR_SRC_POST_ID,
    work_date: d1,
    shift: 'DS',
    guard_id: DAR_SRC_G2_ID,
    time_in: phtIso(d1, '08:00'),
    time_out: phtIso(d1, '20:00'),
    status_code: 'present',
    draft_or_submitted: 'draft',
    post_name_at_submit: 'E2E DAR Post',
  })

  // Sound-offs, starts before ends, one insert each so the real trigger sees them in order.
  const so = (guardId: string, type: 'start' | 'end', at: string, hours: number | null) => ({
    guard_id: guardId,
    submitted_by: supervisorUserId(),
    detachment_id: DAR_SRC_DETACHMENT_ID,
    shift: 'DS',
    type,
    submitted_at: at,
    hours_rendered: hours,
  })
  await ins('guard_soundoffs', so(g1, 'start', phtIso(d, '08:00'), null))
  await ins('guard_soundoffs', so(g1, 'end', phtIso(d, '22:00'), 14))
  await ins('guard_soundoffs', so(g1, 'start', phtIso(d1, '08:00'), null))
  await ins('guard_soundoffs', so(g1, 'end', phtIso(d1, '20:00'), 12))
  await ins('guard_soundoffs', so(DAR_SRC_G2_ID, 'start', phtIso(d1, '08:00'), null))
  await ins('guard_soundoffs', so(DAR_SRC_G2_ID, 'end', phtIso(d1, '20:00'), 12))

  // The sound-offs must NOT have written anywhere at the owned dates.
  const cellD = await readCell(g1, d)
  if (!cellD || cellD.source !== 'dar' || Date.parse(cellD.time_out ?? '') !== phtMs(d, '20:00')) {
    throw new Error(`dar-source seed: G1's cell on ${d} should be the DAR's (source dar, out 20:00), got ${JSON.stringify(cellD)}`)
  }
  for (const [guard, date] of [[g1, d1], [DAR_SRC_G2_ID, d1]] as const) {
    const cell = await readCell(guard, date)
    if (cell) throw new Error(`dar-source seed: a sound-off wrote a cell for ${guard} on ${date} at a DAR-owned date: ${JSON.stringify(cell)}`)
  }

  // Inbox: 105 rows for the supervisor (an existing registry kind), 5 of them already read.
  const total = DAR_SRC_NOTIF_UNREAD + DAR_SRC_NOTIF_READ
  const readAt = new Date().toISOString()
  const rows = Array.from({ length: total }, (_, i) => ({
    recipient_user_id: supervisorUserId(),
    kind: 'post_proposal_reviewed',
    priority: 'low',
    detachment_id: DAR_SRC_DETACHMENT_ID,
    title: `E2E DAR inbox row ${i + 1}`,
    body: 'Seeded by dar-source-of-truth.spec.ts',
    payload: { e2e: DAR_SRC_NOTIF_MARK },
    read_at: i < DAR_SRC_NOTIF_READ ? readAt : null,
  }))
  await ins('supervisor_notifications', rows)

  return dates
}

// ── Cleanup ──────────────────────────────────────────────────────────────────

/** Deletes everything the fixture (and the flows under test) created, children first. Safe to call when nothing
 *  exists. Every step runs even if an earlier one failed; the failures are thrown together at the end. */
export async function cleanupDarSourceFixture(): Promise<void> {
  const db = darSrcAdmin()
  const det = DAR_SRC_DETACHMENT_ID
  const problems: string[] = []
  const step = async (label: string, run: () => PromiseLike<{ error: { message: string } | null }>) => {
    try {
      const { error } = await run()
      if (error) problems.push(`${label}: ${error.message}`)
    } catch (e) {
      problems.push(`${label}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  await step('1 resolutions', () => db.from('dtr_conflict_resolutions').delete().eq('detachment_id', det))
  await step('2 dar_entries', () => db.from('dar_entries').delete().eq('detachment_id', det))
  await step('3 sound-offs', () => db.from('guard_soundoffs').delete().eq('detachment_id', det))
  await step('3b G2 sound-offs', () => db.from('guard_soundoffs').delete().eq('guard_id', DAR_SRC_G2_ID))
  await step('4 dtr_entries', () => db.from('dtr_entries').delete().eq('detachment_id', det))
  await step('4b G2 dtr_entries', () => db.from('dtr_entries').delete().eq('guard_id', DAR_SRC_G2_ID))
  // (dtr_source_conflicts: the service role may no longer DELETE decisions / holds (#2968 1b R2-B3); step 9 leaves this site's history rows behind with a NULL detachment_id (ON DELETE SET NULL).)
  await step('5 notifications', () => db.from('supervisor_notifications').delete().eq('detachment_id', det))
  await step('6 hours history', () => db.from('detachment_dar_hours_history').delete().eq('detachment_id', det))
  // 7 posts: not deleted on their own (a site with DAR on keeps an active post); step 9 cascades them
  await step('8 detachment_supervisors', () => db.from('detachment_supervisors').delete().eq('detachment_id', det))
  await step('9 detachment', () => db.from('detachments').delete().eq('id', det))
  await step('10 G2 employee', () => db.from('employees').delete().eq('id', DAR_SRC_G2_ID))
  await step('11 client', () => db.from('clients').delete().eq('id', DAR_SRC_CLIENT_ID))

  if (problems.length) throw new Error(`dar-source cleanup left rows behind:\n  - ${problems.join('\n  - ')}`)
}
