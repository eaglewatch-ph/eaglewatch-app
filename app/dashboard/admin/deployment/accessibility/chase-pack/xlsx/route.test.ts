// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ExcelJS from 'exceljs'
import { summariseByDetachment, type ChaseGuard } from '@/lib/accessibility/chase'

const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'

const g = (id: string, detachmentId: string | null, bucket: ChaseGuard['bucket']): ChaseGuard => ({
  employeeId: id, guardName: `Guard ${id}`, guardCode: id, detachmentId, detachmentName: detachmentId ? `Det ${detachmentId.slice(0, 2)}` : null,
  bucket, reason: bucket === 'no_account' ? 'no_login' : null, accountIds: [], lastConfirmedAt: null, daysOverdue: null,
})
// Confirmed Oct 12, 2026: its 15-day cycle ran out Oct 27, 28 days before the 'now' the loader judged it at.
const expiredGuard: ChaseGuard = { ...g('a3', A, 'expired'), lastConfirmedAt: '2026-10-12T04:00:00Z', daysOverdue: 28 }
const guards = [g('a1', A, 'never'), g('a2', A, 'no_account'), expiredGuard, g('b1', B, 'never'), g('n1', null, 'no_account')]

const h = vi.hoisted(() => ({ gate: vi.fn(), load: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSection: h.gate }))
vi.mock('@/lib/accessibility/chase-loader', async (orig) => ({ ...(await orig<typeof import('@/lib/accessibility/chase-loader')>()), loadChaseGuards: h.load }))
vi.mock('server-only', () => ({}))
vi.mock('react', async (orig) => ({ ...(await orig<typeof import('react')>()), cache: <T,>(fn: T) => fn }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/accessibility/loader', () => ({
  getActiveNonAdminProfiles: vi.fn(),
  // Guard a1 logged in and did not finish; b1 has no sign-in on record since the gate.
  loadGuardSignIns: async () => new Map([
    ['a1', { lastSignInAt: '2026-11-01T00:00:00Z', lastSeenAt: null, lastSignInUnknown: false }],
    ['b1', { lastSignInAt: null, lastSeenAt: null, lastSignInUnknown: false }],
  ]),
}))

import { GET } from './route'

beforeEach(() => {
  h.gate.mockReset().mockResolvedValue({ isAdmin: true })
  h.load.mockReset().mockResolvedValue({ guards, rows: summariseByDetachment(guards), noAccountTotal: 2 })
})

describe('accessibility chase pack Excel route', () => {
  it('the All guards sheet has one row per chase guard, plus a sheet per detachment', async () => {
    const res = await GET(new Request('http://x/xlsx'))
    expect(res.status).toBe(200)
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(Buffer.from(await res.arrayBuffer()) as never)
    const all = wb.getWorksheet('All guards')!
    let rows = 0
    all.eachRow((r, n) => { if (n > 5) rows++ })
    expect(rows).toBe(guards.length)
    expect(wb.worksheets).toHaveLength(1 + 3)
  })

  // Catches: the Excel keeping the old Reason-with-dates layout (or putting the dates under the wrong header).
  it('has the Last confirmed and Expired columns after Status, with the PDF text in a guard row', async () => {
    const res = await GET(new Request('http://x/xlsx'))
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(Buffer.from(await res.arrayBuffer()) as never)
    const all = wb.getWorksheet('All guards')!
    const rows: string[][] = []
    all.eachRow((r, n) => { if (n > 4) rows.push((r.values as unknown[]).slice(1).map((v) => String(v ?? ''))) })
    expect(rows[0]).toEqual(['Detachment', 'Guard', 'Code', 'Status', 'Last confirmed', 'Expired', 'Reason', 'Spoken to'])
    const expired = rows.find((r) => r[1] === 'Guard a3')!
    expect(expired.slice(3)).toEqual(['Expired', 'Oct 12, 2026', 'Oct 27, 2026 · 28 days ago', 'Expired', ''])
    const never = rows.find((r) => r[1] === 'Guard a1')!
    expect(never.slice(3)).toEqual(['Never submitted', '—', '—', "Logged in, didn't finish the form", ''])
    expect(String(all.autoFilter)).toMatch(/:H\d+$/)
  })

  it('answers a fixed 400 for a bad det', async () => {
    const res = await GET(new Request('http://x/xlsx?det=bogus'))
    expect(res.status).toBe(400)
    expect(h.load).not.toHaveBeenCalled()
  })
})
