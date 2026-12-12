// purgeAuditLogOlderThan's DELETE cutoff for `beforeDate` (a PHT calendar
// date) must be midnight PHT, not midnight UTC. A naive `${beforeDate}T00:00:00Z`
// cutoff is 8h too LATE (it's 8 AM PHT of beforeDate), so it over-deletes: rows
// filed 00:00–07:59 PHT on `beforeDate` itself — which should be kept, since
// they belong to `beforeDate`, not to a day "older than" it — get swept up by
// `.lt('created_at', cutoff)` too. This test pins the exact instant sent to
// Postgres and proves those early-morning rows survive.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { revalidatePath } = vi.hoisted(() => ({ revalidatePath: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath }))

vi.mock('@/lib/audit-log', () => ({
  AUDIT_ACTIONS: { audit: { purge: 'audit.purge' } },
  logAuditEvent: vi.fn(async () => {}),
}))

const profileState = vi.hoisted(() => ({ status: 'active' }))
vi.mock('@/lib/roles', async (orig) => ({
  ...(await orig<typeof import('@/lib/roles')>()),
  hasSuperAdminRole: vi.fn((roles?: string[]) => !!roles?.includes('super_admin')),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    auth: { getUser: vi.fn(async () => ({ data: { user: { id: 'u1' } } })) },
    from: vi.fn(() => ({
      select: vi.fn(() => ({
        eq: vi.fn(() => ({
          maybeSingle: vi.fn(async () => ({ data: { roles: ['super_admin'], status: profileState.status } })),
        })),
      })),
    })),
  })),
}))

const lt = vi.fn(async (_col: string, _cutoff: string) => ({ count: 0, error: null }))
const deleteFn = vi.fn(() => ({ lt }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(() => ({
    from: vi.fn(() => ({ delete: deleteFn })),
  })),
}))

import { createAdminClient } from '@/lib/supabase/admin'
import { logAuditEvent } from '@/lib/audit-log'
import { purgeAuditLogOlderThan } from '@/app/dashboard/admin/audit-log/purge-actions'

describe('purgeAuditLogOlderThan — PHT day cutoff', () => {
  beforeEach(() => {
    revalidatePath.mockClear()
    lt.mockClear()
    deleteFn.mockClear()
    vi.mocked(createAdminClient).mockClear()
    vi.mocked(logAuditEvent).mockClear()
    profileState.status = 'active'
  })

  it('cuts off at midnight PHT (16:00 UTC the prior day), not midnight UTC', async () => {
    const result = await purgeAuditLogOlderThan('2026-06-15')
    expect(result.ok).toBe(true)
    expect(lt).toHaveBeenCalledWith('created_at', '2026-06-14T16:00:00.000Z')
    // PurgeDialog router.refresh()es on success: the action must not also revalidate (one render per click).
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('a row filed at 07:59 AM PHT on beforeDate is kept, not purged as "older than beforeDate"', async () => {
    await purgeAuditLogOlderThan('2026-06-15')
    const cutoff = lt.mock.calls[0][1] as string
    const rowFiledAt0759Pht = new Date('2026-06-14T23:59:00.000Z') // 07:59 AM PHT on 2026-06-15
    // `.lt('created_at', cutoff)` deletes rows strictly before cutoff. This row
    // belongs to beforeDate itself, so cutoff must be <= this instant (row NOT
    // deleted). The naive UTC bound (2026-06-15T00:00:00Z, i.e. 8 AM PHT) sits
    // AFTER this instant and would have wrongly deleted it.
    expect(new Date(cutoff).getTime()).toBeLessThanOrEqual(rowFiledAt0759Pht.getTime())
  })

  it.each(['inactive', 'pending', 'rejected'])('a %s super admin is refused: no delete, no audit row', async (status) => {
    profileState.status = status
    const result = await purgeAuditLogOlderThan('2026-06-15')
    expect(result).toEqual({ ok: false, error: 'Forbidden — Super Admin only' })
    expect(deleteFn).not.toHaveBeenCalled()
    expect(createAdminClient).not.toHaveBeenCalled()
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
})
