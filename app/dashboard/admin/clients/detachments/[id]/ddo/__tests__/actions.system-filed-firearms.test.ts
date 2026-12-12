import { describe, it, expect, vi, beforeEach } from 'vitest'
import { SYSTEM_ACTOR_ID } from '@/lib/system-actor'
import { KEEP_NON_SYSTEM_FILED_AOS_OR, isSystemFiledAo } from '@/lib/movements/system-filed'

// The DDO firearm cells come from the guard's newest assignment order. A system-filed AO
// (the roster import's returns, the stale-leave sweep's closers) carries no AO paperwork,
// so it must never be that source — even when it is the newest AO on file.

const m = vi.hoisted(() => ({
  aoRows: [] as Array<Record<string, unknown>>,
  orFilters: [] as string[],
  inserted: null as { snapshot: { roster: Array<{ employeeId: string; firearm: Record<string, string> }> } } | null,
}))

function from(table: string) {
  let rows: Array<Record<string, unknown>> =
    table === 'employees' ? [{ id: 'g1', full_name: 'Guard One', position: 'Security Guard', status: 'on_duty', employee_type: 'guard' }]
    : table === 'guard_movement_reports' ? [...m.aoRows]
    : table === 'detachments' ? [{ name: 'Det One', ddo_shift_hours: 12 }]
    : []
  const b: Record<string, unknown> = {}
  for (const k of ['select', 'eq', 'neq', 'in', 'is', 'not', 'gte', 'lte', 'order', 'limit']) b[k] = () => b
  b.or = (filter: string) => {
    if (table === 'guard_movement_reports') {
      m.orFilters.push(filter)
      if (filter === KEEP_NON_SYSTEM_FILED_AOS_OR) rows = rows.filter((r) => !isSystemFiledAo(r))
    }
    return b
  }
  b.insert = (payload: unknown) => { if (table === 'detachment_ddos') m.inserted = payload as typeof m.inserted; return b }
  b.maybeSingle = () => Promise.resolve({ data: rows[0] ?? null, error: null })
  b.single = () => Promise.resolve({ data: { id: 'ddo-1' }, error: null })
  b.then = (resolve: (v: unknown) => void) =>
    resolve({ data: rows, error: null, count: table === 'detachment_ddos' ? 0 : undefined })
  return b
}

vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from }) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: async () => ({ ok: true }) }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: async () => {}, AUDIT_ACTIONS: { ddo: { generate: 'ddo.generate' } } }))
vi.mock('@/lib/ddo/regen', () => ({ resolveOpenRegenRequests: async () => {} }))
vi.mock('@/lib/supabase/chunked-in', () => ({
  selectInChunks: async (ids: string[], fn: (chunk: string[]) => PromiseLike<{ data: unknown[] | null }>) =>
    (await fn(ids)).data ?? [],
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { createDetachmentDdo } from '../actions'

const FIREARM = (n: string) => ({
  ao_firearm_kind: `kind-${n}`, ao_firearm_make_cal: `make-${n}`, ao_firearm_serial: `serial-${n}`, ao_firearm_lic_validity: `valid-${n}`,
})
// Rows arrive newest-first (the query orders effective_date desc); the system-filed one is newest.
const sysAo = { guard_id: 'g1', movement_type: 'assignment_order', submitted_by: SYSTEM_ACTOR_ID, ...FIREARM('system') }
const realAo = { guard_id: 'g1', movement_type: 'assignment_order', submitted_by: 'user-1', ...FIREARM('real') }

beforeEach(() => {
  m.orFilters.length = 0
  m.inserted = null
})

describe('DDO firearm source skips system-filed assignment orders', () => {
  it('uses the newest REAL AO even when a newer system-filed AO exists', async () => {
    m.aoRows = [sysAo, realAo]
    await createDetachmentDdo({ from } as never, { detachmentId: 'det-1', issuedDate: '2026-11-05', periodMonth: '2026-11', actorId: 'u1' })
    expect(m.inserted?.snapshot.roster[0].firearm).toEqual({
      kind: 'kind-real', makeCal: 'make-real', serial: 'serial-real', validity: 'valid-real',
    })
    expect(m.orFilters).toContain(KEEP_NON_SYSTEM_FILED_AOS_OR)
  })

  it('a guard whose only AO is system-filed shows the unarmed dashes', async () => {
    m.aoRows = [sysAo]
    await createDetachmentDdo({ from } as never, { detachmentId: 'det-1', issuedDate: '2026-11-05', periodMonth: '2026-11', actorId: 'u1' })
    expect(m.inserted?.snapshot.roster[0].firearm).toEqual({ kind: '—', makeCal: '—', serial: '—', validity: '—' })
  })

  it('an AO with no submitter still counts as a real AO', async () => {
    m.aoRows = [{ ...realAo, submitted_by: null }]
    await createDetachmentDdo({ from } as never, { detachmentId: 'det-1', issuedDate: '2026-11-05', periodMonth: '2026-11', actorId: 'u1' })
    expect(m.inserted?.snapshot.roster[0].firearm.kind).toBe('kind-real')
  })
})
