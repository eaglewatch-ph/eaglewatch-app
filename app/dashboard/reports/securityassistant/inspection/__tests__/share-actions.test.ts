// Covers the Inspection share actions' settings gate (assertSharingAllowed is
// private) through the exported actions: a failed settings read must REFUSE
// sharing (fail closed), never default it on. Mirrors the CI test, but the
// Inspection gate chain is select→eq→is→maybeSingle over a per-kind table, and
// scope is checked per shape ('sp' → store_id, 'det' → detachment_id), so the
// builders are self-returning rather than a fixed chain.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const requireSaOrAdmin = vi.hoisted(() => vi.fn())
const requireSectionView = vi.hoisted(() => vi.fn())
const requireSectionEdit = vi.hoisted(() => vi.fn())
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

// Only the session read is faked; the scope decision runs against a REAL SaAccess (see the scope gate block).
vi.mock('@/lib/auth', async (orig) => ({ ...(await orig<typeof import('@/lib/auth')>()), requireSaOrAdmin }))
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

import {
  generateInspectionShareLink, extendInspectionShareLink, emailInspectionShareLink, getActiveInspectionShareLink, revokeInspectionShareLink,
} from '../share-actions'
import { SHARING_SETTINGS_UNAVAILABLE } from '@/lib/sharing/sharing-settings-core'
import { ACTIVE_LOOKUP_FAILED } from '@/lib/sharing/share-token'
import { INSPECTION_SHARING_ENABLED_KEY, INSPECTION_SHARING_MIN_ROLE_KEY } from '@/lib/inspections/sharing-settings'
import { INSPECTION_KINDS, type InspectionKind } from '@/lib/inspections/share-kinds'

const KINDS = Object.keys(INSPECTION_KINDS) as InspectionKind[]

// A real SaAccess. Default: the ordinary SA of detachment 'd1' (CLAUDE.md #4: sa_inspections_sp.store_id
// and *_det.detachment_id BOTH reference detachments, so the inspection row's scope id is 'd1' either way).
function access(over: Record<string, unknown> = {}) {
  return {
    userId: 'u1', roles: ['sa'], isAdmin: false, isSa: true, employeeId: 'e1',
    storeIds: [] as string[], detachmentIds: ['d1'], stores: [],
    headClientIds: [] as string[], ownStoreIds: [] as string[], ownDetachmentIds: ['d1'],
    ...over,
  }
}
function row(over: Record<string, unknown> = {}) {
  return { id: 'i1', submitted_by: 'someone-else', sa_id: 'other-sa', store_id: 'd1', detachment_id: 'd1', ...over }
}
const ISSUED = { ok: true, data: { token: 'tk', expiresAt: '2026-10-12T15:59:59Z', lastSeenAt: null, minted: true } }

afterEach(() => { vi.restoreAllMocks() })

beforeEach(() => {
  for (const m of [requireSaOrAdmin, requireSectionView, requireSectionEdit, readRows, issueShareToken, extendShareToken, sendEmail, rateGate]) m.mockReset()
  requireSaOrAdmin.mockResolvedValue(access())
  requireSectionView.mockResolvedValue({ ok: true })
  requireSectionEdit.mockResolvedValue({ ok: true })
  gateResult.current = { data: row(), error: null }
  adminResult.current = { data: null, error: null }
})

