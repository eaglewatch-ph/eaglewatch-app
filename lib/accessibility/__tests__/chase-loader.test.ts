import { describe, it, expect, vi } from 'vitest'

vi.mock('server-only', () => ({}))
vi.mock('react', async (orig) => ({ ...(await orig<typeof import('react')>()), cache: <T,>(fn: T) => fn }))
const NOW = Date.parse('2026-11-24T04:00:00Z')
const detachmentRow = vi.hoisted(() => ({ value: null as { id: string; name: string | null } | null }))
const batchEmbed = vi.hoisted(() => ({ value: { batch_number: 2 } as { batch_number: number } | null }))
// Every .select(columns) the loaders issue, so a test can assert the projection (fetchAllRows below runs the query builder it is given).
const selects = vi.hoisted(() => [] as string[])
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({
      select: (cols: string) => {
        selects.push(cols)
        return { in: () => ({}), eq: () => ({ maybeSingle: async () => ({ data: detachmentRow.value, error: null }) }) }
      },
    }),
  }),
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestNow: () => NOW }))
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({
  fetchAllRows: async (build: () => unknown) => (build(), [{
    id: 'e1', full_name: 'Guard One', guard_code: '1', user_id: 'u1', linked_user_ids: [], detachment_id: 'd1',
    is_placeholder: false, detachments: { name: 'Alpha', payroll_batches: batchEmbed.value },
  }]),
}))
vi.mock('../loader', () => ({
  getActiveNonAdminProfiles: async () => ({
    links: new Map(),
    // Confirmed 16 days before the shared request instant: expired only if the classifier uses THAT instant, not the live clock.
    activeAccounts: new Map([['u1', { id: 'u1', isAdmin: false, lastAccessibilityAt: new Date(NOW - 16 * 86_400_000).toISOString() }]]),
  }),
}))

import { filterChaseByDetachments, loadChaseGuards, resolveChaseDetachment, type ChaseData } from '../chase-loader'
import { summariseByDetachment, type ChaseGuard } from '../chase'

const g = (id: string, detachmentId: string | null, bucket: ChaseGuard['bucket']): ChaseGuard => ({
  employeeId: id, guardName: id, guardCode: null, detachmentId, detachmentName: detachmentId ? `Det ${detachmentId}` : null,
  bucket, reason: bucket === 'no_account' ? 'no_login' : null, accountIds: [], lastConfirmedAt: null, daysOverdue: null,
})

const guards = [g('a', 'd1', 'never'), g('b', 'd1', 'expired'), g('c', 'd2', 'no_account'), g('d', null, 'no_account')]
const all: ChaseData = { guards, rows: summariseByDetachment(guards), noAccountTotal: 2 }

describe('filterChaseByDetachments', () => {
  it("keeps the no-detachment row only for 'none'", () => {
    expect(filterChaseByDetachments(all, ['d1']).rows.map((r) => r.key)).toEqual(['d1'])
    expect(filterChaseByDetachments(all, ['none']).rows.map((r) => r.key)).toEqual(['none'])
    expect(filterChaseByDetachments(all, ['d2', 'none']).rows.map((r) => r.key).sort()).toEqual(['d2', 'none'])
    expect(filterChaseByDetachments(all, null)).toBe(all)
  })

  it('rows equal summariseByDetachment(guards) after filtering, so a filtered table cannot disagree with its list', () => {
    const f = filterChaseByDetachments(all, ['d1', 'none'])
    expect(f.guards.map((x) => x.employeeId)).toEqual(['a', 'b', 'd'])
    expect(f.rows).toEqual(summariseByDetachment(f.guards))
    expect(f.noAccountTotal).toBe(1)
  })
})

// Failure caught: the table classified on its own Date.now(), so a guard crossing the 15-day line between two reads of one render had a table count but no list row.
describe('loadChaseGuards', () => {
  it("classifies against the request's shared instant", async () => {
    const data = await loadChaseGuards()
    expect(data.guards).toEqual([expect.objectContaining({ employeeId: 'e1', bucket: 'expired', daysOverdue: 1 })])
  })
})

// Failure caught: the By detachment table's Batch column blank (or the embed dropped) for every detachment.
describe('loadChaseGuards batch number', () => {
  it('selects the payroll_batches(batch_number) embed (the mocked rows above would carry it even if the select lost it)', async () => {
    selects.length = 0
    await loadChaseGuards()
    expect(selects.join(' ')).toContain('payroll_batches(batch_number)')
  })

  it('carries the detachment payroll batch number to its row, and null when the detachment has no batch', async () => {
    expect((await loadChaseGuards()).rows[0]).toMatchObject({ key: 'd1', batchNumber: 2 })
    batchEmbed.value = null
    expect((await loadChaseGuards()).rows[0].batchNumber).toBeNull()
    batchEmbed.value = { batch_number: 2 }
  })
})

// Failure caught: a compliant detachment (no chase row) showed the chip "Detachment: selected", and a UUID that is no detachment kept filtering to nothing.
describe('resolveChaseDetachment', () => {
  const D2 = '22222222-2222-4222-8222-222222222222'
  it('reads the name from the detachments table when the chase rows lack it, and drops an unknown id', async () => {
    detachmentRow.value = { id: D2, name: 'Compliant Site' }
    expect(await resolveChaseDetachment(D2.toUpperCase(), all)).toEqual({ key: D2, name: 'Compliant Site' })
    detachmentRow.value = null
    expect(await resolveChaseDetachment(D2, all)).toBeNull()
    expect(await resolveChaseDetachment('not-a-uuid', all)).toBeNull()
    expect(await resolveChaseDetachment('none', all)).toEqual({ key: 'none', name: 'No detachment' })
  })
})
