// A guard who has since resigned / gone AWOL / gone on leave must still be saveable onto a DAR for a
// day they already worked: saveDarEntry polices the SITE and DATE (coverage, period lock, duplicates),
// never the guard's CURRENT employment status. Pins that no employee-status read sits in the save path.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ tables: [] as string[], rpcs: [] as Array<[string, Record<string, unknown>]> }))

vi.mock('@/lib/dar-scope', () => ({ requireSupervisorCoverageOrAdmin: vi.fn(async () => ({ userId: 'u1', role: 'supervisor' })) }))
vi.mock('@/lib/dtr-scope', () => ({ periodLockState: vi.fn(async () => 'open'), periodLockMessage: () => null }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(async () => ({ allowed: true })), rateLimitError: vi.fn(() => ({ message: 'slow down' })) }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(async () => {}), AUDIT_ACTIONS: { dar: { amend: 'dar.amend', entry_saved: 'dar.entry_saved' } } }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(), hasAdminClient: () => false }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => {
    const chain = (): Record<string, unknown> => {
      const c: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'in', 'not']) c[m] = () => c
      c.maybeSingle = async () => ({ data: null, error: null })
      return c
    }
    return {
      from: (t: string) => { h.tables.push(t); return chain() },
      rpc: async (name: string, args: Record<string, unknown>) => {
        h.rpcs.push([name, args])
        return { data: [{ conflict: false, updated_at: '2026-10-09T00:00:00Z', is_late: false }], error: null }
      },
    }
  },
}))

import { saveDarEntry } from '../save-entry'

beforeEach(() => { h.tables = []; h.rpcs = [] })

describe('saveDarEntry and a guard who is no longer assignable', () => {
  const input = {
    detachmentId: 'd1', workDate: '2026-10-03', postId: 'p1', shift: 'DS' as const,
    guardId: '22222222-2222-4222-8222-222222222222', statusCode: 'present',
    timeIn: '2026-10-03T08:00:00+08:00', timeOut: '2026-10-03T20:00:00+08:00', clientUpdatedAt: null,
  }

  it('sends the guard to dar_save_entry_locked without consulting employees', async () => {
    await saveDarEntry(input)
    expect(h.rpcs).toHaveLength(1)
    expect(h.rpcs[0][0]).toBe('dar_save_entry_locked')
    expect(h.rpcs[0][1]).toMatchObject({ p_guard_id: '22222222-2222-4222-8222-222222222222', p_work_date: '2026-10-03', p_detachment_id: 'd1' })
    expect(h.tables).not.toContain('employees')
  })
})
