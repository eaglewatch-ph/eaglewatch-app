// Public share fetcher: settings gate + read-failure semantics ('unavailable' vs
// 'disabled' vs null). Fail closed: nothing is served on 'unavailable', and a
// failed read does not consume the first-view stamp/audit (last_seen_at is
// written only after the report row has loaded).
import { describe, it, expect, vi, beforeEach } from 'vitest'

const getSettings = vi.hoisted(() => vi.fn())
const createAdminClient = vi.hoisted(() => vi.fn())
const logFail = vi.hoisted(() => vi.fn())
const audit = vi.hoisted(() => vi.fn())
vi.mock('@/lib/inspections/sharing-settings', () => ({ getInspectionSharingSettings: getSettings }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: audit }))
// Mock the throttled logger so assertions never depend on per-process throttle state.
vi.mock('@/lib/sharing/sharing-settings-core', async (orig) => ({
  ...(await orig<typeof import('@/lib/sharing/sharing-settings-core')>()),
  logPublicShareFailure: logFail,
}))
vi.mock('@/lib/inspections/public-share', async (orig) => ({
  ...(await orig<typeof import('@/lib/inspections/public-share')>()),
  minimizeInspectionSpForPublic: (row: unknown) => ({ minimized: row }),
}))

import { fetchSharedInspection } from './fetch-shared-inspection'

const FUTURE = '2999-01-01T00:00:00.000Z'
type Resp = { data: unknown; error: { message: string } | null }

// Fake admin client: select chains resolve at maybeSingle(); update chains
// resolve at eq(). Records every update so tests can prove none happened.
function fakeAdmin(tables: Record<string, Resp>, stamp: Resp = { data: null, error: null }) {
  const updates: string[] = []
  const client = {
    from: (table: string) => {
      const q: any = {
        select: () => q,
        eq: () => q,
        is: () => q,
        maybeSingle: async () => tables[table] ?? { data: null, error: null },
        update: () => { updates.push(table); return { eq: async () => stamp } },
      }
      return q
    },
  }
  return { client, updates }
}

const tokenRow = (lastSeen: string | null = null) =>
  ({ resource_kind: 'sp', resource_id: 'i-1', expires_at: FUTURE, revoked_at: null, last_seen_at: lastSeen })
const TOKEN_OK: Resp = { data: tokenRow(), error: null }

beforeEach(() => {
  getSettings.mockReset()
  createAdminClient.mockReset()
  logFail.mockReset()
  audit.mockReset()
  audit.mockResolvedValue(undefined)
  // Any token lookup would reach the admin client; make that fail loudly.
  createAdminClient.mockImplementation(() => { throw new Error('token lookup must not happen before the settings check') })
})

describe('fetchSharedInspection settings gate', () => {
  it("returns 'unavailable' when the settings could not be read, with no token lookup", async () => {
    getSettings.mockResolvedValue(null)
    expect(await fetchSharedInspection('tok-1')).toBe('unavailable')
    expect(createAdminClient).not.toHaveBeenCalled()
  })
  it("returns 'disabled' when the kill switch is off, with no token lookup", async () => {
    getSettings.mockResolvedValue({ enabled: false, minRole: 'sa' })
    expect(await fetchSharedInspection('tok-2')).toBe('disabled')
    expect(createAdminClient).not.toHaveBeenCalled()
  })
  it('reads the settings through the public-page (throttled-log) path', async () => {
    getSettings.mockResolvedValue({ enabled: false, minRole: 'sa' })
    await fetchSharedInspection('tok-3')
    expect(getSettings).toHaveBeenCalledWith({ publicPage: true })
  })
})

