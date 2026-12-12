import { describe, expect, it, vi, beforeEach } from 'vitest'

// The archive page lists the system-generated DMC sheets (bucket 'dmc-documents') only to a viewer of the 'manhour-dmc' section. The failure caught:
// dropping the `.neq('bucket', 'dmc-documents')` filter would list every live DMC sheet's metadata (and inflate the count) to an admin who may open the
// archive but not the DMC section, and the signing-action tests would still pass because they never run the page query (#3175).
const h = vi.hoisted(() => ({
  views: new Set<string>(),
  calls: [] as [string, ...unknown[]][],
}))

vi.mock('@/lib/auth', () => ({ requireAdmin: async () => undefined }))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: async () => ({}),
  canEditSection: () => false,
  canViewSection: (_access: unknown, key: string) => h.views.has(key),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => {
    // recording builder: every chained call is noted; awaiting it resolves to an empty page
    const b: Record<string, unknown> = {}
    for (const m of ['select', 'neq', 'eq', 'ilike', 'order', 'range']) b[m] = (...a: unknown[]) => { h.calls.push([m, ...a]); return b }
    b.then = (res: (v: unknown) => unknown) => res({ data: [], count: 0, error: null })
    return { from: () => b }
  },
}))
vi.mock('../ArchiveFilters', () => ({ default: () => null }))
vi.mock('../ArchiveTable', () => ({ default: () => null }))
vi.mock('../UploadButton', () => ({ default: () => null }))

import ArchivePage from '../page'

const run = () => ArchivePage({ searchParams: Promise.resolve({}) })
const dmcFilter = () => h.calls.filter((c) => c[0] === 'neq' && c[1] === 'bucket' && c[2] === 'dmc-documents')

beforeEach(() => {
  h.views = new Set(['manhour'])
  h.calls = []
})

describe('ArchivePage: live DMC sheets follow the manhour-dmc view right', () => {
  it('leaves the dmc-documents bucket out of the list and count for an admin without the DMC view right', async () => {
    await run()
    expect(dmcFilter()).toHaveLength(1)
  })

  it('does not filter the bucket out for an admin who may view the DMC section', async () => {
    h.views.add('manhour-dmc')
    await run()
    expect(dmcFilter()).toHaveLength(0)
    expect(h.calls.some((c) => c[0] === 'range')).toBe(true)
  })
})
