import { describe, it, expect, vi, beforeEach } from 'vitest'
import { SYSTEM_ACTOR_ID } from '@/lib/system-actor'
import { KEEP_NON_SYSTEM_FILED_AOS_OR, SYSTEM_FILED_ARRIVAL_REFUSAL, isSystemFiledAo } from '@/lib/movements/system-filed'

// A system-filed assignment order (the roster import's new returns AND the stale-leave
// sweep's closing AOs; owner Q1, 2026-11-05) is bookkeeping: it creates no arrival
// obligation and accepts no arrival sound-off.

const AO_BASE = {
  guard_id: 'guard-1',
  detachment_id: 'det-1',
  effective_date: '2026-06-10',
  reviewed_at: '2026-06-09T00:00:00Z',
  ao_shift: 'DS',
  shift: null,
  ao_sounded_off: false,
  ao_sounded_off_at: null,
  arrival_overdue_notified_at: null,
  arrival_reminder_sent_at: null,
  arrival_escalated_notified_at: null,
  arrival_escalation_supervisor_at: null,
  guard: { full_name: 'Guard One', guard_code: 'G1', user_id: null },
  detachment: {
    name: 'Det One',
    duty_ds_start: '06:00',
    duty_ns_start: '18:00',
    is_arrival_soundoff_enabled: true,
    arrival_grace_minutes: null,
    arrival_reminder_minutes: null,
    arrival_escalation_tier1_minutes: null,
    arrival_escalation_tier2_minutes: null,
  },
  movement_type: 'assignment_order',
  review_status: 'acknowledged',
}

const m = vi.hoisted(() => ({
  user: { id: 'sup-1' } as { id: string } | null,
  aoRows: [] as Array<Record<string, unknown>>,
  /** Every `.or()` filter applied to a guard_movement_reports query. */
  orFilters: [] as string[],
  inserts: [] as Array<{ table: string; payload: unknown }>,
}))

// The fake applies the one filter this suite cares about the way PostgREST would: it removes
// system-actor AO/borrowed rows when handed the shared KEEP filter, nothing else.
function builder(table: string) {
  let rows: Array<Record<string, unknown>> =
    table === 'detachments' ? [{ id: 'det-1', is_arrival_soundoff_enabled: true, status: 'active' }]
    : table === 'guard_movement_reports' ? [...m.aoRows]
    : []
  const b: Record<string, unknown> = {}
  for (const k of ['select', 'eq', 'neq', 'in', 'is', 'not', 'gte', 'lte', 'order', 'limit', 'range']) b[k] = () => b
  b.eq = (col: string, val: unknown) => {
    if (table === 'guard_movement_reports' && col === 'id') rows = rows.filter((r) => r.id === val)
    return b
  }
  b.or = (filter: string) => {
    if (table === 'guard_movement_reports') {
      m.orFilters.push(filter)
      if (filter === KEEP_NON_SYSTEM_FILED_AOS_OR) rows = rows.filter((r) => !isSystemFiledAo(r))
    }
    return b
  }
  b.insert = (payload: unknown) => { m.inserts.push({ table, payload }); return b }
  b.maybeSingle = () => Promise.resolve({ data: rows[0] ?? null, error: null })
  b.single = () => Promise.resolve({ data: table === 'deployment_soundoffs' ? { id: 'so-new' } : (rows[0] ?? null), error: null })
  b.then = (resolve: (v: unknown) => void) => resolve({ data: rows, error: null })
  return b
}

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: (t: string) => builder(t) }) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: m.user } }) },
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { status: 'active', roles: ['admin'] } }) }) }),
    }),
  }),
}))
vi.mock('@/lib/deployment-soundoff/enabled', () => ({
  isArrivalSoundoffGloballyEnabled: () => true,
  isArrivalSoundoffEnabledForDetachment: () => true,
  arrivalSoundoffLaunchDate: () => '2026-01-01',
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => ({ ok: true }) })) // the Deployment-edit gate is covered in record-revalidate.test.ts
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => ({ allowed: true }),
  rateLimitError: () => new Error('rate limited'),
}))
vi.mock('@/lib/auth', () => ({ findEmployeeIdForUserRead: async (supabase: unknown, userId: string) => ({ employeeId: await (await import('@/lib/auth')).findEmployeeIdForUser(supabase, userId), readFailed: false }), findEmployeeIdForUser: async () => 'emp-admin' }))
vi.mock('@/lib/dtr-scope', () => ({ getAccessibleDetachmentIds: async () => ['det-1'], getAccessibleDetachmentScope: async () => ({ ids: ['det-1'], readFailed: false }) }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: async () => {}, AUDIT_ACTIONS: { arrival: { record: 'arrival.record' } } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { getArrivalObligations } from '@/lib/deployment-soundoff/read'
import { recordDeploymentSoundoff } from '@/lib/deployment-soundoff/record'

const humanAo = { ...AO_BASE, id: 'ao-human', submitted_by: 'user-1' }
const importAo = { ...AO_BASE, id: 'ao-import', submitted_by: SYSTEM_ACTOR_ID,
  notes: 'Auto-filed by roster reseed — sheet moved status on_sick_leave → on_duty' }
const sweepAo = { ...AO_BASE, id: 'ao-sweep', submitted_by: SYSTEM_ACTOR_ID,
  notes: 'Auto-filed: closes overdue on_sick_leave (due back 2026-06-01)' }
const nullSubmitterAo = { ...AO_BASE, id: 'ao-null', submitted_by: null }

beforeEach(() => {
  m.user = { id: 'sup-1' }
  m.aoRows = [humanAo, importAo, sweepAo, nullSubmitterAo]
  m.orFilters.length = 0
  m.inserts.length = 0
})

describe('arrival obligations ignore system-filed assignment orders', () => {
  it('lists real AOs (including one with no submitter) and neither the import\'s nor the sweep\'s', async () => {
    const { rows, total } = await getArrivalObligations({})
    expect(rows.map((r) => r.movementId).sort()).toEqual(['ao-human', 'ao-null'])
    expect(total).toBe(2)
  })

  it('the guard self-view drops them too (the AO query is shared)', async () => {
    const { rows } = await getArrivalObligations({ guardId: 'guard-1' })
    expect(rows.map((r) => r.movementId).sort()).toEqual(['ao-human', 'ao-null'])
  })

  it('applies the shared KEEP filter to the AO query', async () => {
    await getArrivalObligations({})
    expect(m.orFilters).toContain(KEEP_NON_SYSTEM_FILED_AOS_OR)
  })
})

describe('arrival sound-off against a system-filed assignment order', () => {
  it.each([['import', 'ao-import'], ['sweep', 'ao-sweep']])('refuses the %s AO with fixed text and writes nothing', async (_name, id) => {
    const r = await recordDeploymentSoundoff({ movementId: id })
    expect(r).toEqual({ error: SYSTEM_FILED_ARRIVAL_REFUSAL })
    expect(m.inserts).toEqual([])
  })

  it('a real AO passes the system-filed check (control: it reaches the insert)', async () => {
    const r = await recordDeploymentSoundoff({ movementId: 'ao-human' })
    expect(r).not.toEqual({ error: SYSTEM_FILED_ARRIVAL_REFUSAL })
    expect(m.inserts.map((i) => i.table)).toEqual(['deployment_soundoffs'])
  })

  it('an AO with no submitter is not system-filed', async () => {
    await recordDeploymentSoundoff({ movementId: 'ao-null' })
    expect(m.inserts.map((i) => i.table)).toEqual(['deployment_soundoffs'])
  })
})