describe('fetchSharedInspection read failures', () => {
  beforeEach(() => { getSettings.mockResolvedValue({ enabled: true, minRole: 'sa' }) })

  it("returns 'unavailable' when the token read errors (even alongside a usable row), and does not touch last_seen_at", async () => {
    const { client, updates } = fakeAdmin({ inspection_share_tokens: { data: tokenRow(), error: { message: 'x' } } })
    createAdminClient.mockReturnValue(client)
    expect(await fetchSharedInspection('tok-4')).toBe('unavailable')
    expect(updates).toEqual([])
    expect(audit).not.toHaveBeenCalled()
    expect(logFail).toHaveBeenCalledWith('[share-link] public token read failed (inspection)', 'x')
  })
  it('returns null (genuinely unknown link) when the token row is missing', async () => {
    const { client } = fakeAdmin({ inspection_share_tokens: { data: null, error: null } })
    createAdminClient.mockReturnValue(client)
    expect(await fetchSharedInspection('tok-5')).toBeNull()
    expect(logFail).not.toHaveBeenCalled()
  })
  it("returns 'unavailable' when the report-row read errors, without stamping last_seen_at or auditing the first view", async () => {
    const { client, updates } = fakeAdmin({
      inspection_share_tokens: TOKEN_OK,
      sa_inspections_sp: { data: null, error: { message: 'row boom' } },
    })
    createAdminClient.mockReturnValue(client)
    expect(await fetchSharedInspection('tok-6')).toBe('unavailable')
    expect(updates).toEqual([])
    expect(audit).not.toHaveBeenCalled()
    expect(logFail).toHaveBeenCalledWith('[share-link] public report read failed (inspection)', 'row boom')
  })
  it('returns null and does not stamp (nothing was viewed) when the report is trashed / missing', async () => {
    const { client, updates } = fakeAdmin({ inspection_share_tokens: TOKEN_OK, sa_inspections_sp: { data: null, error: null } })
    createAdminClient.mockReturnValue(client)
    expect(await fetchSharedInspection('tok-7')).toBeNull()
    expect(updates).toEqual([])
    expect(audit).not.toHaveBeenCalled()
  })
})

describe('fetchSharedInspection first view', () => {
  beforeEach(() => { getSettings.mockResolvedValue({ enabled: true, minRole: 'sa' }) })

  it('stamps last_seen_at and audits once after the report loads on a first view', async () => {
    const { client, updates } = fakeAdmin({ inspection_share_tokens: TOKEN_OK, sa_inspections_sp: { data: { id: 'r-1' }, error: null } })
    createAdminClient.mockReturnValue(client)
    expect(await fetchSharedInspection('tok-8')).toBeTruthy()
    expect(updates).toEqual(['inspection_share_tokens'])
    expect(audit).toHaveBeenCalledTimes(1)
    expect(audit.mock.calls[0][0]).toMatchObject({ action: 'inspection.share_link_viewed' })
    expect(logFail).not.toHaveBeenCalled()
  })
  it('stamps but does not audit again on a repeat view', async () => {
    const { client, updates } = fakeAdmin({
      inspection_share_tokens: { data: tokenRow('2026-10-01T00:00:00.000Z'), error: null },
      sa_inspections_sp: { data: { id: 'r-1' }, error: null },
    })
    createAdminClient.mockReturnValue(client)
    expect(await fetchSharedInspection('tok-9')).toBeTruthy()
    expect(updates).toEqual(['inspection_share_tokens'])
    expect(audit).not.toHaveBeenCalled()
  })
  it('still serves the report, logs the failure and skips the first-view audit when the last_seen_at stamp write errors', async () => {
    const { client, updates } = fakeAdmin(
      { inspection_share_tokens: TOKEN_OK, sa_inspections_sp: { data: { id: 'r-1' }, error: null } },
      { data: null, error: { message: 'stamp boom' } },
    )
    createAdminClient.mockReturnValue(client)
    expect(await fetchSharedInspection('tok-10')).toBeTruthy()
    expect(updates).toEqual(['inspection_share_tokens'])
    expect(logFail).toHaveBeenCalledWith('[share-link] public stamp failed (inspection)', 'stamp boom')
    expect(audit).not.toHaveBeenCalled()
  })
})
