// Covers the UIR share actions' settings gate (assertSharingAllowed is private)
// through the exported actions: a failed settings read must REFUSE sharing (fail
// closed), never default it on. Mirrors ../../critical-incident/__tests__/share-actions.test.ts,
// but the UIR gate chain is select→eq→maybeSingle (no .is), so the builders are
// self-returning rather than a fixed chain.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const requireSaOrAdmin = vi.hoisted(() => vi.fn())
const requireSectionView = vi.hoisted(() => vi.fn())
const requireSectionEdit = vi.hoisted(() => vi.fn())
const assertSaUirAccess = vi.hoisted(() => vi.fn())
const readRows = vi.hoisted(() => vi.fn())
const issueShareToken = vi.hoisted(() => vi.fn())
const extendShareToken = vi.hoisted(() => vi.fn())
const sendEmail = vi.hoisted(() => vi.fn())
const rateGate = vi.hoisted(() => vi.fn())
const adminResult = vi.hoisted(() => ({ current: { data: null as unknown, error: null as unknown } }))
const gateResult = vi.hoisted(() => ({ current: { data: null as unknown, error: null as unknown } }))

// Self-returning builder: every method returns the chain; maybeSingle/single/then resolve the result.
function chain(get: () => { data: unknown; error: unknown }) {
  const c: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'is', 'in', 'order', 'limit', 'update', 'insert']) c[m] = () => c
  c.maybeSingle = async () => get()
  c.single = async () => get()
  c.then = (res: (v: unknown) => unknown) => Promise.resolve(get()).then(res)
  return c
}

vi.mock('@/lib/auth', () => ({ requireSaOrAdmin, assertSaUirAccess }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionView, requireSectionEdit }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(async () => {}) }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: rateGate }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ from: () => chain(() => adminResult.current) }),
  hasAdminClient: () => true,
}))
vi.mock('@/lib/sharing/sharing-settings-core', async (orig) => ({
  ...(await orig<typeof import('@/lib/sharing/sharing-settings-core')>()),
  readSharingSettingRows: readRows,
}))
vi.mock('@/lib/sharing/share-token-ops', () => ({ issueShareToken, extendShareToken }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
    from: () => chain(() => gateResult.current),
  }),
}))

import { generateUirShareLink, extendUirShareLink, emailUirShareLink, getActiveUirShareLink } from '../share-actions'
import { SHARING_SETTINGS_UNAVAILABLE } from '@/lib/sharing/sharing-settings-core'
import { ACTIVE_LOOKUP_FAILED } from '@/lib/sharing/share-token'
import { UIR_SHARING_ENABLED_KEY, UIR_SHARING_MIN_ROLE_KEY } from '@/lib/uir/sharing-settings'

afterEach(() => { vi.restoreAllMocks() })

beforeEach(() => {
  for (const m of [requireSaOrAdmin, requireSectionView, requireSectionEdit, assertSaUirAccess, readRows, issueShareToken, extendShareToken, sendEmail, rateGate]) m.mockReset()
  requireSaOrAdmin.mockResolvedValue({ userId: 'u1', isAdmin: false, storeIds: ['s1'], detachmentIds: ['d1'] }) // own scope covers the gate row (s1 / d1)
  requireSectionView.mockResolvedValue({ ok: true })
  requireSectionEdit.mockResolvedValue({ ok: true })
  assertSaUirAccess.mockReturnValue(true)
  gateResult.current = { data: { id: 'uir1', store_id: 's1', detachment_id: 'd1' }, error: null }
  adminResult.current = { data: null, error: null }
})

describe('generateUirShareLink settings gate', () => {
  it('refuses with the unavailable message and issues nothing when settings cannot be read', async () => {
    readRows.mockResolvedValue(null)
    expect(await generateUirShareLink('uir1')).toEqual({ ok: false, error: SHARING_SETTINGS_UNAVAILABLE })
    expect(issueShareToken).not.toHaveBeenCalled()
  })
  it('refuses when sharing is disabled by the org', async () => {
    readRows.mockResolvedValue({ [UIR_SHARING_ENABLED_KEY]: 'false' })
    expect(await generateUirShareLink('uir1')).toEqual({ ok: false, error: 'Public sharing is disabled by your organization.' })
    expect(issueShareToken).not.toHaveBeenCalled()
  })
  it('refuses a non-admin when min-role is admin', async () => {
    readRows.mockResolvedValue({ [UIR_SHARING_MIN_ROLE_KEY]: 'admin' })
    expect(await generateUirShareLink('uir1')).toEqual({ ok: false, error: 'Only admins can create share links right now.' })
    expect(issueShareToken).not.toHaveBeenCalled()
  })
  it('lets an admin through when min-role is admin', async () => {
    requireSaOrAdmin.mockResolvedValue({ userId: 'u1', isAdmin: true })
    readRows.mockResolvedValue({ [UIR_SHARING_MIN_ROLE_KEY]: 'admin' })
    issueShareToken.mockResolvedValue({ ok: true, data: { token: 'tk', expiresAt: '2026-10-12T15:59:59Z', lastSeenAt: null, minted: true } })
    expect((await generateUirShareLink('uir1')).ok).toBe(true)
    expect(issueShareToken).toHaveBeenCalledTimes(1)
  })
  it('issues when settings were read and allow it', async () => {
    readRows.mockResolvedValue({})
    issueShareToken.mockResolvedValue({ ok: true, data: { token: 'tk', expiresAt: '2026-10-12T15:59:59Z', lastSeenAt: null, minted: true } })
    const r = await generateUirShareLink('uir1')
    expect(r.ok).toBe(true)
    expect(issueShareToken).toHaveBeenCalledTimes(1)
  })
  it('refuses before reading settings when the UIR is out of the caller\'s scope', async () => {
    gateResult.current = { data: { id: 'uir1', store_id: 's9', detachment_id: 'd9' }, error: null }
    assertSaUirAccess.mockReturnValue(false)
    readRows.mockResolvedValue({})
    expect(await generateUirShareLink('uir1')).toEqual({ ok: false, error: 'Forbidden' })
    expect(issueShareToken).not.toHaveBeenCalled()
  })
})

