// e2e/fixtures/doc201-renewed-seed.ts
//
// LOCAL ONLY. Service-role seed for e2e/doc201-renewed-hand-renewals.spec.ts: a dedicated client + detachment (the
// seeded supervisor is linked to it, so the supervisor portal can be scoped to it), ~50 synthetic guards and one
// `employee_document_events` row per guard, inserted DIRECTLY with an explicit `created_at` (plan F10: the stamps must be
// exactly the chosen ones, so this does not go through doc201_manual_record_write).
//
// What the Renewed lists must show (DB rule `doc201_is_renewal`, TS twin `isHandRenewal`): kind = 'renewed', or kind =
// 'manual_edit' with old_expiry < D <= new_expiry where D = the Manila calendar day of created_at. Everything else (pre-lapse
// extension, Added = old NULL, Cleared = new NULL, past -> past, a created_at one second before Manila midnight, other
// kinds, inactive employees) must stay out. Every row is its own synthetic guard (E2E-RW ...), so the spec identifies rows by
// name, never by position or React key.
//
// Constraints respected: chk_ede_source (non-manual kinds need a batch, manual_edit must have none), the unique index
// (batch_id, employee_id, document_type_id), employee_document_events_kind_check.
//
// Idempotent: `seedDoc201Renewed()` purges leftovers of an earlier (killed) run first; `cleanup()` removes everything.

import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { addDaysPHT, phtDayBoundsUtc, todayPHT } from '@/lib/datetime/pht'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { DOC201_DOC_KEYS, type Doc201DocKey } from '@/lib/doc201/expiry'
import { isLocalSupabaseUrl } from './local-url.mjs'

export const RW_CLIENT_ID = 'e2e0d201-0000-4000-8000-000000000001'
export const RW_DETACHMENT_ID = 'e2e0d201-0000-4000-8000-000000000002'
export const RW_BATCH_ID = 'e2e0d201-0000-4000-8000-000000000003'
export const RW_DETACHMENT_NAME = 'E2E-RW Detachment'
/** Every synthetic guard's full_name starts with this (and its guard_code with RW_CODE_PREFIX). */
export const RW_NAME_PREFIX = 'E2E-RW '
export const RW_CODE_PREFIX = 'E2E-RW-'
export const RW_BATCH_FILENAME = 'E2E-RW synthetic batch.xlsx'

export type RenewedWindow = 7 | 14 | 30
export const RENEWED_WINDOWS: readonly RenewedWindow[] = [7, 14, 30]

type EventKind = 'renewed' | 'manual_edit' | 'newly_expired' | 'new_record'

export type RwEventPlan = {
  /** Unique within the plan; also the guard_code suffix. */
  code: string
  /** The synthetic guard's full_name, unique within the plan. */
  name: string
  kind: EventKind
  typeKey: Doc201DocKey
  oldExpiry: string | null
  newExpiry: string | null
  /** UTC ISO timestamp written to created_at. */
  createdAt: string
  /** The Renewed-list windows (days) in which this event must appear; [] = must never appear. */
  appearsIn: readonly RenewedWindow[]
  /** True for a hand renewal (shows "by hand" / "via hand edit"). */
  hand: boolean
  /** employees.status; anything but an inactive status unless the row tests the inactive filter. */
  status: string
}

/**
 * The whole dataset, relative to `today` (a Manila date). Pure, so the spec can call it too.
 *
 * Counts per window: 12 renewed + 14 hand + 1 "late" Manila-midnight hand renewal = 27 within 7 days; +1 (10 days old) = 28
 * within 14; +1 (20 days old) = 29 within 30. Every window therefore spans three server pages of 10 (the default page size).
 */
