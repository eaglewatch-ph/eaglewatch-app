import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const { requireAdmin, access, load } = vi.hoisted(() => ({ requireAdmin: vi.fn(), access: vi.fn(), load: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireAdmin: () => requireAdmin() }))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: () => access(),
  canViewSection: (a: { clients?: boolean } | null) => !!a?.clients,
}))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/datetime/pht', async (orig) => ({ ...(await orig<typeof import('@/lib/datetime/pht')>()), todayPHT: () => '2026-10-14' }))
vi.mock('../load-shift-changes', () => ({ loadShiftChangeFeed: (...a: unknown[]) => load(...a) }))

import { GET } from './route'

const req = (qs = '') => new NextRequest(`http://localhost/dashboard/admin/clients/idof/shift-changes/export${qs}`)
const row = {
  id: 'a1', changedAt: '2026-10-05T02:00:00Z', detachmentId: 'd1', detachmentName: 'Alpha Store', detachmentFound: true,
  detachmentCode: 'C-1', clientName: 'Client A', changer: { name: 'Sally', kind: 'sa' },
  changes: [{ field: 'duty_ds_start', label: 'Day shift start', from: '06:00', to: '07:00' }], reviewable: true, review: null,
}

beforeEach(() => {
  vi.clearAllMocks()
  access.mockResolvedValue({ clients: true })
  load.mockResolvedValue({ rows: [row], clients: [], truncated: false, scanned: 1, needsReviewCount: 1 })
})

describe('shift-changes export route', () => {
  it('is 403 without the Clients view (and reads nothing)', async () => {
    access.mockResolvedValue({ clients: false })
    expect((await GET(req())).status).toBe(403)
    expect(load).not.toHaveBeenCalled()
  })
  it('returns the CSV with the dated filename and passes the page filters through (all rows, not one page)', async () => {
    const res = await GET(req('?from=2026-10-01&to=2026-10-09&by=any&review=all&q=alpha&page=3'))
    expect(res.headers.get('Content-Type')).toContain('text/csv')
    expect(res.headers.get('Content-Disposition')).toBe('attachment; filename="shift-time-changes-2026-10-14.csv"')
    expect(load.mock.calls[0][1]).toMatchObject({ from: '2026-10-01', to: '2026-10-09', by: 'any', review: 'all', q: 'alpha' })
    const text = await res.text()
    expect(text.split('\r\n')[0]).toContain('When (PHT)')
    expect(text).toContain('Alpha Store')
  })
  it('honours the review filter the page link always sends (review=reviewed, default needs)', async () => {
    await GET(req('?review=reviewed'))
    expect(load.mock.calls[0][1]).toMatchObject({ review: 'reviewed' })
    await GET(req())
    expect(load.mock.calls[1][1]).toMatchObject({ review: 'needs' })
  })
  it('adds the cap note when the scan was truncated', async () => {
    load.mockResolvedValue({ rows: [row], clients: [], truncated: true, scanned: 5000, needsReviewCount: 1 })
    expect(await (await GET(req())).text()).toContain('5,000')
  })
  it('a failed read is a 500 with a fixed message, never the DB text', async () => {
    load.mockRejectedValue(new Error('secret'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await GET(req())
    expect(res.status).toBe(500)
    expect(await res.text()).not.toContain('secret')
  })
})
