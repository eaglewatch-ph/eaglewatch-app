// Covers assertSharingAllowed (private) through the exported actions: a failed
// settings read must REFUSE sharing (fail closed), never default it on. Mock
// shape follows ../assign-actions.test.ts.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const requireSaOrAdmin = vi.hoisted(() => vi.fn())
const requireSectionView = vi.hoisted(() => vi.fn())
const requireSectionEdit = vi.hoisted(() => vi.fn())
const gateRow = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
const readRows = vi.hoisted(() => vi.fn())
const issueShareToken = vi.hoisted(() => vi.fn())
const extendShareToken = vi.hoisted(() => vi.fn())
const sendEmail = vi.hoisted(() => vi.fn())
const rateGate = vi.hoisted(() => vi.fn())
const adminResult = vi.hoisted(() => ({ current: { data: null as unknown, error: null as unknown } }))

// Only the session read is faked; the scope decision runs against a REAL SaAccess (see the scope gate block).
vi.mock('@/lib/auth', async (orig) => ({ ...(await orig<typeof import('@/lib/auth')>()), requireSaOrAdmin }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionView, requireSectionEdit }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(async () => {}) }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: rateGate }))
// Self-returning builder: every method returns the chain; maybeSingle resolves the per-test result.
function adminChain() {
  const c: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'is', 'order', 'limit', 'update']) c[m] = () => c
  c.maybeSingle = async () => adminResult.current
  c.then = (res: (v: unknown) => unknown) => Promise.resolve(adminResult.current).then(res)
  return c
}
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: () => adminChain() }), hasAdminClient: () => true }))
vi.mock('@/lib/sharing/sharing-settings-core', async (orig) => ({
  ...(await orig<typeof import('@/lib/sharing/sharing-settings-core')>()),
  readSharingSettingRows: readRows,
}))
vi.mock('@/lib/sharing/share-token-ops', () => ({ issueShareToken, extendShareToken }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
    from: () => ({
      select: () => ({ eq: () => ({
        is: () => ({ maybeSingle: async () => ({ data: gateRow.current }) }),
        // the incident_ref read for the email subject (no .is)
        maybeSingle: async () => ({ data: { incident_ref: 'CI-0001' } }),
      }) }),
    }),
  }),
}))

import { generateCiShareLink, extendCiShareLink, emailCiShareLink, getActiveCiShareLink, revokeCiShareLink } from '../share-actions'
import { SHARING_SETTINGS_UNAVAILABLE } from '@/lib/sharing/sharing-settings-core'
import { ACTIVE_LOOKUP_FAILED } from '@/lib/sharing/share-token'

// A real SaAccess. Default: the ordinary SA of store 's1' / detachment 'd1' (sa_critical_incidents.store_id -> stores).
function access(over: Record<string, unknown> = {}) {
  return {
    userId: 'u1', roles: ['sa'], isAdmin: false, isSa: true, employeeId: 'e1',
    storeIds: ['s1'], detachmentIds: ['d1'], stores: [],
    headClientIds: [] as string[], ownStoreIds: ['s1'], ownDetachmentIds: ['d1'],
    ...over,
  }
}
function row(over: Record<string, unknown> = {}) {
  return { id: 'ci1', submitted_by: 'someone-else', sa_id: 'other-sa', store_id: 's1', detachment_id: 'd1', incident_ref: 'CI-0001', ...over }
}

afterEach(() => { vi.restoreAllMocks() })

beforeEach(() => {
  for (const m of [requireSaOrAdmin, requireSectionView, requireSectionEdit, readRows, issueShareToken, extendShareToken, sendEmail, rateGate]) m.mockReset()
  requireSaOrAdmin.mockResolvedValue(access())
  gateRow.current = row()
  requireSectionView.mockResolvedValue({ ok: true })
  requireSectionEdit.mockResolvedValue({ ok: true })
  adminResult.current = { data: null, error: null }
})

describe('generateCiShareLink settings gate', () => {
  it('refuses with the unavailable message and issues nothing when settings cannot be read', async () => {
    readRows.mockResolvedValue(null)
    expect(await generateCiShareLink('ci1')).toEqual({ ok: false, error: SHARING_SETTINGS_UNAVAILABLE })
    expect(issueShareToken).not.toHaveBeenCalled()
  })
  it('refuses when sharing is disabled by the org', async () => {
    readRows.mockResolvedValue({ 'critical_incidents.public_sharing_enabled': 'false' })
    expect(await generateCiShareLink('ci1')).toEqual({ ok: false, error: 'Public sharing is disabled by your organization.' })
    expect(issueShareToken).not.toHaveBeenCalled()
  })
  it('refuses a non-admin when min-role is admin', async () => {
    readRows.mockResolvedValue({ 'critical_incidents.public_sharing_min_role': 'admin' })
    const r = await generateCiShareLink('ci1')
    expect(r).toEqual({ ok: false, error: 'Only admins can create share links right now.' })
    expect(issueShareToken).not.toHaveBeenCalled()
  })
  it('issues when settings were read and allow it', async () => {
    readRows.mockResolvedValue({})
    issueShareToken.mockResolvedValue({ ok: true, data: { token: 'tk', expiresAt: '2026-10-12T15:59:59Z', lastSeenAt: null, minted: true } })
    const r = await generateCiShareLink('ci1')
    expect(r.ok).toBe(true)
    expect(issueShareToken).toHaveBeenCalledTimes(1)
  })
})