export function buildRwPlan(today: string): RwEventPlan[] {
  const plan: RwEventPlan[] = []
  const day = (n: number) => addDaysPHT(today, -n)
  const typeKey = (i: number): Doc201DocKey => DOC201_DOC_KEYS[i % DOC201_DOC_KEYS.length]
  const pad = (i: number) => String(i).padStart(2, '0')
  const IN_ALL: readonly RenewedWindow[] = [7, 14, 30]

  // 12 `renewed` events (a biweekly import). Six share each of two created_at values: a bulk import stamps many events
  // with the SAME created_at, which is exactly what the (created_at desc, id asc) tiebreak has to keep page-stable.
  // R01 and R02 have no old expiry (a first-time record the import counts as renewed).
  for (let i = 1; i <= 12; i++) {
    const d = day(i % 2 === 0 ? 2 : 4)
    plan.push({
      code: `R${pad(i)}`, name: `${RW_NAME_PREFIX}Renewed ${pad(i)}`, kind: 'renewed', typeKey: typeKey(i),
      oldExpiry: i <= 2 ? null : addDaysPHT(d, -30), newExpiry: addDaysPHT(d, 150),
      createdAt: `${d}T05:00:00Z`, appearsIn: IN_ALL, hand: false, status: 'on_duty',
    })
  }

  // 14 hand renewals: an EXPIRED document (old < D) moved into the future. H03's old expiry is the day before D (the
  // tightest "already expired" value), H05's new expiry is exactly D (new >= D still counts).
  for (let i = 1; i <= 14; i++) {
    const d = day(1 + (i % 6)) // 1..6 days ago
    plan.push({
      code: `H${pad(i)}`, name: `${RW_NAME_PREFIX}Hand ${pad(i)}`, kind: 'manual_edit', typeKey: typeKey(i + 1),
      oldExpiry: i === 3 ? addDaysPHT(d, -1) : addDaysPHT(d, -10),
      newExpiry: i === 5 ? d : addDaysPHT(d, 180),
      createdAt: `${d}T0${6 + (i % 3)}:00:00Z`, appearsIn: IN_ALL, hand: true, status: 'on_duty',
    })
  }

  // Manila midnight. Both edits are on the same pair of UTC instants a second apart, old_expiry = P (the UTC date of the
  // pair). 15:59:59Z on P is 23:59:59 on Manila day P: old (P) < D (P) is false, so NOT a renewal. 16:00:00Z on P is
  // 00:00:00 on Manila day P+1: old (P) < D (P+1), new >= D, so it IS one.
  const p = day(3)
  plan.push({
    code: 'HLATE', name: `${RW_NAME_PREFIX}Hand Midnight Late`, kind: 'manual_edit', typeKey: typeKey(3),
    oldExpiry: p, newExpiry: addDaysPHT(p, 200), createdAt: `${p}T16:00:00Z`, appearsIn: IN_ALL, hand: true, status: 'on_duty',
  })
  plan.push({
    code: 'XEARLY', name: `${RW_NAME_PREFIX}Excl Midnight Early`, kind: 'manual_edit', typeKey: typeKey(4),
    oldExpiry: p, newExpiry: addDaysPHT(p, 200), createdAt: `${p}T15:59:59Z`, appearsIn: [], hand: true, status: 'on_duty',
  })

  // Window edges: a hand renewal 10 days ago is inside 14d and 30d only; 20 days ago inside 30d only.
  const d10 = day(10)
  plan.push({
    code: 'H10D', name: `${RW_NAME_PREFIX}Hand Ten Days`, kind: 'manual_edit', typeKey: typeKey(5),
    oldExpiry: addDaysPHT(d10, -10), newExpiry: addDaysPHT(d10, 180), createdAt: `${d10}T05:00:00Z`, appearsIn: [14, 30], hand: true, status: 'on_duty',
  })
  const d20 = day(20)
  plan.push({
    code: 'H20D', name: `${RW_NAME_PREFIX}Hand Twenty Days`, kind: 'manual_edit', typeKey: typeKey(6),
    oldExpiry: addDaysPHT(d20, -10), newExpiry: addDaysPHT(d20, 180), createdAt: `${d20}T05:00:00Z`, appearsIn: [30], hand: true, status: 'on_duty',
  })

  // Excluded, all inside every window so only the rule keeps them out.
  const dx = day(2)
  const excl = (code: string, label: string, kind: EventKind, oldExpiry: string | null, newExpiry: string | null, status = 'on_duty'): RwEventPlan => ({
    code, name: `${RW_NAME_PREFIX}Excl ${label}`, kind, typeKey: typeKey(code.length), oldExpiry, newExpiry,
    createdAt: `${dx}T05:00:00Z`, appearsIn: [], hand: kind === 'manual_edit', status,
  })
  plan.push(
    // Still valid when edited (old >= D): an extension, not a renewal.
    excl('XPRE', 'Pre-Lapse Extension', 'manual_edit', addDaysPHT(dx, 20), addDaysPHT(dx, 200)),
    // old expiry == D: not expired yet on the day it was edited.
    excl('XSAMEDAY', 'Expiry Same Day', 'manual_edit', dx, addDaysPHT(dx, 200)),
    excl('XADDED', 'Added', 'manual_edit', null, addDaysPHT(dx, 100)),
    excl('XCLEARED', 'Cleared', 'manual_edit', addDaysPHT(dx, -3), null),
    excl('XPASTPAST', 'Past To Past', 'manual_edit', addDaysPHT(dx, -60), addDaysPHT(dx, -10)),
    excl('XSHORTEN', 'Shortened', 'manual_edit', addDaysPHT(dx, 100), addDaysPHT(dx, 50)),
    excl('XNEWEXP', 'Newly Expired', 'newly_expired', addDaysPHT(dx, 30), addDaysPHT(dx, -1)),
    excl('XNEWREC', 'New Record', 'new_record', null, addDaysPHT(dx, 100)),
    // A qualifying hand renewal for a guard who has since left: the overview/portal drop inactive employees.
    excl('XINACTIVE', 'Resigned Guard', 'manual_edit', addDaysPHT(dx, -10), addDaysPHT(dx, 180), EMPLOYEE_INACTIVE_STATUSES[2]),
  )
  return plan
}