describe('extendUirShareLink', () => {
  it('refuses when settings cannot be read', async () => {
    readRows.mockResolvedValue(null)
    expect(await extendUirShareLink('uir1', { days: 7 })).toEqual({ ok: false, error: SHARING_SETTINGS_UNAVAILABLE })
    expect(extendShareToken).not.toHaveBeenCalled()
  })
})

describe('emailUirShareLink', () => {
  it('refuses when settings cannot be read and sends nothing', async () => {
    readRows.mockResolvedValue(null)
    expect(await emailUirShareLink('uir1', 'client@example.com')).toEqual({ ok: false, error: SHARING_SETTINGS_UNAVAILABLE })
    expect(sendEmail).not.toHaveBeenCalled()
  })
  it('a failed live-link lookup is an error (not "create one first"), logged, and sends nothing', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    readRows.mockResolvedValue({})
    rateGate.mockResolvedValue({ allowed: true })
    adminResult.current = { data: null, error: { message: 'timeout' } }
    expect(await emailUirShareLink('uir1', 'client@example.com')).toEqual({ ok: false, error: ACTIVE_LOOKUP_FAILED })
    expect(errSpy).toHaveBeenCalledWith('[share-link] email lookup failed', expect.objectContaining({ scope: 'uir', uirId: 'uir1', error: expect.objectContaining({ message: 'timeout' }) }))
    expect(sendEmail).not.toHaveBeenCalled()
  })
})

describe('getActiveUirShareLink', () => {
  it('a failed lookup is an error (never "no link") and is logged with its tag', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    adminResult.current = { data: null, error: { message: 'timeout' } }
    expect(await getActiveUirShareLink('uir1')).toEqual({ ok: false, error: ACTIVE_LOOKUP_FAILED })
    expect(errSpy).toHaveBeenCalledWith('[share-link] active lookup failed', expect.objectContaining({ scope: 'uir', uirId: 'uir1', error: expect.objectContaining({ message: 'timeout' }) }))
  })
  it('a live row comes back with its url', async () => {
    adminResult.current = { data: { token: 'tk', expires_at: '2999-01-01T00:00:00Z', revoked_at: null, last_seen_at: null }, error: null }
    const r = await getActiveUirShareLink('uir1')
    expect(r).toMatchObject({ ok: true, data: { token: 'tk', expires_at: '2999-01-01T00:00:00Z', last_seen_at: null } })
    expect(r.ok && r.data?.url).toContain('tk')
  })
  it('no row is a genuine "no link"', async () => {
    expect(await getActiveUirShareLink('uir1')).toEqual({ ok: true, data: null })
  })
})

describe('getActiveUirShareLink stale rows', () => {
  // The query filters revoked_at IS NULL, but the helper re-checks the row it
  // gets back (isShareTokenUsable) so a stale or mis-filtered row never shows as a live link.
  it('a present-but-revoked row is "no link"', async () => {
    adminResult.current = { data: { token: 'tk', expires_at: '2999-01-01T00:00:00Z', revoked_at: '2026-10-01T00:00:00Z', last_seen_at: null }, error: null }
    expect(await getActiveUirShareLink('uir1')).toEqual({ ok: true, data: null })
  })
  it('a present-but-expired row is "no link"', async () => {
    adminResult.current = { data: { token: 'tk', expires_at: '2020-01-01T00:00:00Z', revoked_at: null, last_seen_at: null }, error: null }
    expect(await getActiveUirShareLink('uir1')).toEqual({ ok: true, data: null })
  })
})

describe('emailUirShareLink rate limit and send', () => {
  const LIVE = { token: 'tk', expires_at: '2999-01-01T00:00:00Z', revoked_at: null }
  it('a rate-limit-denied send says so and reads/sends nothing', async () => {
    readRows.mockResolvedValue({})
    rateGate.mockResolvedValue({ allowed: false })
    adminResult.current = { data: LIVE, error: null }
    expect(await emailUirShareLink('uir1', 'client@example.com')).toEqual({
      ok: false, error: 'Too many share emails just now — please wait a moment and try again.',
    })
    expect(rateGate).toHaveBeenCalledWith('share_link_email', 'user:u1', expect.objectContaining({ resourceType: 'uir_share_tokens', resourceId: 'uir1' }))
    expect(sendEmail).not.toHaveBeenCalled()
  })
  it('sends the live link to the trimmed recipient and reports sent', async () => {
    readRows.mockResolvedValue({})
    rateGate.mockResolvedValue({ allowed: true })
    adminResult.current = { data: LIVE, error: null }
    sendEmail.mockResolvedValue({ ok: true })
    expect(await emailUirShareLink('uir1', '  client@example.com ')).toEqual({ ok: true, data: { sent: true } })
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({
      to: 'client@example.com',
      html: expect.stringContaining('/uir/share/tk'),
      log: { source: 'share', kind: 'uir.share_link' },
    }))
  })
  it('surfaces a real send failure instead of reporting sent', async () => {
    readRows.mockResolvedValue({})
    rateGate.mockResolvedValue({ allowed: true })
    adminResult.current = { data: LIVE, error: null }
    sendEmail.mockResolvedValue({ ok: false, error: 'Resend: 422' })
    expect(await emailUirShareLink('uir1', 'client@example.com')).toEqual({ ok: false, error: 'Resend: 422' })
  })
})
