import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { ALL_BUT_DRUG, COPY_ROWS, chaseFixtureRows } from '@/lib/doc201/__tests__/chase-selection-fixtures'

// The supervisors' portal printout and the admin sheet are the SAME sheet: for the same data (and the same ?types=) both routes hand the
// document identical rows, counts, columns and scope — documents only, no paper originals (owner 2026-11-12).
const h = vi.hoisted(() => ({ rendered: [] as any[] }))
vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdmin: async () => ({ isAdmin: true, detachmentIds: [] }) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSection: async () => undefined }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { id: 'd1', name: 'Det One' }, error: null }) }) }) }),
    rpc: async () => ({
      // g1/g2 owe from the fixture; "orphan" owes an original but is not on the roster read; "only" is in date everywhere but owes one.
      data: [...COPY_ROWS, { ...COPY_ROWS[1], employee_id: 'orphan', guard_name: 'Orphan, Olly', guard_code: 'O1' }],
      error: null,
    }),
  }),
}))
vi.mock('@react-pdf/renderer', () => ({
  renderToBuffer: async (el: unknown) => { h.rendered.push(el); return Buffer.from('%PDF-') },
  Document: () => null, Page: () => null, Text: () => null, View: () => null, Image: () => null, Link: () => null,
  StyleSheet: { create: (s: unknown) => s }, Font: { register: () => {} },
}))
vi.mock('@/lib/doc201/read', () => ({ getDoc201LastImport: async () => null }))
vi.mock('@/app/dashboard/admin/deployment/expiring-files/overview/queries', () => ({ loadDetachmentDocRows: async () => chaseFixtureRows() }))

import { GET as portalGET } from './route'
import { GET as adminGET } from '@/app/dashboard/admin/deployment/expiring-files/detachment/[id]/pdf/route'

beforeEach(() => { h.rendered.length = 0 })

const both = async (qs: string) => {
  await portalGET(new NextRequest(`http://x/p?det=d1${qs}`))
  await adminGET(new Request(`http://x/a?${qs.replace(/^&/, '')}`), { params: Promise.resolve({ id: 'd1' }) })
  const [portal, admin] = h.rendered.map((e) => e.props.data)
  // the only intended difference is the generation time stamp
  return { portal: { ...portal, generatedOn: '' }, admin: { ...admin, generatedOn: '' } }
}

describe('portal chase-list PDF == admin detachment sheet', () => {
  it('same rows, counts, columns and scope for the full list', async () => {
    const { portal, admin } = await both('')
    expect(portal).toEqual(admin)
    expect(portal.rows.map((r: any) => r.name)).toEqual(['Alpha Guard', 'Bravo Guard'])   // the orphan who owes only an original is not printed
    expect(portal.counts).not.toHaveProperty('originalsOutstanding')
  })

  it('same under a document selection', async () => {
    const { portal, admin } = await both(`&types=${ALL_BUT_DRUG}`)
    expect(portal).toEqual(admin)
    expect(portal.docKeys).toEqual(ALL_BUT_DRUG.split(','))
  })
})
