// The email path must never mint a public token unless the org's sharing
// settings were READ and say enabled — and a failed issue / lookup must be visible in logs.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const getSettings = vi.hoisted(() => vi.fn())
const issueShareToken = vi.hoisted(() => vi.fn())
const createAdminClient = vi.hoisted(() => vi.fn())
vi.mock('@/lib/critical-incidents/sharing-settings', () => ({ getCiSharingSettings: getSettings }))
vi.mock('@/lib/sharing/share-token-ops', () => ({ issueShareToken }))
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => true, createAdminClient }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(async () => {}) }))

import { ensureCiShareLinkForEmail } from './ensure-share-link'

/** Self-returning Supabase chain whose terminal `maybeSingle` resolves `result`. */
function chain(result: { data: unknown; error: unknown }) {
  const c: Record<string, unknown> = {}
  for (const m of ['from', 'select', 'eq', 'is']) c[m] = () => c
  c.maybeSingle = async () => result
  return c
}

let errSpy: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  getSettings.mockReset(); issueShareToken.mockReset(); createAdminClient.mockReset()
  errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { vi.restoreAllMocks() })

describe('ensureCiShareLinkForEmail', () => {
  it('returns null and never issues when the settings could not be read', async () => {
    getSettings.mockResolvedValue(null)
    expect(await ensureCiShareLinkForEmail('inc-1', 'u1')).toBeNull()
    expect(issueShareToken).not.toHaveBeenCalled()
  })
  it('returns null and never issues when sharing is disabled', async () => {
    getSettings.mockResolvedValue({ enabled: false, minRole: 'sa' })
    expect(await ensureCiShareLinkForEmail('inc-1', 'u1')).toBeNull()
    expect(issueShareToken).not.toHaveBeenCalled()
  })
  it('logs and returns null when the issue fails (e.g. migration not applied)', async () => {
    getSettings.mockResolvedValue({ enabled: true, minRole: 'sa' })
    issueShareToken.mockResolvedValue({ ok: false, error: 'function issue_share_token does not exist' })
    expect(await ensureCiShareLinkForEmail('inc-9', 'u1')).toBeNull()
    expect(errSpy).toHaveBeenCalledWith('[share-link] ensure: issue failed', { incidentId: 'inc-9', error: 'function issue_share_token does not exist' })
  })
})

describe('ensureCiShareLinkForEmail — diagnostic lookup (mintIfMissing: false)', () => {
  beforeEach(() => { getSettings.mockResolvedValue({ enabled: true, minRole: 'sa' }) })

  it('logs and returns null when the lookup errors, and never mints', async () => {
    createAdminClient.mockReturnValue(chain({ data: null, error: { message: 'timeout' } }))
    expect(await ensureCiShareLinkForEmail('i1', null, { mintIfMissing: false })).toBeNull()
    expect(errSpy).toHaveBeenCalledWith('[share-link] ensure: lookup failed', { incidentId: 'i1', error: expect.objectContaining({ message: 'timeout' }) })
    expect(issueShareToken).not.toHaveBeenCalled()
  })
  it('logs and returns null when the client throws', async () => {
    createAdminClient.mockImplementation(() => { throw new Error('boom') })
    expect(await ensureCiShareLinkForEmail('i1', null, { mintIfMissing: false })).toBeNull()
    expect(errSpy).toHaveBeenCalledWith('[share-link] ensure: threw', { incidentId: 'i1', error: expect.objectContaining({ message: expect.stringContaining('boom') }) })
  })
  it('reuses a live usable row without minting', async () => {
    const expires = new Date(Date.now() + 7 * 864e5).toISOString()
    createAdminClient.mockReturnValue(chain({ data: { token: 'tok123', expires_at: expires, revoked_at: null }, error: null }))
    const r = await ensureCiShareLinkForEmail('i1', null, { mintIfMissing: false })
    expect(r).toEqual({ url: expect.stringContaining('tok123'), expiresAt: expires, minted: false })
    expect(issueShareToken).not.toHaveBeenCalled()
    expect(errSpy).not.toHaveBeenCalled()
  })
  it('no row → null quietly (no error log)', async () => {
    createAdminClient.mockReturnValue(chain({ data: null, error: null }))
    expect(await ensureCiShareLinkForEmail('i1', null, { mintIfMissing: false })).toBeNull()
    expect(errSpy).not.toHaveBeenCalled()
  })
})
