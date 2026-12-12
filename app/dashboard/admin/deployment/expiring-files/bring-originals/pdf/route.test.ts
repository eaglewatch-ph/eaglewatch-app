// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// Admin "Hard copies to bring" PDF: gated like its sibling chase PDFs, and honours the same ?types= document selection.
const m = vi.hoisted(() => ({ load: vi.fn(), render: vi.fn(), gate: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSection: m.gate }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/doc201/bring-original-load', () => ({ loadBringOriginalLines: m.load }))
vi.mock('@react-pdf/renderer', () => ({ renderToBuffer: m.render, Document: () => null, Page: () => null, Text: () => null, View: () => null, Image: () => null, StyleSheet: { create: (s: unknown) => s }, Font: { register: () => {} } }))

import { GET } from './route'

const line = (docKey: string) => ({
  employeeId: 'g1', guardName: 'Alpha Guard', guardCode: '1001', detachmentId: 'd1', detachmentName: 'Det', docKey, label: docKey,
  possession: 'with_guard', deadline: 'none', dueDate: null, overdueDays: null, promiserRole: null, promiserName: null, heldBy: null, heldSince: null,
  renewalPending: false, text: 'Bring original', tone: 'amber',
})
const labels = () => (m.render.mock.calls[0][0] as any).props.data.detachments.flatMap((d: any) => d.guards.flatMap((g: any) => g.items.map((i: any) => i.label)))

beforeEach(() => {
  vi.resetAllMocks()
  m.gate.mockResolvedValue(undefined)
  m.render.mockResolvedValue(Buffer.from('%PDF-x'))
  m.load.mockResolvedValue([line('drug_test'), line('nbi_clearance'), line('pagibig_mdf')])
})

describe('GET admin bring-originals pdf', () => {
  it('prints every outstanding original without ?types=', async () => {
    const res = await GET(new Request('http://x/pdf'))
    expect(res.status).toBe(200)
    expect(labels().sort()).toEqual(['drug_test', 'nbi_clearance', 'pagibig_mdf'])
    expect(res.headers.get('Content-Disposition')).not.toContain('filtered')
  })

  it('omits an excluded document, and non-grid documents unless `other` is listed', async () => {
    const res = await GET(new Request('http://x/pdf?det=11111111-1111-4111-8111-111111111111&types=nbi_clearance'))
    expect(labels()).toEqual(['nbi_clearance'])
    expect(res.headers.get('Content-Disposition')).toContain('-site-filtered-')
    m.render.mockClear()
    await GET(new Request('http://x/pdf?types=nbi_clearance,other'))
    expect(labels().sort()).toEqual(['nbi_clearance', 'pagibig_mdf'])
  })
})