/** Names that must appear in the given window, as a set. */
export function expectedNames(plan: RwEventPlan[], window: RenewedWindow): Set<string> {
  return new Set(plan.filter((e) => e.appearsIn.includes(window)).map((e) => e.name))
}

/** Hand renewals among the expected names for a window. */
export function expectedHandNames(plan: RwEventPlan[], window: RenewedWindow): Set<string> {
  return new Set(plan.filter((e) => e.hand && e.appearsIn.includes(window)).map((e) => e.name))
}

function db(): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? ''
  if (!isLocalSupabaseUrl(url)) throw new Error(`doc201-renewed e2e refuses non-local Supabase: ${url}`)
  return createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY ?? '', { auth: { persistSession: false, autoRefreshToken: false } })
}

type Res = { error: { message: string } | null }

async function purge(s: SupabaseClient): Promise<void> {
  const errs: string[] = []
  const ok = (what: string, r: Res) => { if (r.error) errs.push(`${what}: ${r.error.message}`) }
  // Deleting the employees cascades to their events and records; the batch delete cascades to any event left over.
  ok('delete events of the batch', await s.from('employee_document_events').delete().eq('batch_id', RW_BATCH_ID))
  ok('delete guards', await s.from('employees').delete().like('guard_code', `${RW_CODE_PREFIX}%`))
  ok('delete batch', await s.from('doc201_import_batches').delete().eq('id', RW_BATCH_ID))
  ok('delete detachment_supervisors', await s.from('detachment_supervisors').delete().eq('detachment_id', RW_DETACHMENT_ID))
  ok('delete detachment', await s.from('detachments').delete().eq('id', RW_DETACHMENT_ID))
  ok('delete client', await s.from('clients').delete().eq('id', RW_CLIENT_ID))
  if (errs.length) throw new Error(`doc201-renewed e2e cleanup failed: ${errs.join('; ')}`)
}

/** Renewal events already in the DB (other specs, a dev database) that the overview would also list for `window`. */
async function countOtherRenewals(s: SupabaseClient, window: RenewedWindow): Promise<number> {
  const sinceIso = phtDayBoundsUtc(addDaysPHT(todayPHT(), -window)).gteUtc
  // Same shape as the overview's loadRenewedPage: kind list + computed field + active employees only.
  const { count, error } = await (s as any)
    .from('employee_document_events')
    .select('id, employees!employee_id!inner(status)', { count: 'exact', head: true })
    .in('kind', ['renewed', 'manual_edit'])
    .eq('doc201_is_renewal', true)
    .gte('created_at', sinceIso)
    .not('employees.status', 'in', `(${EMPLOYEE_INACTIVE_STATUSES.join(',')})`)
  if (error) throw new Error(`doc201-renewed seed: baseline count (${window}d) failed: ${error.message}`)
  return count ?? 0
}