describe('extendCiShareLink', () => {
  it('refuses when settings cannot be read', async () => {
    readRows.mockResolvedValue(null)
    expect(await extendCiShareLink('ci1', { days: 7 })).toEqual({ ok: false, error: SHARING_SETTINGS_UNAVAILABLE })
    expect(extendShareToken).not.toHaveBeenCalled()
  })
  it('returns the extended token so the dialog can reconcile against a rotated link', async () => {
    readRows.mockResolvedValue({})
    extendShareToken.mockResolvedValue({ ok: true, data: { token: 'tk-live', oldExpiresAt: '2026-10-06T00:00:00Z', expiresAt: '2026-10-20T15:59:59Z' } })
    expect(await extendCiShareLink('ci1', { days: 14 })).toEqual({ ok: true, data: { token: 'tk-live', expires_at: '2026-10-20T15:59:59Z' } })
  })
})

describe('emailCiShareLink', () => {
  it('a failed live-link lookup is an error (not "create one first"), logged, and sends nothing', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    readRows.mockResolvedValue({})
    rateGate.mockResolvedValue({ allowed: true })
    adminResult.current = { data: null, error: { message: 'timeout' } }
    expect(await emailCiShareLink('ci1', 'client@example.com')).toEqual({ ok: false, error: ACTIVE_LOOKUP_FAILED })
    expect(errSpy).toHaveBeenCalledWith('[share-link] email lookup failed', expect.objectContaining({ scope: 'ci', ciId: 'ci1', error: expect.objectContaining({ message: 'timeout' }) }))
    expect(sendEmail).not.toHaveBeenCalled()
  })
})

describe('getActiveCiShareLink', () => {
  it('a failed lookup is an error (never "no link") and is logged with its tag', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    adminResult.current = { data: null, error: { message: 'timeout' } }
    expect(await getActiveCiShareLink('c1')).toEqual({ ok: false, error: ACTIVE_LOOKUP_FAILED })
    expect(errSpy).toHaveBeenCalledWith('[share-link] active lookup failed', expect.objectContaining({ scope: 'ci', ciId: 'c1', error: expect.objectContaining({ message: 'timeout' }) }))
  })
  it('a live row comes back with its url', async () => {
    adminResult.current = { data: { token: 'tk', expires_at: '2999-01-01T00:00:00Z', revoked_at: null, last_seen_at: null }, error: null }
    const r = await getActiveCiShareLink('c1')
    expect(r).toMatchObject({ ok: true, data: { token: 'tk', expires_at: '2999-01-01T00:00:00Z', last_seen_at: null } })
    expect(r.ok && r.data?.url).toContain('tk')
  })
  it('no row is a genuine "no link"', async () => {
    adminResult.current = { data: null, error: null }
    expect(await getActiveCiShareLink('c1')).toEqual({ ok: true, data: null })
  })
})

describe('getActiveCiShareLink stale rows', () => {
  // The query filters revoked_at IS NULL, but the helper re-checks the row it
  // gets back (isShareTokenUsable) so a stale or mis-filtered row never shows as a live link.
  it('a present-but-revoked row is "no link"', async () => {
    adminResult.current = { data: { token: 'tk', expires_at: '2999-01-01T00:00:00Z', revoked_at: '2026-10-01T00:00:00Z', last_seen_at: null }, error: null }
    expect(await getActiveCiShareLink('c1')).toEqual({ ok: true, data: null })
  })
  it('a present-but-expired row is "no link"', async () => {
    adminResult.current = { data: { token: 'tk', expires_at: '2020-01-01T00:00:00Z', revoked_at: null, last_seen_at: null }, error: null }
    expect(await getActiveCiShareLink('c1')).toEqual({ ok: true, data: null })
  })
})

describe('emailCiShareLink rate limit and send', () => {
  const LIVE = { token: 'tk', expires_at: '2999-01-01T00:00:00Z', revoked_at: null }
  it('a rate-limit-denied send says so and reads/sends nothing', async () => {
    readRows.mockResolvedValue({})
    rateGate.mockResolvedValue({ allowed: false })
    adminResult.current = { data: LIVE, error: null }
    expect(await emailCiShareLink('ci1', 'client@example.com')).toEqual({
      ok: false, error: 'Too many share emails just now — please wait a moment and try again.',
    })
    expect(rateGate).toHaveBeenCalledWith('share_link_email', 'user:u1', expect.objectContaining({ resourceType: 'ci_share_tokens', resourceId: 'ci1' }))
    expect(sendEmail).not.toHaveBeenCalled()
  })
  it('sends the live link to the trimmed recipient and reports sent', async () => {
    readRows.mockResolvedValue({})
    rateGate.mockResolvedValue({ allowed: true })
    adminResult.current = { data: LIVE, error: null }
    sendEmail.mockResolvedValue({ ok: true })
    expect(await emailCiShareLink('ci1', '  client@example.com ')).toEqual({ ok: true, data: { sent: true } })
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({
      to: 'client@example.com',
      html: expect.stringContaining('/ci/share/tk'),
      log: { source: 'share', kind: 'ci.share_link' },
    }))
  })
  it('surfaces a real send failure instead of reporting sent', async () => {
    readRows.mockResolvedValue({})
    rateGate.mockResolvedValue({ allowed: true })
    adminResult.current = { data: LIVE, error: null }
    sendEmail.mockResolvedValue({ ok: false, error: 'Resend: 422' })
    expect(await emailCiShareLink('ci1', 'client@example.com')).toEqual({ ok: false, error: 'Resend: 422' })
  })
})

