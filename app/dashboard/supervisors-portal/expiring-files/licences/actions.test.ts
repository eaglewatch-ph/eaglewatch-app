import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ portal: vi.fn(), admin: vi.fn(), run: vi.fn(), audit: vi.fn(), rows: vi.fn(), emps: [] as any[], empsIn: vi.fn() }))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/rate-limit/wrap', () => ({ withRateLimit: (_n: unknown, fn: (u: { id: string }, ...a: any[]) => unknown) => (...a: any[]) => fn({ id: 'u' }, ...a) }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdmin: h.portal }))
vi.mock('@/lib/admin-rbac/access', async (orig) => ({ ...(await orig<typeof import('@/lib/admin-rbac/access')>()), getAdminAccess: h.admin }))
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => true,
  createAdminClient: () => ({ from: () => ({ select: () => ({ in: async (_c: string, ids: string[]) => { h.empsIn(ids); return { data: h.emps, error: null } } }) }) }),
}))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: h.audit }))
vi.mock('@/lib/doc201/licence-notify-now', () => ({ runLicenceNotifyNow: h.run }))
vi.mock('@/lib/doc201/licence-list', async (orig) => ({ ...(await orig<typeof import('@/lib/doc201/licence-list')>()), loadAllLicenceRows: h.rows }))

import { notifyLicencesNow, listedLicenceIds } from './actions'

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const DET_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const DET_X = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const common = { userId: 'u-sup', roles: [] as string[], employeeId: null, detachments: [], clients: [] }
const SUPERVISOR = { ...common, isAdmin: false, isSupervisor: true, detachmentIds: [DET_A], supervisors: [] }
const ADMIN = { ...common, userId: 'u-admin', isAdmin: true, isSupervisor: false, detachmentIds: [DET_A, DET_X], supervisors: [] }
const adm = { userId: 'u-admin', roles: ['admin'], isSuperAdmin: false, isDepartmentManager: false, isAdmin: true, isActive: true, classifications: ['hr'], managerClassifications: [] }
const EDIT = { ...adm, restrictions: new Set<string>() }
const VIEW_ONLY = { ...adm, restrictions: new Set(['hr:deployment:write']) }

beforeEach(() => {
  vi.clearAllMocks()
  h.portal.mockResolvedValue(SUPERVISOR)
  h.admin.mockResolvedValue(EDIT)
  h.emps = [{ id: id(1), detachment_id: DET_A }, { id: id(2), detachment_id: DET_X }]
  h.run.mockImplementation(async (_sb: unknown, i: { employeeIds: string[] }) => ({ batchKey: 'manual:x', results: i.employeeIds.map((employeeId) => ({ employeeId, status: 'queued' })) }))
})

describe('notifyLicencesNow (portal)', () => {
  it('throws when the portal gate throws', async () => {
    h.portal.mockRejectedValue(new Error('Forbidden: supervisor or admin role required'))
    await expect(notifyLicencesNow({}, [id(1)])).rejects.toThrow()
    expect(h.run).not.toHaveBeenCalled()
  })

  it('a supervisor: ids outside their detachments are out_of_scope and SQL never sees them', async () => {
    const res = await notifyLicencesNow({}, [id(1), id(2)])
    expect(h.run).toHaveBeenCalledTimes(1)
    expect(h.run.mock.calls[0][1].employeeIds).toEqual([id(1)])
    expect(res).toMatchObject({ ok: true, data: { results: [{ employeeId: id(1), status: 'queued' }, { employeeId: id(2), status: 'out_of_scope' }] } })
    expect((res as any).data.summary).toBe('1 still sending — will go out with the next daily run (8 am). 1 not in your detachments.')
    expect(h.admin).not.toHaveBeenCalled()
    expect(h.audit).toHaveBeenCalledTimes(1)
  })

  it('every id out of scope: no SQL call at all', async () => {
    h.emps = [{ id: id(2), detachment_id: DET_X }]
    const res = await notifyLicencesNow({}, [id(2)])
    expect(h.run).not.toHaveBeenCalled()
    expect((res as any).data.summary).toBe('1 not in your detachments.')
  })

  it('a view-only admin throws, even with det=<any>', async () => {
    h.portal.mockResolvedValue(ADMIN)
    h.admin.mockResolvedValue(VIEW_ONLY)
    await expect(notifyLicencesNow({ det: DET_X }, [id(2)])).rejects.toThrow()
    h.admin.mockResolvedValue(null)
    await expect(notifyLicencesNow({ det: DET_X }, [id(2)])).rejects.toThrow()
    expect(h.run).not.toHaveBeenCalled()
  })

  it('an edit-capable admin with det=X reaches only the guards of X', async () => {
    h.portal.mockResolvedValue(ADMIN)
    await notifyLicencesNow({ det: DET_X }, [id(1), id(2)])
    expect(h.run.mock.calls[0][1]).toMatchObject({ actorUserId: 'u-admin', employeeIds: [id(2)] })
  })

  it('an admin who named no scope reaches nobody', async () => {
    h.portal.mockResolvedValue(ADMIN)
    const res = await notifyLicencesNow({}, [id(1)])
    expect(h.run).not.toHaveBeenCalled()
    expect((res as any).data.results).toEqual([{ employeeId: id(1), status: 'out_of_scope' }])
  })

  it('51 ids are refused', async () => {
    expect(await notifyLicencesNow({}, Array.from({ length: 51 }, (_, i) => id(i + 1)))).toEqual({ error: 'Notify at most 50 guards at a time.' })
  })
})

describe('listedLicenceIds (portal)', () => {
  it('reads the list for the caller scope only (all:false) and returns the ids still listed', async () => {
    h.rows.mockResolvedValue([{ employeeId: id(1) }])
    expect(await listedLicenceIds({ window: '30' }, [id(1), id(2)])).toEqual({ ok: true, data: [id(1)] })
    expect(h.rows.mock.calls[0][3]).toEqual({ all: false, detachmentIds: [DET_A] })
  })

  it('window=nodate passes through with the same caller scope (all:false), never widened', async () => {
    h.rows.mockResolvedValue([{ employeeId: id(1) }])
    expect(await listedLicenceIds({ window: 'nodate' }, [id(1), id(2)])).toEqual({ ok: true, data: [id(1)] })
    expect(h.rows.mock.calls[0][2]).toMatchObject({ noDate: true })
    expect(h.rows.mock.calls[0][3]).toEqual({ all: false, detachmentIds: [DET_A] })
  })

  it('no scope: nothing is read and nothing is listed', async () => {
    h.portal.mockResolvedValue(ADMIN)
    expect(await listedLicenceIds({}, [id(1)])).toEqual({ ok: true, data: [] })
    expect(h.rows).not.toHaveBeenCalled()
  })
})
