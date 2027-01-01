import { describe, it, expect, vi, beforeEach } from 'vitest'

// R1-B2 (#2601): a failed SA-group read left an empty group map, resolveSubmissionScope found no detachments, and the CSV a staff member
// downloaded under a chip for one SA group silently held every detachment's submissions.
const h = vi.hoisted(() => ({ loadChainSaGroups: vi.fn(), loadSubmissionsForExport: vi.fn(), requireAdminSection: vi.fn() }))

vi.mock('next/navigation', () => ({ redirect: (to: string) => { throw new Error(`redirect ${to}`) } }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSection: h.requireAdminSection }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/doc201/sa-grouping-server', () => ({ loadChainSaGroups: h.loadChainSaGroups }))
vi.mock('@/lib/accessibility/loader', () => ({ loadSubmissionsForExport: h.loadSubmissionsForExport }))

import { GET } from '../submissions-export/route'
import { SUBMISSION_FILTER_MAX_DETACHMENTS } from '@/lib/accessibility/submission-filters'

const DET = '11111111-1111-4111-8111-111111111111'

beforeEach(() => {
  vi.clearAllMocks()
  h.loadSubmissionsForExport.mockResolvedValue([])
  h.requireAdminSection.mockResolvedValue({ isAdmin: true, isActive: true })
})

describe('submissions-export SA group scope', () => {
  it('refuses the download when the asked-for SA group could not be read, instead of exporting every detachment', async () => {
    h.loadChainSaGroups.mockResolvedValue({ groups: {}, error: true })
    const res = await GET(new Request('http://localhost/export?sagroup=sa-1'))
    expect(res.status).toBe(503)
    expect(h.loadSubmissionsForExport).not.toHaveBeenCalled()
  })

  it('refuses the download when a successful read has no matching SA group', async () => {
    h.loadChainSaGroups.mockResolvedValue({ groups: { [DET]: { key: 'sa-1', label: 'SA One' } }, error: false })
    const res = await GET(new Request('http://localhost/export?sagroup=missing'))
    expect(res.status).toBe(400)
    expect(await res.text()).toBe('That SA group no longer exists. Pick the filter again.')
    expect(h.loadSubmissionsForExport).not.toHaveBeenCalled()
  })

  it('refuses the download when the SA group has grown past the cap, instead of exporting every detachment', async () => {
    const groups = Object.fromEntries(Array.from({ length: SUBMISSION_FILTER_MAX_DETACHMENTS + 1 }, (_, i) => [
      `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, { key: 'sa-1', label: 'SA One' },
    ]))
    h.loadChainSaGroups.mockResolvedValue({ groups, error: false })
    const res = await GET(new Request('http://localhost/export?sagroup=sa-1'))
    expect(res.status).toBe(400)
    expect(await res.text()).toContain('too many stores')
    expect(h.loadSubmissionsForExport).not.toHaveBeenCalled()
  })

  it('CONTROL: a readable SA group restricts the export to its detachments', async () => {
    h.loadChainSaGroups.mockResolvedValue({ groups: { [DET]: { key: 'sa-1', label: 'SA One' } }, error: false })
    const res = await GET(new Request('http://localhost/export?sagroup=sa-1'))
    expect(res.status).toBe(200)
    expect(h.loadSubmissionsForExport).toHaveBeenCalledWith(expect.objectContaining({ detachmentIds: [DET] }))
  })

  it('CONTROL: no SA group asked for never reads the groups, so a read failure cannot block a plain export', async () => {
    const res = await GET(new Request('http://localhost/export'))
    expect(res.status).toBe(200)
    expect(h.loadChainSaGroups).not.toHaveBeenCalled()
  })
})

// Review Focus (Rev 3): `?check=` makes the loader read the service-only check tables with the admin client. requireAdminSection lets a NON-admin through
// when no classification restricts them, so the route itself must refuse before the loader is called.
describe('submissions-export ?check= read gate', () => {
  // Catches: a classified non-admin reaching the loader, which reads with the service-role client.
  it.each(['', '?check=bogus', '?check=flagged'])('a classified non-admin is redirected (%j) and the loader is never called', async (query) => {
    h.requireAdminSection.mockResolvedValueOnce({ isAdmin: false, isActive: true })
    await expect(GET(new Request(`http://localhost/export${query}`))).rejects.toThrow('redirect /dashboard')
    expect(h.loadSubmissionsForExport).not.toHaveBeenCalled()
  })

  it('an active admin gets the filter passed to the same loader the page uses', async () => {
    h.requireAdminSection.mockResolvedValueOnce({ isAdmin: true, isActive: true })
    const res = await GET(new Request('http://localhost/export?check=overdue'))
    expect(res.status).toBe(200)
    expect(h.loadSubmissionsForExport).toHaveBeenCalledWith(expect.objectContaining({ check: 'overdue' }))
  })

  it('an unknown check value is no filter at all', async () => {
    h.requireAdminSection.mockResolvedValueOnce({ isAdmin: true, isActive: true })
    const res = await GET(new Request('http://localhost/export?check=bogus'))
    expect(res.status).toBe(200)
    expect(h.loadSubmissionsForExport).toHaveBeenCalledWith(expect.objectContaining({ check: null }))
  })
})

// Failure caught: a page read that failed halfway made the loader stop quietly, so staff downloaded a short CSV that looked complete.
describe('submissions-export failed read', () => {
  it('answers with an error and no CSV when the loader could not read a page', async () => {
    h.loadSubmissionsForExport.mockRejectedValueOnce(Object.assign(new Error('read failed'), { name: 'SubmissionsReadError' }))
    const res = await GET(new Request('http://localhost/export'))
    expect(res.status).toBe(503)
    expect(res.headers.get('Content-Type')).not.toContain('csv')
    expect(await res.text()).toContain('export was not made')
  })
})
