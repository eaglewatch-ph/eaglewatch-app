import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ requireSectionEdit: vi.fn(), rpc: vi.fn(), revalidatePath: vi.fn(), logAuditEvent: vi.fn() }))
vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: h.revalidatePath }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => undefined) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: h.requireSectionEdit }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClientAs: () => ({ rpc: h.rpc }) }))
vi.mock('@/lib/audit-log', async (orig) => ({ ...(await orig<typeof import('@/lib/audit-log')>()), logAuditEvent: h.logAuditEvent }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => ({ message: 'slow down' }) }))

import { applyOldSiteValue } from '../old-site-actions'
import { OLD_SITE_ADDRESS_NOT_WRITABLE } from '../old-site-messages'

const EMP = '11111111-1111-4111-8111-111111111111'

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  h.requireSectionEdit.mockResolvedValue({ ok: true, access: { userId: 'u-1' } })
  h.rpc.mockResolvedValue({ data: { ok: true, code: 'ok' }, error: null })
})

describe('applyOldSiteValue', () => {
  // Catches: an address write reaching the database (there is no such function; the app's address is the newer one) or a guessed field name being sent on.
  it('refuses an address and an unknown field with no database call', async () => {
    expect(await applyOldSiteValue({ employeeId: EMP, field: 'address', seenAppValue: 'a', seenOldValue: 'b' })).toEqual({ error: OLD_SITE_ADDRESS_NOT_WRITABLE })
    expect('error' in (await applyOldSiteValue({ employeeId: EMP, field: 'status', seenAppValue: 'a', seenOldValue: 'b' }))).toBe(true)
    expect(h.rpc).not.toHaveBeenCalled()
  })

  // Catches: a read-only HR admin reaching the write (the SQL checks too, but this is the first gate).
  it('stops at the Human Resources edit gate before any database call', async () => {
    h.requireSectionEdit.mockResolvedValue({ ok: false, error: 'read-only' })
    expect(await applyOldSiteValue({ employeeId: EMP, field: 'contact', seenAppValue: 'a', seenOldValue: 'b' })).toEqual({ error: 'read-only' })
    expect(h.rpc).not.toHaveBeenCalled()
  })

  // Catches: the civil write sent with the contact function's argument names (every civil save then refused by the database) or audited as a contact change.
  it('sends each field to its own function with its own argument names and audit action', async () => {
    expect(await applyOldSiteValue({ employeeId: EMP, field: 'contact', seenAppValue: '09000000001', seenOldValue: '09000000002' })).toEqual({ ok: true })
    expect(h.rpc.mock.calls[0][0]).toBe('accessibility_contact_use_old_site')
    expect(h.rpc.mock.calls[0][1]).toEqual({ p_actor: 'u-1', p_employee_id: EMP, p_seen_app_number: '09000000001', p_seen_old_number: '09000000002' })
    expect(h.logAuditEvent.mock.calls[0][0].action).toBe('accessibility.contact_use_old_site')

    expect(await applyOldSiteValue({ employeeId: EMP, field: 'civil_status', seenAppValue: 'single', seenOldValue: 'married' })).toEqual({ ok: true })
    expect(h.rpc.mock.calls[1][0]).toBe('accessibility_civil_use_old_site')
    expect(h.rpc.mock.calls[1][1]).toEqual({ p_actor: 'u-1', p_employee_id: EMP, p_seen_app_value: 'single', p_seen_old_value: 'married' })
    expect(h.logAuditEvent.mock.calls[1][0].action).toBe('accessibility.civil_use_old_site')
    expect(h.revalidatePath).toHaveBeenCalledWith('/dashboard/admin/deployment/accessibility')
  })

  // Catches: a refused write (stale value) audited and revalidated as if it had changed something, or its code shown to the admin.
  it('a refusal says a sentence, audits nothing and revalidates nothing', async () => {
    h.rpc.mockResolvedValue({ data: { ok: false, code: 'stale_old' }, error: null })
    const r = await applyOldSiteValue({ employeeId: EMP, field: 'civil_status', seenAppValue: 'single', seenOldValue: 'married' })
    expect('error' in r && r.error).toMatch(/changed since you opened/)
    expect(h.logAuditEvent).not.toHaveBeenCalled()
    expect(h.revalidatePath).not.toHaveBeenCalled()
  })
})
