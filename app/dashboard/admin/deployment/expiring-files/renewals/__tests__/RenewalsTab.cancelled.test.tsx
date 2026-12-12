import { beforeEach, describe, expect, it, vi } from 'vitest'

// A failed paper-for-cancelled-renewals read hides that section (never the tab) and is logged with a constant message.
const h = vi.hoisted(() => ({ cityPerms: vi.fn(async (..._a: unknown[]) => ({ canAdd: true, canManage: true })), funnel: vi.fn(async (..._a: unknown[]) => null as unknown), cancelled: vi.fn(async (..._a: unknown[]) => [] as unknown[]), canEdit: true, pending: { rows: [] as unknown[], total: 0, page: 0 } as { rows: unknown[]; total: number; page: number; failed?: true },
  decided: { rows: [] as unknown[], total: 0, page: 0 } as { rows: unknown[]; total: number; page: number; failed?: true },
  waiting: { rows: [] as unknown[], total: 0, page: 0, ok: true } as { rows: unknown[]; total: number; page: number; ok: boolean } }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({}), canEditSection: () => h.canEdit }))
vi.mock('../queries', () => ({
  loadPendingSubmissions: async () => h.pending, loadDecidedSubmissions: async () => h.decided,
  loadWaitingAddressPage: async () => h.waiting, countWaitingAddresses: async () => 0,
}))
vi.mock('@/lib/option-lists/load', () => ({ loadCityOptionsForSession: async () => [] }))
vi.mock('@/lib/option-lists/permissions', () => ({ optionListPermissions: (...a: unknown[]) => h.cityPerms(...a) }))
vi.mock('@/lib/doc201/sa-grouping-server', () => ({ loadChainSaGroups: async () => ({ groups: {}, error: false }) }))
vi.mock('../funnel-queries', () => ({ loadFunnelPanelData: h.funnel }))
vi.mock('../RenewalsQueueClient', () => ({ default: () => null }))
vi.mock('../AdoptionFunnelPanel', () => ({ default: () => null }))
vi.mock('../CancelledPaperSection', () => ({ default: () => null }))
vi.mock('@/lib/doc201/copy-status', () => ({ loadCancelledPaper: h.cancelled }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-09' }))

import RenewalsTab from '../RenewalsTab'

const DET = '5d1f2f0e-8a54-4a56-9f55-0c1f3b7a9d10'
const kids = async () => ((await RenewalsTab({ sp: { detachment: DET } })) as any).props.children.flat(Infinity)
const section = (k: any[]) => k.filter(Boolean).find((c) => 'rows' in (c.props ?? {}) && 'canEdit' in (c.props ?? {}) === false) ?? k.filter(Boolean).find((c) => c.type?.name === 'default' && c.props?.rows !== undefined && c.props?.decided === undefined)

const client = (k: any[]) => k.filter(Boolean).find((c) => c.props?.decided !== undefined)

describe('RenewalsTab cancelled paper', () => {
  beforeEach(() => { h.cityPerms.mockReset(); h.cityPerms.mockResolvedValue({ canAdd: true, canManage: true }); h.funnel.mockReset(); h.funnel.mockResolvedValue(null); h.cancelled.mockReset(); h.canEdit = true; h.pending = { rows: [], total: 0, page: 0 }; h.decided = { rows: [], total: 0, page: 0 }; h.waiting = { rows: [], total: 0, page: 0, ok: true } })

  it('a failed read keeps the tab, hides the section (empty rows) and logs a constant message with the allowlisted detachment id', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.cancelled.mockRejectedValue(new Error('rpc down'))
    const k = await kids()
    expect(k.filter(Boolean).length).toBeGreaterThan(1) // the rest of the tab still renders
    expect(err).toHaveBeenCalledWith('[doc201] loadCancelledPaper', { detachmentId: DET, error: expect.any(Error) })
    expect(JSON.stringify(section(k)?.props?.rows ?? [])).toBe('[]')
    err.mockRestore()
  })

  it('does not read (or log) for a viewer who cannot edit', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.canEdit = false
    await kids()
    expect(h.cancelled).not.toHaveBeenCalled()
    expect(err).not.toHaveBeenCalled()
    err.mockRestore()
  })

  // Catches: the add-a-city permission lost on the way to the queue (an approver who may add cities can't record an unlisted one), or a failed permission read breaking the tab instead of just turning adding off.
  it('passes the city-add permission through; a failed or non-editor read means no adding and never breaks the tab', async () => {
    expect(client(await kids())?.props.canAddCity).toBe(true)
    expect(h.cityPerms).toHaveBeenCalledWith('city')
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.cityPerms.mockRejectedValue(new Error('rbac down'))
    expect(client(await kids())?.props.canAddCity).toBe(false)
    err.mockRestore()
    h.cityPerms.mockClear(); h.canEdit = false
    expect(client(await kids())?.props.canAddCity).toBe(false)
    expect(h.cityPerms).not.toHaveBeenCalled()
  })

  // Catches: the loader's failed flag dropped on the way to the client, which then prints a failed read as "No renewals waiting".
  it('passes a failed waiting-list read through to the queue', async () => {
    expect(client(await kids())?.props.pendingLoadFailed).toBe(false)
    h.pending = { rows: [], total: 0, page: 2, failed: true }
    expect(client(await kids())?.props.pendingLoadFailed).toBe(true)
  })

  // Catches: a failed History read (or addresses-to-check read) dropped on the way to the client, which then prints "No decided submissions yet".
  it('passes a failed History or addresses-to-check read through as one flag', async () => {
    const waitingKids = async () => ((await RenewalsTab({ sp: { raddr: 'waiting' } })) as any).props.children.flat(Infinity)
    expect(client(await kids())?.props.historyLoadFailed).toBe(false)
    h.decided = { rows: [], total: 0, page: 3, failed: true }
    expect(client(await kids())?.props.historyLoadFailed).toBe(true)
    expect(client(await waitingKids())?.props.historyLoadFailed).toBe(false) // the waiting view reads its own list, not the decided one
    h.waiting = { rows: [], total: 0, page: 3, ok: false }
    expect(client(await waitingKids())?.props.historyLoadFailed).toBe(true)
  })

  // Catches: one funnel read error (it throws) sending the WHOLE Renewals tab, queue included, to the admin error boundary.
  it('a failed funnel read keeps the queue, hands the panel null and logs a constant message', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.funnel.mockRejectedValue(new Error('notifications read failed'))
    const k = await kids()
    expect(client(k)).toBeTruthy() // the queue still renders
    expect(k.filter(Boolean).find((c: any) => 'data' in (c.props ?? {}))?.props.data).toBeNull()
    expect(err).toHaveBeenCalledWith('[doc201] loadFunnelPanelData', { error: expect.any(Error) })
    err.mockRestore()
  })
})