describe.each(KINDS)('generateInspectionShareLink settings gate (%s)', (kind) => {
  it('refuses with the unavailable message and issues nothing when settings cannot be read', async () => {
    readRows.mockResolvedValue(null)
    expect(await generateInspectionShareLink(kind, 'i1')).toEqual({ ok: false, error: SHARING_SETTINGS_UNAVAILABLE })
    expect(issueShareToken).not.toHaveBeenCalled()
  })
  it('refuses when sharing is disabled by the org', async () => {
    readRows.mockResolvedValue({ [INSPECTION_SHARING_ENABLED_KEY]: 'false' })
    expect(await generateInspectionShareLink(kind, 'i1')).toEqual({ ok: false, error: 'Public sharing is disabled by your organization.' })
    expect(issueShareToken).not.toHaveBeenCalled()
  })
  it('refuses a non-admin when min-role is admin', async () => {
    readRows.mockResolvedValue({ [INSPECTION_SHARING_MIN_ROLE_KEY]: 'admin' })
    expect(await generateInspectionShareLink(kind, 'i1')).toEqual({ ok: false, error: 'Only admins can create share links right now.' })
    expect(issueShareToken).not.toHaveBeenCalled()
  })
  it('lets an admin through when min-role is admin', async () => {
    requireSaOrAdmin.mockResolvedValue(access({ isAdmin: true, employeeId: null, detachmentIds: [], ownDetachmentIds: [] }))
    readRows.mockResolvedValue({ [INSPECTION_SHARING_MIN_ROLE_KEY]: 'admin' })
    issueShareToken.mockResolvedValue(ISSUED)
    expect((await generateInspectionShareLink(kind, 'i1')).ok).toBe(true)
    expect(issueShareToken).toHaveBeenCalledTimes(1)
  })
  it('issues when settings were read and allow it', async () => {
    readRows.mockResolvedValue({})
    issueShareToken.mockResolvedValue(ISSUED)
    const r = await generateInspectionShareLink(kind, 'i1')
    expect(r.ok).toBe(true)
    expect(issueShareToken).toHaveBeenCalledTimes(1)
  })
})

// Scope gate: owner OR the detachment's ORDINARY SA OR admin. Head-SA scope (detachmentIds widened by
// requireSaOrAdmin) must NEVER authorise sharing/revoking a peer's inspection. Run for every kind and every op.
type Op = { name: string; run: (kind: InspectionKind) => Promise<{ ok: boolean; error?: string }>; setup?: () => void }
const OPS: Op[] = [
  { name: 'lookup (getActive)', run: (k) => getActiveInspectionShareLink(k, 'i1') },
  { name: 'generate', run: (k) => generateInspectionShareLink(k, 'i1'), setup: () => { readRows.mockResolvedValue({}); issueShareToken.mockResolvedValue(ISSUED) } },
  { name: 'extend', run: (k) => extendInspectionShareLink(k, 'i1', { days: 7 }), setup: () => { readRows.mockResolvedValue({}); extendShareToken.mockResolvedValue({ ok: true, data: { token: 'tk', oldExpiresAt: '2026-10-01T00:00:00Z', expiresAt: '2026-10-12T15:59:59Z' } }) } },
  { name: 'email', run: (k) => emailInspectionShareLink(k, 'i1', 'client@example.com'), setup: () => {
    readRows.mockResolvedValue({}); rateGate.mockResolvedValue({ allowed: true }); sendEmail.mockResolvedValue({ ok: true })
    adminResult.current = { data: { token: 'tk', expires_at: '2999-01-01T00:00:00Z', revoked_at: null }, error: null } } },
  { name: 'revoke', run: (k) => revokeInspectionShareLink(k, 'i1') },
]

