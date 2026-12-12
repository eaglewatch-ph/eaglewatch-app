import { beforeEach, describe, expect, it, vi } from 'vitest'

// The "Beyond 12 awaiting acknowledgement" card counts supervisor-filed Final reports whose acknowledgement for the viewer's
// department is still empty. Classification -> which ack column the count query filters on.

vi.mock('server-only', () => ({}))
const m = vi.hoisted(() => ({ requireAdmin: vi.fn(), access: vi.fn(), calls: [] as Array<{ op: string; args: unknown[] }>, counts: { is: 4, or: 7 } as { is: number; or: number } }))
vi.mock('@/lib/auth', () => ({ requireAdmin: m.requireAdmin, requireSupervisorOrAdmin: vi.fn() }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: m.access }))
vi.mock('@/lib/offline/queue-handlers', () => ({ isNextRedirect: () => false }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => {
      const q: Record<string, unknown> = {}
      for (const op of ['select', 'eq', 'is', 'or']) {
        q[op] = (...args: unknown[]) => {
          m.calls.push({ op, args })
          if (op === 'is') return Promise.resolve({ count: m.counts.is, error: null })
          if (op === 'or') return Promise.resolve({ count: m.counts.or, error: null })
          return q
        }
      }
      return q
    },
  }),
}))

import { getBeyond12AwaitingAckData } from '../beyond-12-awaiting-ack'

const access = (o: Record<string, unknown> = {}) => ({ isSuperAdmin: false, isDepartmentManager: false, classifications: [], managerClassifications: [], ...o })
const isCalls = () => m.calls.filter((c) => c.op === 'is').map((c) => c.args)

beforeEach(() => {
  m.calls.length = 0
  m.requireAdmin.mockReset().mockResolvedValue({})
  m.access.mockReset()
})

describe('getBeyond12AwaitingAckData', () => {
  it('Post Deployment counts Final supervisor reports without deployment_ack_at and links to the awaiting list', async () => {
    m.access.mockResolvedValue(access({ classifications: ['deployment'] }))
    const data = await getBeyond12AwaitingAckData()
    expect(isCalls()).toEqual([['deployment_ack_at', null]])
    expect(m.calls.filter((c) => c.op === 'eq').map((c) => c.args)).toEqual([['filed_via', 'supervisor'], ['stage', 'final']])
    expect(m.calls.find((c) => c.op === 'select')?.args[1]).toEqual({ count: 'exact', head: true })
    expect(data).toMatchObject({ heroNum: 4, viewAllHref: '/dashboard/reports/beyond-12-hours?awaiting=deployment' })
  })

  it('Manhour counts manhour_ack_at', async () => {
    m.access.mockResolvedValue(access({ classifications: ['manhour'] }))
    const data = await getBeyond12AwaitingAckData()
    expect(isCalls()).toEqual([['manhour_ack_at', null]])
    expect(data.viewAllHref).toBe('/dashboard/reports/beyond-12-hours?awaiting=manhour')
  })

  it('the admin tier sees both counts and the number of reports waiting on either', async () => {
    m.access.mockResolvedValue(access({ isSuperAdmin: true }))
    const data = await getBeyond12AwaitingAckData()
    expect(isCalls()).toEqual([['deployment_ack_at', null], ['manhour_ack_at', null]])
    expect(m.calls.find((c) => c.op === 'or')?.args).toEqual(['deployment_ack_at.is.null,manhour_ack_at.is.null'])
    expect(data.heroNum).toBe(7)
    // the main link opens the list filtered by the same either-department predicate the count uses
    expect(data.viewAllHref).toBe('/dashboard/reports/beyond-12-hours?awaiting=any')
    expect(data.items.map((i) => i.href)).toEqual([
      '/dashboard/reports/beyond-12-hours?awaiting=deployment',
      '/dashboard/reports/beyond-12-hours?awaiting=manhour',
    ])
  })

  it('a caller who is not an admin is refused', async () => {
    m.requireAdmin.mockRejectedValue(new Error('Forbidden'))
    await expect(getBeyond12AwaitingAckData()).rejects.toThrow('Forbidden')
    expect(m.calls).toEqual([])
  })

  it('an admin holding neither department is refused without querying', async () => {
    m.access.mockResolvedValue(access({ classifications: ['accounting'] }))
    await expect(getBeyond12AwaitingAckData()).rejects.toThrow('Forbidden')
    expect(m.calls).toEqual([])
  })
})