export async function seedDoc201Renewed() {
  const s = db()
  await purge(s)
  try {
    const today = todayPHT()
    const plan = buildRwPlan(today)

    // Baseline AFTER the purge and BEFORE inserting: events that are not this fixture's, so the spec can assert
    // `total = baseline + ours` instead of assuming an empty table.
    const baseline = {} as Record<RenewedWindow, number>
    for (const w of RENEWED_WINDOWS) baseline[w] = await countOtherRenewals(s, w)

    const typeRes = await s.from('document_types').select('id, key').in('key', [...DOC201_DOC_KEYS])
    if (typeRes.error) throw new Error(`document_types: ${typeRes.error.message}`)
    const typeId = new Map((typeRes.data ?? []).map((t) => [t.key as string, t.id as string]))
    for (const k of DOC201_DOC_KEYS) if (!typeId.has(k)) throw new Error(`document_types: no row for key ${k} (replay migrations)`)

    const client = await s.from('clients').insert({ id: RW_CLIENT_ID, name: 'E2E-RW Client' })
    if (client.error) throw new Error(`client: ${client.error.message}`)
    // detachments.area is NOT NULL; 'operational' is an active status (same shape as duplicate-stores-seed).
    const det = await s.from('detachments').insert({
      id: RW_DETACHMENT_ID, name: RW_DETACHMENT_NAME, client_id: RW_CLIENT_ID, status: 'operational', area: 'NCR', city: 'Manila',
    })
    if (det.error) throw new Error(`detachment: ${det.error.message}`)

    // The seeded supervisor (seed-db.mjs) supervises this detachment, so the portal can be scoped to it with ?det=.
    const supUserId = process.env.E2E_TEST_SUPERVISOR_ID
    let supervisorLinked = false
    if (supUserId) {
      const sup = await s.from('employees').select('id').eq('user_id', supUserId).maybeSingle()
      if (sup.error) throw new Error(`supervisor employee lookup: ${sup.error.message}`)
      if (sup.data?.id) {
        const link = await s.from('detachment_supervisors').insert({ detachment_id: RW_DETACHMENT_ID, employee_id: sup.data.id })
        if (link.error) throw new Error(`detachment_supervisors: ${link.error.message}`)
        supervisorLinked = true
      }
    }

    const batch = await s.from('doc201_import_batches').insert({
      id: RW_BATCH_ID, status: 'committed', source_filename: RW_BATCH_FILENAME, imported_at: new Date().toISOString(),
    })
    if (batch.error) throw new Error(`batch: ${batch.error.message}`)

    const emps = await s.from('employees').insert(
      plan.map((e) => ({
        full_name: e.name, guard_code: `${RW_CODE_PREFIX}${e.code}`, employee_type: 'guard', status: e.status, detachment_id: RW_DETACHMENT_ID,
      })),
    ).select('id, guard_code')
    if (emps.error) throw new Error(`employees: ${emps.error.message}`)
    const empId = new Map((emps.data ?? []).map((r) => [r.guard_code as string, r.id as string]))

    const events = plan.map((e) => {
      const employee_id = empId.get(`${RW_CODE_PREFIX}${e.code}`)
      if (!employee_id) throw new Error(`employees: no row back for ${e.code}`)
      return {
        employee_id,
        document_type_id: typeId.get(e.typeKey)!,
        kind: e.kind,
        old_expiry: e.oldExpiry,
        new_expiry: e.newExpiry,
        created_at: e.createdAt,
        // chk_ede_source: a manual_edit carries no batch; every other kind needs one.
        batch_id: e.kind === 'manual_edit' ? null : RW_BATCH_ID,
        submission_id: null,
      }
    })
    const ins = await s.from('employee_document_events').insert(events)
    if (ins.error) throw new Error(`employee_document_events: ${ins.error.message}`)

    return {
      today, plan, baseline, supervisorLinked,
      detachmentId: RW_DETACHMENT_ID,
      cleanup: () => purge(s),
    }
  } catch (e) {
    try { await purge(s) } catch (c) { throw new Error(`${(e as Error).message}\n(and the cleanup also failed) ${(c as Error).message}`) }
    throw e
  }
}