describe.each(KINDS)('inspection scope gate (%s)', (kind) => {
  const scopeCol = INSPECTION_KINDS[kind].shape === 'sp' ? 'store_id' : 'detachment_id'
  describe.each(OPS)('$name', (op) => {
    beforeEach(() => { op.setup?.() })

    it('owner (submitted_by = viewer) with no assignment is allowed', async () => {
      requireSaOrAdmin.mockResolvedValue(access({ detachmentIds: [], ownDetachmentIds: [] }))
      gateResult.current = { data: row({ submitted_by: 'u1' }), error: null }
      expect((await op.run(kind)).ok).toBe(true)
    })
    it('owner by SA employee id (sa_id = viewer employee) with no assignment is allowed', async () => {
      requireSaOrAdmin.mockResolvedValue(access({ detachmentIds: [], ownDetachmentIds: [] }))
      gateResult.current = { data: row({ sa_id: 'e1' }), error: null }
      expect((await op.run(kind)).ok).toBe(true)
    })
    it("the detachment's ordinary SA (in ownDetachmentIds) is allowed", async () => {
      gateResult.current = { data: row({ [scopeCol]: 'd1' }), error: null }
      expect((await op.run(kind)).ok).toBe(true)
    })
    it('a head SA who reaches the detachment ONLY through head scope is Forbidden', async () => {
      requireSaOrAdmin.mockResolvedValue(access({
        headClientIds: ['mcd'], detachmentIds: ['d1', 'peer-d'], ownDetachmentIds: ['d1'],
        storeIds: ['peer-store'], // head stores too: a store id must not be matched against a detachment id
      }))
      gateResult.current = { data: row({ [scopeCol]: 'peer-d' }), error: null }
      expect(await op.run(kind)).toEqual({ ok: false, error: 'Forbidden' })
    })
    it('a plain SA with no link to the inspection is Forbidden', async () => {
      gateResult.current = { data: row({ [scopeCol]: 'elsewhere' }), error: null }
      expect(await op.run(kind)).toEqual({ ok: false, error: 'Forbidden' })
    })
    it('an admin is allowed', async () => {
      requireSaOrAdmin.mockResolvedValue(access({ isAdmin: true, employeeId: null, detachmentIds: [], ownDetachmentIds: [] }))
      gateResult.current = { data: row({ [scopeCol]: 'anything' }), error: null }
      expect((await op.run(kind)).ok).toBe(true)
    })
  })
  it('refuses an out-of-scope inspection before reading settings or minting', async () => {
    gateResult.current = { data: row({ [scopeCol]: 'elsewhere' }), error: null }
    readRows.mockResolvedValue({})
    expect(await generateInspectionShareLink(kind, 'i1')).toEqual({ ok: false, error: 'Forbidden' })
    expect(issueShareToken).not.toHaveBeenCalled()
  })
  it('an inspection that does not exist is "not found"', async () => {
    gateResult.current = { data: null, error: null }
    expect(await getActiveInspectionShareLink(kind, 'i1')).toEqual({ ok: false, error: 'Inspection not found' })
  })
})

describe('extendInspectionShareLink', () => {
  it('refuses when settings cannot be read', async () => {
    readRows.mockResolvedValue(null)
    expect(await extendInspectionShareLink('sp', 'i1', { days: 7 })).toEqual({ ok: false, error: SHARING_SETTINGS_UNAVAILABLE })
    expect(extendShareToken).not.toHaveBeenCalled()
  })
})

describe('emailInspectionShareLink', () => {
  it('refuses when settings cannot be read and sends nothing', async () => {
    readRows.mockResolvedValue(null)
    expect(await emailInspectionShareLink('sp', 'i1', 'client@example.com')).toEqual({ ok: false, error: SHARING_SETTINGS_UNAVAILABLE })
    expect(sendEmail).not.toHaveBeenCalled()
  })
  it('a failed live-link lookup is an error (not "create one first"), logged, and sends nothing', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    readRows.mockResolvedValue({})
    rateGate.mockResolvedValue({ allowed: true })
    adminResult.current = { data: null, error: { message: 'timeout' } }
    expect(await emailInspectionShareLink('sp', 'i1', 'client@example.com')).toEqual({ ok: false, error: ACTIVE_LOOKUP_FAILED })
    expect(errSpy).toHaveBeenCalledWith('[share-link] email lookup failed', expect.objectContaining({ scope: 'inspection', kind: 'sp', id: 'i1', error: expect.objectContaining({ message: 'timeout' }) }))
    expect(sendEmail).not.toHaveBeenCalled()
  })
})

