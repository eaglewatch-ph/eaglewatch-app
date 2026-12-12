// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { summariseByDetachment, type ChaseGuard } from '@/lib/accessibility/chase'

const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'

const g = (id: string, detachmentId: string | null, bucket: ChaseGuard['bucket']): ChaseGuard => ({
  employeeId: id, guardName: `Guard ${id}`, guardCode: id, detachmentId, detachmentName: detachmentId ? `Det ${detachmentId.slice(0, 2)}` : null,
  bucket, reason: bucket === 'no_account' ? 'no_login' : null, accountIds: [], lastConfirmedAt: null, daysOverdue: null,
})
const guards = [g('a1', A, 'never'), g('a2', A, 'no_account'), g('a3', A, 'expired'), g('b1', B, 'never'), g('n1', null, 'no_account')]

const h = vi.hoisted(() => ({ rendered: [] as any[], gate: vi.fn(), load: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSection: h.gate }))
vi.mock('@/lib/accessibility/chase-loader', async (orig) => ({ ...(await orig<typeof import('@/lib/accessibility/chase-loader')>()), loadChaseGuards: h.load }))
vi.mock('@react-pdf/renderer', () => ({
  renderToBuffer: async (el: unknown) => { h.rendered.push(el); return Buffer.from('%PDF-') },
  Document: () => null, Page: () => null, Text: () => null, View: () => null, Image: () => null, Link: () => null,
  StyleSheet: { create: (s: unknown) => s }, Font: { register: () => {} },
}))
vi.mock('server-only', () => ({}))
vi.mock('react', async (orig) => ({ ...(await orig<typeof import('react')>()), cache: <T,>(fn: T) => fn }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/accessibility/loader', () => ({ getActiveNonAdminProfiles: vi.fn(), loadGuardSignIns: async () => new Map() }))

import { GET } from './route'

const call = (qs = '') => GET(new Request(`http://x/pdf${qs}`))

beforeEach(() => {
  h.rendered.length = 0
  h.gate.mockReset().mockResolvedValue({ isAdmin: true })
  h.load.mockReset().mockResolvedValue({ guards, rows: summariseByDetachment(guards), noAccountTotal: 2 })
})

describe('accessibility chase pack PDF route', () => {
  it('redirects a viewer who is not on the admin tier (a classification-only profile must not read every guard)', async () => {
    h.gate.mockResolvedValue({ isAdmin: false })
    await expect(call()).rejects.toMatchObject({ digest: expect.stringContaining('NEXT_REDIRECT') })
    expect(h.load).not.toHaveBeenCalled()
  })

  it('answers a fixed 400 for a bad det and loads nothing', async () => {
    const res = await call('?det=bogus')
    expect(res.status).toBe(400)
    expect(await res.text()).toBe('Invalid detachment selection.')
    expect(h.load).not.toHaveBeenCalled()
  })

  it('answers 400 for layout=list without a det selection', async () => {
    const res = await call('?layout=list')
    expect(res.status).toBe(400)
    expect(await res.text()).toBe('The one-list PDF needs a detachment selection.')
  })

  it('PDF guard lines equal the table counts for the same selection (the "counts disagree" anti-goal)', async () => {
    const res = await call(`?det=${A},none`)
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Disposition')).toMatch(/accessibility-chase-pack-sel2-\d{4}-\d{2}-\d{2}\.pdf/)
    const data = h.rendered[0].props.data as { detachments: Array<{ name: string; guards: unknown[] }> }
    const tableRows = summariseByDetachment(guards.filter((x) => x.detachmentId === A || x.detachmentId === null))
    expect(data.detachments.map((d) => [d.name, d.guards.length])).toEqual(tableRows.map((r) => [r.detachmentName, r.total]))
  })
})