// Scope gate: owner OR the store's / detachment's ORDINARY SA OR admin. Head-SA scope (storeIds / detachmentIds
// widened by requireSaOrAdmin) must NEVER authorise sharing or revoking a peer's SA-filed critical incident.
type Op = { name: string; run: () => Promise<{ ok: boolean; error?: string }>; setup?: () => void }
const OPS: Op[] = [
  { name: 'lookup (getActive)', run: () => getActiveCiShareLink('ci1') },
  { name: 'generate', run: () => generateCiShareLink('ci1'), setup: () => { readRows.mockResolvedValue({}); issueShareToken.mockResolvedValue({ ok: true, data: { token: 'tk', expiresAt: '2026-10-12T15:59:59Z', lastSeenAt: null, minted: true } }) } },
  { name: 'extend', run: () => extendCiShareLink('ci1', { days: 7 }), setup: () => { readRows.mockResolvedValue({}); extendShareToken.mockResolvedValue({ ok: true, data: { token: 'tk', oldExpiresAt: '2026-10-01T00:00:00Z', expiresAt: '2026-10-12T15:59:59Z' } }) } },
  { name: 'email', run: () => emailCiShareLink('ci1', 'client@example.com'), setup: () => {
    readRows.mockResolvedValue({}); rateGate.mockResolvedValue({ allowed: true }); sendEmail.mockResolvedValue({ ok: true })
    adminResult.current = { data: { token: 'tk', expires_at: '2999-01-01T00:00:00Z', revoked_at: null }, error: null } } },
  { name: 'revoke', run: () => revokeCiShareLink('ci1') },
]

describe.each(OPS)('critical-incident scope gate: $name', (op) => {
  beforeEach(() => { op.setup?.() })

  it('owner (submitted_by = viewer) with no assignment is allowed', async () => {
    requireSaOrAdmin.mockResolvedValue(access({ storeIds: [], detachmentIds: [], ownStoreIds: [], ownDetachmentIds: [] }))
    gateRow.current = row({ submitted_by: 'u1' })
    expect((await op.run()).ok).toBe(true)
  })
  it('owner by SA employee id (sa_id = viewer employee) with no assignment is allowed', async () => {
    requireSaOrAdmin.mockResolvedValue(access({ storeIds: [], detachmentIds: [], ownStoreIds: [], ownDetachmentIds: [] }))
    gateRow.current = row({ sa_id: 'e1' })
    expect((await op.run()).ok).toBe(true)
  })
  it("the store's ordinary SA (store in ownStoreIds) is allowed", async () => {
    gateRow.current = row({ store_id: 's1', detachment_id: null })
    expect((await op.run()).ok).toBe(true)
  })
  it("the detachment's ordinary SA (detachment in ownDetachmentIds) is allowed", async () => {
    gateRow.current = row({ store_id: null, detachment_id: 'd1' })
    expect((await op.run()).ok).toBe(true)
  })
  it('a head SA who reaches the incident ONLY through head scope is Forbidden', async () => {
    requireSaOrAdmin.mockResolvedValue(access({
      headClientIds: ['mcd'], storeIds: ['s1', 'peer-s'], detachmentIds: ['d1', 'peer-d'],
      ownStoreIds: ['s1'], ownDetachmentIds: ['d1'],
    }))
    gateRow.current = row({ store_id: 'peer-s', detachment_id: 'peer-d' })
    expect(await op.run()).toEqual({ ok: false, error: 'Forbidden' })
  })
  it('a head-only store with no detachment is Forbidden', async () => {
    requireSaOrAdmin.mockResolvedValue(access({ headClientIds: ['ps'], storeIds: ['peer-s'], ownStoreIds: [], ownDetachmentIds: [], detachmentIds: [] }))
    gateRow.current = row({ store_id: 'peer-s', detachment_id: null })
    expect(await op.run()).toEqual({ ok: false, error: 'Forbidden' })
  })
  it('an admin is allowed', async () => {
    requireSaOrAdmin.mockResolvedValue(access({ isAdmin: true, employeeId: null, storeIds: [], detachmentIds: [], ownStoreIds: [], ownDetachmentIds: [] }))
    gateRow.current = row({ store_id: 'anything', detachment_id: 'anything' })
    expect((await op.run()).ok).toBe(true)
  })
})
