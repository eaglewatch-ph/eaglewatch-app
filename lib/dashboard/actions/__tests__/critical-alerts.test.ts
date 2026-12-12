// lib/dashboard/actions/__tests__/critical-alerts.test.ts
//
// Since migration 20261224100400_audit_impersonation_deny_all every session-client SELECT of
// audit_log is refused. The Critical Alerts pill counted blocked actions through the session
// client, so the error was downgraded to 0 and the "Blocked actions" signal could never fire.
// The count must come from the admin client (requireAdmin-gated).

import { describe, it, expect, vi, beforeEach } from 'vitest'

let adminAvailable = true
const sessionAuditTouched = vi.fn()

vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => ({ id: 'u-admin' })) }))

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: (table: string) => {
      const chain: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'lt', 'is', 'ilike', 'gte']) chain[m] = () => chain
      chain.then = (res: (v: unknown) => unknown) => {
        if (table === 'audit_log') {
          sessionAuditTouched()
          return res({ error: { message: 'permission denied' }, count: null })
        }
        return res({ error: null, count: 0 })
      }
      return chain
    },
    rpc: async () => ({ error: null, data: [] }),
  })),
}))

vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => adminAvailable,
  createAdminClient: () => ({
    from: (table: string) => {
      const chain: Record<string, unknown> = {}
      for (const m of ['select', 'ilike', 'gte']) chain[m] = () => chain
      chain.then = (res: (v: unknown) => unknown) =>
        res(table === 'audit_log' ? { error: null, count: 3 } : { error: { message: 'wrong table' }, count: null })
      return chain
    },
  }),
}))

import { getCriticalAlertsSummary } from '../critical-alerts'

beforeEach(() => {
  adminAvailable = true
  sessionAuditTouched.mockClear()
})

describe('getCriticalAlertsSummary blocked-actions signal', () => {
  it('counts blocked audit rows through the admin client, so the pill goes amber', async () => {
    const summary = await getCriticalAlertsSummary()
    const lock = summary.signals.find((s) => s.key === 'blocked-actions')
    expect(lock?.count).toBe(3)
    expect(lock?.label).toBe('Blocked actions')
    // The pill must link to the audit log filtered to the same `%blocked%` rows it counts, in the same 24 h window: without
    // hours=24 the link opens every blocked action ever logged and the page total disagrees with the pill count.
    expect(lock?.href).toBe('/dashboard/admin/audit-log?q=%25blocked&hours=24')
    expect(summary.state).toBe('amber')
    expect(sessionAuditTouched).not.toHaveBeenCalled()
  })

  it('degrades to 0 (green) when the service-role key is not configured', async () => {
    adminAvailable = false
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const summary = await getCriticalAlertsSummary()
    expect(summary.signals.find((s) => s.key === 'blocked-actions')?.count).toBe(0)
    expect(summary.state).toBe('green')
    expect(sessionAuditTouched).not.toHaveBeenCalled()
    warn.mockRestore()
  })
})
