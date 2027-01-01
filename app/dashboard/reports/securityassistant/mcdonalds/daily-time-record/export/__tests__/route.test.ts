// The export is a server read with the service role: a supervisor must get nothing, and a covering SA only the dates they cover.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import type { StoreRead, StoreRow } from '@/lib/timesheet/types'
import { GET } from '../route'

const gate = vi.hoisted(() => vi.fn())
const role = vi.hoisted(() => vi.fn())
const loads = vi.hoisted(() => ({ loadTimesheetStores: vi.fn(), loadTimesheetReads: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionView: gate }))
vi.mock('@/lib/timesheet/load', () => loads)
vi.mock('@/lib/auth', () => ({ requireSaOrAdmin: role }))

// The section gate lets every non-admin through; the role gate is what refuses a supervisor.
const signedIn = (as: 'sa' | 'supervisor') => {
  gate.mockResolvedValue({ ok: true, access: { userId: 'u1', roles: [as], isAdmin: false } })
  if (as === 'sa') role.mockResolvedValue({ userId: 'u1', roles: [as], isAdmin: false })
  else role.mockRejectedValue(new Error('Forbidden: SA or admin role required'))
}
const get = () => GET(new NextRequest('http://localhost/export?half=2026-12-01'))

const ROW = {
  id: 's1', name: 'Store One', area: 'NCR', store_group: null, store_group_name: null, type: 'company', compare: false, sas: [],
  level: 'cover', cover_dates: ['2026-12-02'], served: true, checked_at: null,
} as unknown as StoreRow

const READ = {
  detachment_id: 's1', level: 'cover', can_write: false, stamp: null, names: { g1: 'Alpha Guard' }, own_guard_ids: [], usual_shift: {},
  offers: [], answers: {},
  facts: {
    detachment_id: 's1', half_start: '2026-12-01', half_end: '2026-12-15',
    store: {
      id: 's1', status: 'operational', start_date: null, ds_count: null, ns_count: null, duty_ds_start: null, duty_ds_end: null,
      duty_ns_start: null, duty_ns_end: null, shift_cutoff_time: '07:00', client_id: 'c1', dar_owns_hours_from: null,
    },
    idofs: [], served: ['2026-12-02'], roster: [{ guard_id: 'g1', from_date: '2026-12-02', to_date: '2026-12-02', via: 'assigned' }],
    records: [], elsewhere: [], relief: [], days: [], empty_posts: [], requests: [], period: null, silent: [],
  },
} as unknown as StoreRead

beforeEach(() => {
  vi.clearAllMocks()
  loads.loadTimesheetStores.mockResolvedValue([ROW])
  loads.loadTimesheetReads.mockResolvedValue([READ])
})

describe('the export', () => {
  it('gives a supervisor nothing', async () => {
    signedIn('supervisor')
    expect((await get()).status).toBe(403)
    expect(loads.loadTimesheetStores).not.toHaveBeenCalled()
    expect(loads.loadTimesheetReads).not.toHaveBeenCalled()
  })

  it('gives a covering SA the covered dates only, read as themselves', async () => {
    signedIn('sa')
    const res = await get()
    expect(res.status).toBe(200)
    const [header, row] = (await res.text()).split('\r\n')
    expect(header).toBe('SA,Store,Status,Guard,Dec 2,Hours counted')
    expect(row).toBe(',Store One,"Covering, read only",Alpha Guard,?,0')
    expect(loads.loadTimesheetReads).toHaveBeenCalledWith('u1', ['s1'], '2026-12-01')
  })
})
