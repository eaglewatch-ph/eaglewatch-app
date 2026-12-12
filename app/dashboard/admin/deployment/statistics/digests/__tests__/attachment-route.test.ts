// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeSb } from '@/lib/deployment-stats/__tests__/digest-fake-sb'

// Synthetic data only. getAdminAccess and the cookie client are faked; canViewSection and the loader are the real ones.
const h = vi.hoisted(() => ({ getAdminAccess: vi.fn(), createClient: vi.fn() }))
vi.mock('@/lib/admin-rbac/access', async (orig) => ({ ...(await orig<typeof import('@/lib/admin-rbac/access')>()), getAdminAccess: h.getAdminAccess }))
vi.mock('@/lib/supabase/server', () => ({ createClient: h.createClient }))

import { GET } from '../[week]/[scope]/attachment/route'

const WEEKS = 'deployment_stat_digest_weeks'
const ATT = 'deployment_stat_digest_attachments'
const base = { userId: 'u1', roles: ['admin'], isSuperAdmin: false, isDepartmentManager: false, isAdmin: true, classifications: ['deployment'], managerClassifications: [], restrictions: new Set<string>() }
const ctx = (week = '2026-11-02', scope = 'owner') => ({ params: Promise.resolve({ week, scope }) })
const call = (week?: string, scope?: string) => GET(new Request('http://localhost/x'), ctx(week, scope))
const stored = () => ({
  [WEEKS]: { data: { attachment: 'attached' }, error: null },
  [ATT]: { data: { status: 'attached', filename: 'deployment-statistics-2026-10.pdf', pdf: '\\x255044462d' }, error: null },
})

beforeEach(() => {
  h.getAdminAccess.mockReset().mockResolvedValue({ ...base })
  h.createClient.mockReset().mockResolvedValue(fakeSb(stored()).sb)
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

describe('GET digest attachment: authorizes itself before any read', () => {
  it('401 when signed out', async () => {
    h.getAdminAccess.mockResolvedValue(null)
    expect((await call()).status).toBe(401)
    expect(h.createClient).not.toHaveBeenCalled()
  })

  it('403 for an inactive profile (no roles), a non-admin-tier user, and a deployment-restricted admin', async () => {
    for (const access of [
      { ...base, roles: [], isAdmin: false },
      { ...base, roles: ['supervisor'], isAdmin: false },
      { ...base, classifications: ['accounting'], restrictions: new Set(['accounting:deployment:all']) },
    ]) {
      h.getAdminAccess.mockResolvedValue(access)
      expect((await call()).status).toBe(403)
    }
    expect(h.createClient).not.toHaveBeenCalled()
  })
})

describe('GET digest attachment: the file', () => {
  it('200 application/pdf with the decoded stored bytes, an attachment, never cached', async () => {
    const res = await call()
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('application/pdf')
    expect(res.headers.get('Content-Disposition')).toBe('attachment; filename="deployment-statistics-2026-10.pdf"')
    expect(res.headers.get('Cache-Control')).toBe('private, no-store')
    expect(Buffer.from(await res.arrayBuffer()).toString('latin1')).toBe('%PDF-')
  })

  it('a department manager and a super admin may download', async () => {
    for (const access of [{ ...base, roles: ['department_manager'], isDepartmentManager: true }, { ...base, roles: ['super_admin'], isSuperAdmin: true }]) {
      h.getAdminAccess.mockResolvedValue(access)
      expect((await call()).status).toBe(200)
    }
  })

  it('404 for a week without an attachment, and for a failed decision', async () => {
    for (const weeks of [{ data: { attachment: null }, error: null }, { data: null, error: null }, { data: { attachment: 'failed' }, error: null }]) {
      h.createClient.mockResolvedValue(fakeSb({ ...stored(), [WEEKS]: weeks }).sb)
      expect((await call()).status).toBe(404)
    }
  })

  it('404 for a malformed week or an unknown scope, without reading', async () => {
    expect((await call('2026-13-45', 'owner')).status).toBe(404)
    expect((await call('2026-11-02', 'bogus')).status).toBe(404)
    expect((await call('nope', 'owner')).status).toBe(404)
    expect(h.createClient).not.toHaveBeenCalled()
  })

  it.each(['PGRST205', '42P01'])('404 when the tables do not exist yet (%s), with no error-level log', async (code) => {
    h.createClient.mockResolvedValue(fakeSb({ [WEEKS]: { data: null, error: { code, message: 'relation does not exist' } } }).sb)
    expect((await call()).status).toBe(404)
    expect(console.error).not.toHaveBeenCalled()
  })

  it('500 text for another read error, with a constant log', async () => {
    h.createClient.mockResolvedValue(fakeSb({ [WEEKS]: { data: null, error: { code: '57014', message: 'private' } } }).sb)
    const res = await call()
    expect(res.status).toBe(500)
    expect(console.error).toHaveBeenCalledWith('[stats-digest] attachment read failed')
  })
})
