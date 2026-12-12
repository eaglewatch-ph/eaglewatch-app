// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'

// The portal checklist route: same gate as the chase-list PDF. A supervisor gets only their own detachments (404 otherwise, never a 403 that
// confirms the site exists); the projection is read for that one detachment only.
const m = vi.hoisted(() => ({ access: { isAdmin: false, detachmentIds: ['d-own'] }, load: vi.fn(), render: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdmin: async () => m.access }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/doc201/bring-original-load', () => ({ loadBringOriginalLines: m.load }))
vi.mock('@react-pdf/renderer', () => ({ renderToBuffer: m.render, Document: () => null, Page: () => null, Text: () => null, View: () => null, Image: () => null, StyleSheet: { create: (s: unknown) => s }, Font: { register: () => {} } }))

import { GET } from '../route'
import { NextRequest } from 'next/server'

const req = (qs: string) => new NextRequest(`http://localhost/dashboard/supervisors-portal/expiring-files/bring-originals/pdf${qs}`)
beforeEach(() => { vi.resetAllMocks(); m.access = { isAdmin: false, detachmentIds: ['d-own'] }; m.load.mockResolvedValue([]); m.render.mockResolvedValue(Buffer.from('%PDF-x')) })

describe('GET bring-originals pdf (supervisors portal)', () => {
  it('404 without ?det=', async () => {
    expect((await GET(req(''))).status).toBe(404)
    expect(m.load).not.toHaveBeenCalled()
  })
  it('404 for a detachment outside the supervisor\'s scope, before any read', async () => {
    expect((await GET(req('?det=d-other'))).status).toBe(404)
    expect(m.load).not.toHaveBeenCalled()
  })
  it('streams the PDF for an own detachment and reads only that detachment', async () => {
    const res = await GET(req('?det=d-own&paper=legal'))
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('application/pdf')
    expect(res.headers.get('Content-Disposition')).toContain('-legal-')
    expect(m.load).toHaveBeenCalledWith({}, expect.objectContaining({ detachmentId: 'd-own' }))
  })
  it('an admin may print any detachment', async () => {
    m.access = { isAdmin: true, detachmentIds: [] }
    expect((await GET(req('?det=d-other'))).status).toBe(200)
  })
})

describe('GET bring-originals pdf honours ?types=', () => {
  const line = (docKey: string) => ({
    employeeId: 'g1', guardName: 'Alpha Guard', guardCode: '1001', detachmentId: 'd-own', detachmentName: 'Det', docKey, label: docKey,
    possession: 'with_guard', deadline: 'none', dueDate: null, overdueDays: null, promiserRole: null, promiserName: null, heldBy: null, heldSince: null,
    renewalPending: false, text: 'Bring original', tone: 'amber',
  })
  const rendered = () => (m.render.mock.calls[0][0] as { props: { data: { scopeLabel: string | null; detachments: Array<{ guards: Array<{ items: Array<{ label: string }> }> }> } } }).props.data

  it('drops an excluded document and every non-grid line unless `other` is in the list', async () => {
    m.load.mockResolvedValue([line('drug_test'), line('nbi_clearance'), line('pagibig_mdf')])
    const res = await GET(req('?det=d-own&types=nbi_clearance,lesc'))
    expect(res.headers.get('Content-Disposition')).toContain('-filtered-')
    const data = rendered()
    expect(data.scopeLabel).toBe('Selected documents (NBI, LESC)')
    expect(data.detachments.flatMap((d) => d.guards.flatMap((g) => g.items.map((i) => i.label)))).toEqual(['nbi_clearance'])
  })

  it('`other` keeps the non-grid line', async () => {
    m.load.mockResolvedValue([line('drug_test'), line('nbi_clearance'), line('pagibig_mdf')])
    await GET(req('?det=d-own&types=nbi_clearance,other'))
    expect(rendered().detachments.flatMap((d) => d.guards.flatMap((g) => g.items.map((i) => i.label))).sort()).toEqual(['nbi_clearance', 'pagibig_mdf'])
  })
})
