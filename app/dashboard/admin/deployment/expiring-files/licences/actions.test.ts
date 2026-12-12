import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ access: vi.fn(), run: vi.fn(), audit: vi.fn(), rows: vi.fn() }))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/rate-limit/wrap', () => ({ withRateLimit: (_n: unknown, fn: (u: { id: string }, ...a: any[]) => unknown) => (...a: any[]) => fn({ id: 'u' }, ...a) }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/admin-rbac/access', async (orig) => ({ ...(await orig<typeof import('@/lib/admin-rbac/access')>()), getAdminAccess: h.access }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ marker: 'admin' }), hasAdminClient: () => true }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: h.audit }))
vi.mock('@/lib/doc201/licence-notify-now', () => ({ runLicenceNotifyNow: h.run }))
vi.mock('@/lib/doc201/licence-list', async (orig) => ({ ...(await orig<typeof import('@/lib/doc201/licence-list')>()), loadAllLicenceRows: h.rows }))

import { LicenceNoticeBusyError } from '@/lib/doc201/licence-notice-sweep'
import { notifyLicencesNow, listedLicenceIds } from './actions'

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const base = { userId: 'u-admin', roles: ['admin'], isSuperAdmin: false, isDepartmentManager: false, isAdmin: true, isActive: true, classifications: ['hr'], managerClassifications: [] }
const EDIT = { ...base, restrictions: new Set<string>() }
const VIEW_ONLY = { ...base, restrictions: new Set(['hr:deployment:write']) }
const NO_VIEW = { ...base, restrictions: new Set(['hr:deployment:read', 'hr:deployment:write']) }

beforeEach(() => {
  vi.clearAllMocks()
  h.access.mockResolvedValue(EDIT)
  h.run.mockImplementation(async (_sb: unknown, i: { employeeIds: string[] }) => ({ batchKey: 'manual:x', results: i.employeeIds.map((employeeId) => ({ employeeId, status: 'sent', guardDelivered: true, oversightDelivered: true })) }))
})

describe('notifyLicencesNow (admin)', () => {
  it('throws without admin access and for a view-only admin; nothing runs', async () => {
    h.access.mockResolvedValue(null)
    await expect(notifyLicencesNow([id(1)])).rejects.toThrow()
    h.access.mockResolvedValue({ ...EDIT, isAdmin: false, roles: [] })
    await expect(notifyLicencesNow([id(1)])).rejects.toThrow()
    h.access.mockResolvedValue(VIEW_ONLY)
    await expect(notifyLicencesNow([id(1)])).rejects.toThrow()
    expect(h.run).not.toHaveBeenCalled()
  })

  it('1..50 distinct ids: 51 is refused with the fixed text, none is refused too', async () => {
    expect(await notifyLicencesNow(Array.from({ length: 51 }, (_, i) => id(i + 1)))).toEqual({ error: 'Notify at most 50 guards at a time.' })
    expect(await notifyLicencesNow([])).toEqual({ error: 'Tick at least one guard.' })
    expect('error' in (await notifyLicencesNow(['not-an-id']))).toBe(true)
    expect(h.run).not.toHaveBeenCalled()
  })

  it('sends for the edit-capable admin, returns the results and the summary, and logs ONE audit event', async () => {
    const res = await notifyLicencesNow([id(1), id(2), id(2)])
    expect(h.run).toHaveBeenCalledWith({ marker: 'admin' }, expect.objectContaining({ actorUserId: 'u-admin', employeeIds: [id(1), id(2)] }))
    expect(res).toMatchObject({ ok: true, data: { summary: "Sent for 2 guards (2 to the supervisor or HR, 2 on the guard's own account)." } })
    expect(h.audit).toHaveBeenCalledTimes(1)
    expect(h.audit).toHaveBeenCalledWith({ action: 'doc201_licence.notify_now', resourceType: 'employees', metadata: { batch_key: 'manual:x', count: 2, sent: 2, queued: 0, refused: 0 } })
  })

  it('an email-only registry whose email did not go out is "not sent", never "Sent"', async () => {
    h.run.mockResolvedValue({ batchKey: 'manual:x', results: [{ employeeId: id(1), status: 'not_sent' }] })
    const res = await notifyLicencesNow([id(1)])
    expect(res).toMatchObject({ ok: true, data: { summary: '1 not sent (no account or email to reach for this notice).' } })
  })

  it('the advisory-lock timeout is the busy message (no audit); any other failure is a fixed text', async () => {
    h.run.mockRejectedValue(new LicenceNoticeBusyError())
    expect(await notifyLicencesNow([id(1)])).toEqual({ error: 'The daily notice run is busy. Try again in a minute.' })
    h.run.mockRejectedValue(new Error('secret detail'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await notifyLicencesNow([id(1)])).toEqual({ error: 'Could not send the notices. Try again in a minute.' })
    expect(h.audit).not.toHaveBeenCalled()
  })
})

describe('listedLicenceIds (admin)', () => {
  it('needs the deployment VIEW right (throws otherwise) and returns only the ids still in the filtered list', async () => {
    h.access.mockResolvedValue(NO_VIEW)
    await expect(listedLicenceIds({}, [id(1)])).rejects.toThrow()
    h.access.mockResolvedValue(VIEW_ONLY)
    h.rows.mockResolvedValue([{ employeeId: id(1) }, { employeeId: id(3) }])
    expect(await listedLicenceIds({ window: 'expired' }, [id(1), id(2)])).toEqual({ ok: true, data: [id(1)] })
    expect(h.rows).toHaveBeenCalledWith({ marker: 'admin' }, expect.any(String), expect.objectContaining({ expiredOnly: true }), { all: true })
  })

  it('window=nodate passes through: the drift check reads the no-date list (same gates), so a ticked guard who got a date is reported gone', async () => {
    h.access.mockResolvedValue(VIEW_ONLY)
    h.rows.mockResolvedValue([{ employeeId: id(1) }])
    expect(await listedLicenceIds({ window: 'nodate' }, [id(1), id(2)])).toEqual({ ok: true, data: [id(1)] })
    expect(h.rows).toHaveBeenCalledWith({ marker: 'admin' }, expect.any(String), expect.objectContaining({ noDate: true, expiredOnly: false, from: null, to: null }), { all: true })
    h.access.mockResolvedValue(NO_VIEW)
    await expect(listedLicenceIds({ window: 'nodate' }, [id(1)])).rejects.toThrow()
  })

  it('refuses more than 200 ids', async () => {
    expect('error' in (await listedLicenceIds({}, Array.from({ length: 201 }, (_, i) => id(i))))).toBe(true)
  })
})
