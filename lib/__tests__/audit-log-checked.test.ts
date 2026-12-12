import { describe, expect, it, vi, beforeEach } from 'vitest'
const insert = vi.fn()
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: () => ({ insert }) }), hasAdminClient: () => true }))
vi.mock('next/headers', () => ({ headers: async () => new Map() }))
import { logAuditEventChecked, logAuditEvent } from '@/lib/audit-log'

beforeEach(() => { insert.mockReset(); vi.spyOn(console, 'error').mockImplementation(() => {}) })
describe('logAuditEventChecked', () => {
  it('true when the row is written', async () => {
    insert.mockResolvedValue({ error: null })
    await expect(logAuditEventChecked({ action: 'client.ids.import', actor: { id: 'u' } })).resolves.toBe(true)
  })
  it('false when the insert fails; logAuditEvent still never throws', async () => {
    insert.mockResolvedValue({ error: { message: 'x' } })
    await expect(logAuditEventChecked({ action: 'client.ids.import', actor: { id: 'u' } })).resolves.toBe(false)
    await expect(logAuditEvent({ action: 'client.ids.import', actor: { id: 'u' } })).resolves.toBeUndefined()
  })
})