describe('getActiveInspectionShareLink', () => {
  it('a failed lookup is an error (never "no link") and is logged with its tag', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    adminResult.current = { data: null, error: { message: 'timeout' } }
    expect(await getActiveInspectionShareLink('sp', 'i1')).toEqual({ ok: false, error: ACTIVE_LOOKUP_FAILED })
    expect(errSpy).toHaveBeenCalledWith('[share-link] active lookup failed', expect.objectContaining({ scope: 'inspection', kind: 'sp', id: 'i1', error: expect.objectContaining({ message: 'timeout' }) }))
  })
  it('a live row comes back with its url', async () => {
    adminResult.current = { data: { token: 'tk', expires_at: '2999-01-01T00:00:00Z', revoked_at: null, last_seen_at: null }, error: null }
    const r = await getActiveInspectionShareLink('sp', 'i1')
    expect(r).toMatchObject({ ok: true, data: { token: 'tk', expires_at: '2999-01-01T00:00:00Z', last_seen_at: null } })
    expect(r.ok && r.data?.url).toContain('tk')
  })
  it('no row is a genuine "no link"', async () => {
    expect(await getActiveInspectionShareLink('sp', 'i1')).toEqual({ ok: true, data: null })
  })
})

describe.each(KINDS)('getActiveInspectionShareLink stale rows (%s)', (kind) => {
  // The query filters revoked_at IS NULL, but the helper re-checks the row it
  // gets back (isShareTokenUsable) so a stale or mis-filtered row never shows as a live link.
  it('a present-but-revoked row is "no link"', async () => {
    adminResult.current = { data: { token: 'tk', expires_at: '2999-01-01T00:00:00Z', revoked_at: '2026-10-01T00:00:00Z', last_seen_at: null }, error: null }
    expect(await getActiveInspectionShareLink(kind, 'i1')).toEqual({ ok: true, data: null })
  })
  it('a present-but-expired row is "no link"', async () => {
    adminResult.current = { data: { token: 'tk', expires_at: '2020-01-01T00:00:00Z', revoked_at: null, last_seen_at: null }, error: null }
    expect(await getActiveInspectionShareLink(kind, 'i1')).toEqual({ ok: true, data: null })
  })
})

describe.each(KINDS)('emailInspectionShareLink rate limit and send (%s)', (kind) => {
  const LIVE = { token: 'tk', expires_at: '2999-01-01T00:00:00Z', revoked_at: null }
  it('a rate-limit-denied send says so and sends nothing', async () => {
    readRows.mockResolvedValue({})
    rateGate.mockResolvedValue({ allowed: false })
    adminResult.current = { data: LIVE, error: null }
    expect(await emailInspectionShareLink(kind, 'i1', 'client@example.com')).toEqual({
      ok: false, error: 'Too many share emails just now — please wait a moment and try again.',
    })
    expect(rateGate).toHaveBeenCalledWith('share_link_email', 'user:u1', expect.objectContaining({ resourceType: 'inspection_share_tokens', resourceId: 'i1' }))
    expect(sendEmail).not.toHaveBeenCalled()
  })
  it('sends the live link to the trimmed recipient and reports sent', async () => {
    readRows.mockResolvedValue({})
    rateGate.mockResolvedValue({ allowed: true })
    adminResult.current = { data: LIVE, error: null }
    sendEmail.mockResolvedValue({ ok: true })
    expect(await emailInspectionShareLink(kind, 'i1', '  client@example.com ')).toEqual({ ok: true, data: { sent: true } })
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({
      to: 'client@example.com',
      html: expect.stringContaining('/inspection/share/tk'),
      log: { source: 'share', kind: 'inspection.share_link' },
    }))
  })
  it('surfaces a real send failure instead of reporting sent', async () => {
    readRows.mockResolvedValue({})
    rateGate.mockResolvedValue({ allowed: true })
    adminResult.current = { data: LIVE, error: null }
    sendEmail.mockResolvedValue({ ok: false, error: 'Resend: 422' })
    expect(await emailInspectionShareLink(kind, 'i1', 'client@example.com')).toEqual({ ok: false, error: 'Resend: 422' })
  })
})
