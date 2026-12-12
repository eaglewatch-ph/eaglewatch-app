// resolveSaUirReadAccess mirrors the row-scope SELECT policy "guard_uirs: read scoped" (20261201100200): the own arm is the
// detachment arm, or the STORE arm only when the row has no detachment. A covered-site UIR filed by a guard whose home store is one
// of the viewer's own stores must therefore read as 'covering' (view-only), never 'own' (#2170).
import { describe, it, expect, vi, beforeEach } from 'vitest'

const loadViewerCoverageWindows = vi.hoisted(() => vi.fn())
vi.mock('@/lib/coverage-windows', () => ({ loadViewerCoverageWindows }))

import { resolveSaUirReadAccess } from './read-access'
import type { SaAccess } from '@/lib/auth'

const sa: SaAccess = {
  userId: 'u-sa', roles: ['sa'], isAdmin: false, isSa: true, employeeId: 'e-sa', storeIds: ['store-own'], detachmentIds: ['det-own'],
  stores: [], headClientIds: [], ownStoreIds: ['store-own'], ownDetachmentIds: ['det-own'],
}
const admin: SaAccess = { ...sa, isAdmin: true, storeIds: [], detachmentIds: [] }
const INCIDENT = '2026-11-10T02:00:00Z'

beforeEach(() => {
  vi.clearAllMocks()
  loadViewerCoverageWindows.mockResolvedValue({ ok: true, windows: [{ detachmentId: 'det-covered', from: '2026-11-01', until: '2026-11-30' }] })
})

describe('resolveSaUirReadAccess', () => {
  it('admin: own', async () => {
    expect(await resolveSaUirReadAccess({}, admin, { store_id: 'x', detachment_id: 'y', incident_date: INCIDENT })).toBe('own')
  })
  it('a row at an own detachment is own', async () => {
    expect(await resolveSaUirReadAccess({}, sa, { store_id: null, detachment_id: 'det-own', incident_date: INCIDENT })).toBe('own')
  })
  it('a store-only row (no detachment) at an own store is own', async () => {
    expect(await resolveSaUirReadAccess({}, sa, { store_id: 'store-own', detachment_id: null, incident_date: INCIDENT })).toBe('own')
  })
  it('#2170: own store_id but a COVERED detachment is covering (view-only), not own', async () => {
    expect(await resolveSaUirReadAccess({}, sa, { store_id: 'store-own', detachment_id: 'det-covered', incident_date: INCIDENT })).toBe('covering')
  })
  it('own store_id but a detachment outside scope and coverage is denied', async () => {
    expect(await resolveSaUirReadAccess({}, sa, { store_id: 'store-own', detachment_id: 'det-other', incident_date: INCIDENT })).toBe('denied')
  })
  it('a covered detachment outside the window dates is denied', async () => {
    expect(await resolveSaUirReadAccess({}, sa, { store_id: null, detachment_id: 'det-covered', incident_date: '2026-12-05T02:00:00Z' })).toBe('denied')
  })
  it('#2172: the coverage read is bounded to the Manila day of the incident', async () => {
    const db = {}
    await resolveSaUirReadAccess(db, sa, { store_id: null, detachment_id: 'det-covered', incident_date: '2026-11-10T17:00:00Z' })
    // from = the Manila day 12 h earlier (the policy's night tail), to = the incident's own Manila day
    expect(loadViewerCoverageWindows).toHaveBeenCalledWith(db, 'u-sa', { from: '2026-11-10', to: '2026-11-11' })
  })
  // The policy's 12 h night tail (20261219100300): a row is also admitted when its Manila date 12 h EARLIER is inside the window.
  it('night tail allow: a report at 08:00 Manila the morning after the window ends is covering (the detail page must open what the list admits)', async () => {
    expect(await resolveSaUirReadAccess({}, sa, { store_id: null, detachment_id: 'det-covered', incident_date: '2026-12-01T00:00:00Z' })).toBe('covering')
  })
  it('night tail deny: a report past the 12 h tail (13:00 Manila the morning after) is denied', async () => {
    expect(await resolveSaUirReadAccess({}, sa, { store_id: null, detachment_id: 'det-covered', incident_date: '2026-12-01T05:00:00Z' })).toBe('denied')
  })
  it('night tail deny: with no window at all, a post-midnight report is denied', async () => {
    loadViewerCoverageWindows.mockResolvedValue({ ok: true, windows: [] })
    expect(await resolveSaUirReadAccess({}, sa, { store_id: null, detachment_id: 'det-covered', incident_date: '2026-12-01T00:00:00Z' })).toBe('denied')
  })
  it('night tail deny: the tail applies to the window of the SAME detachment only', async () => {
    expect(await resolveSaUirReadAccess({}, sa, { store_id: null, detachment_id: 'det-other', incident_date: '2026-12-01T00:00:00Z' })).toBe('denied')
  })
  it('a failed coverage lookup is unavailable, never denied', async () => {
    loadViewerCoverageWindows.mockResolvedValue({ ok: false })
    expect(await resolveSaUirReadAccess({}, sa, { store_id: 'store-own', detachment_id: 'det-covered', incident_date: INCIDENT })).toBe('unavailable')
  })
})
