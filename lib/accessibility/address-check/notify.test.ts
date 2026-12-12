import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ notifyAdmins: vi.fn() }))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: h.notifyAdmins }))

import { notifyHrFlagOpened } from './notify'

const IDS = { caseId: 'case-1', checkId: 'check-1' }

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('notifyHrFlagOpened', () => {
  it('sends the registry kind with ids only (no address, no note) and reports success', async () => {
    h.notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'r1', emailSent: true })
    await expect(notifyHrFlagOpened(IDS)).resolves.toBe(true)
    const arg = h.notifyAdmins.mock.calls[0][0]
    expect(arg.type).toBe('accessibility_address_flag_opened')
    expect(arg.resourceId).toBe('case-1')
    expect(JSON.stringify(arg)).not.toMatch(/street|barangay|note/i)
  })

  it('a send that resolves with nothing delivered (switched off, or insert and email both failed) reports false, not success', async () => {
    h.notifyAdmins.mockResolvedValue({ inAppExpected: false, inAppRowId: null, skipped: 'disabled', emailSent: false })
    await expect(notifyHrFlagOpened(IDS)).resolves.toBe(false)
    h.notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: null, emailSent: false })
    await expect(notifyHrFlagOpened(IDS)).resolves.toBe(false)
  })

  it('a failing send is logged with a constant message and allowlisted ids, and never thrown (a flag that already committed must not turn into an error for the supervisor)', async () => {
    h.notifyAdmins.mockRejectedValue(new Error('smtp down: 12 Rizal St, Barangay Uno'))
    await expect(notifyHrFlagOpened(IDS)).resolves.toBe(false)
    expect(console.error).toHaveBeenCalledTimes(1)
    const logged = JSON.stringify((console.error as unknown as { mock: { calls: unknown[][] } }).mock.calls[0])
    expect(logged).toContain('[accessibility/address-check] HR flag notification failed')
    expect(logged).toContain('case-1')
    expect(logged).not.toContain('Rizal')
  })
})
