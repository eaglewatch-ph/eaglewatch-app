import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

const loadEndedStores = vi.fn()
const readAutoCloseEnabled = vi.fn()
const loadManpowerListedIds = vi.fn()
const createAdminClient = vi.fn(() => ({ admin: true }))
let nowMs = Date.parse('2026-11-10T04:00:00Z') // 12:00 PHT Nov 10

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => createAdminClient() }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestNow: () => nowMs }))
vi.mock('@/lib/detachments/auto-close-settings', () => ({ readAutoCloseEnabled: (...a: unknown[]) => readAutoCloseEnabled(...a) }))
vi.mock('@/lib/detachments/auto-close', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/detachments/auto-close')>()),
  loadEndedStores: (...a: unknown[]) => loadEndedStores(...a),
  loadManpowerListedIds: (...a: unknown[]) => loadManpowerListedIds(...a),
}))

import EndedManhoursCard from '../EndedManhoursCard'

const ctx = (over: Partial<RoleHomeContext> = {}): RoleHomeContext => ({
  role: 'sa', viewerUserId: 'u1', employeeId: 'e1', detachmentIds: ['d1', 'd2'],
  sa: { detachmentClients: { d1: 'McDonalds', d2: 'Planet Sports', d3: 'Other' } },
  ...over,
} as unknown as RoleHomeContext)

const detail = { postedGuardCount: 2, onLoanCount: 0, onLoanLegacyCount: 0, disputedCount: 0, incomingCount: 0, startDate: null, statusChangedOn: null }
const held = (id: string, over: Record<string, unknown> = {}) => ({ id, name: `Store ${id}`, lastEnd: '2026-10-25', reason: 'guards_posted', secondary: null, detail, ...over })

beforeEach(() => {
  loadEndedStores.mockReset()
  readAutoCloseEnabled.mockReset().mockResolvedValue({ ok: true, enabled: true })
  createAdminClient.mockClear()
  loadManpowerListedIds.mockReset().mockImplementation(async (_sb: unknown, ids: string[]) => new Set(ids))
  nowMs = Date.parse('2026-11-10T04:00:00Z')
})

describe('EndedManhoursCard', () => {
  it('error: shows the fixed text, not a zero and not the exception', async () => {
    loadEndedStores.mockRejectedValue(new Error('Auto-close read failed'))
    render(await EndedManhoursCard({ ctx: ctx() }))
    expect(screen.getByText("Couldn't load this right now.")).toBeTruthy()
    expect(screen.queryByText(/Auto-close read failed/)).toBeNull()
    expect(screen.queryByText('0')).toBeNull()
  })

  it('error when the admin client cannot be created', async () => {
    createAdminClient.mockImplementationOnce(() => { throw new Error('no key') })
    render(await EndedManhoursCard({ ctx: ctx() }))
    expect(screen.getByText("Couldn't load this right now.")).toBeTruthy()
  })

  it('empty: the none-of-your-stores line and a zero hero', async () => {
    loadEndedStores.mockResolvedValue({ close: [], held: [] })
    render(await EndedManhoursCard({ ctx: ctx() }))
    expect(screen.getByText('None of your stores have run out of authorized manhours.')).toBeTruthy()
    expect(screen.getByText('0')).toBeTruthy()
  })

  it('empty scope: still renders the empty state (the loader answers [] without a query)', async () => {
    loadEndedStores.mockResolvedValue({ close: [], held: [] })
    render(await EndedManhoursCard({ ctx: ctx({ detachmentIds: [] }) }))
    expect(loadEndedStores).toHaveBeenCalledWith(expect.anything(), '2026-11-10', { detachmentIds: [] })
    expect(screen.getByText('None of your stores have run out of authorized manhours.')).toBeTruthy()
  })

  it('rows: hero count, name, SA wording, footnote', async () => {
    loadEndedStores.mockResolvedValue({
      close: [{ id: 'd1', name: 'McDo One', lastEnd: '2026-10-25', status: 'operational' }],
      held: [held('d2', { name: 'PS Two' }), held('d3', { name: 'Other Three' })],
    })
    render(await EndedManhoursCard({ ctx: ctx() }))
    expect(screen.getByText('3')).toBeTruthy()
    expect(screen.getByText('Manhours ended Oct 25, 2026 · eligible now; next automatic run Nov 11, 2026 02:30 PHT')).toBeTruthy()
    expect(screen.getAllByText('Manhours ended Oct 25, 2026 · 2 guards still posted · an admin will review it')).toHaveLength(2)
    expect(screen.getByText('Heads-up only. Admins close stores.')).toBeTruthy()
  })

  it('links: McDonalds and Planet Sports stores still on this week\'s Manpower page link to their row; other clients and stores the Manpower pages would not list have no link', async () => {
    // today = Tue 2026-11-10 PHT; the loader (the pages' own hasLiveRequirement) says d4 and d5 net to zero this week.
    loadManpowerListedIds.mockResolvedValue(new Set(['d1', 'd2', 'd3']))
    loadEndedStores.mockResolvedValue({
      close: [
        { id: 'd1', name: 'McDo One', lastEnd: '2026-11-08', status: 'operational' },
        { id: 'd4', name: 'McDo Old', lastEnd: '2026-11-07', status: 'operational' },
      ],
      held: [
        held('d2', { name: 'PS Two', lastEnd: '2026-11-09' }),
        held('d5', { name: 'PS Old', lastEnd: '2026-10-25' }),
        held('d3', { name: 'Other Three', lastEnd: '2026-11-09' }),
      ],
    })
    const clients = { d1: 'McDonalds', d2: 'Planet Sports', d3: 'Other', d4: 'McDonalds', d5: 'Planet Sports' }
    render(await EndedManhoursCard({ ctx: ctx({ detachmentIds: ['d1', 'd2', 'd3', 'd4', 'd5'], sa: { detachmentClients: clients } } as unknown as Partial<RoleHomeContext>) }))
    expect(screen.getByText('McDo One').closest('a')?.getAttribute('href')).toBe('/dashboard/reports/securityassistant/mcdonalds/manpower#store-d1')
    expect(screen.getByText('PS Two').closest('a')?.getAttribute('href')).toBe('/dashboard/reports/securityassistant/planet-sports/manpower#store-d2')
    expect(screen.getByText('Other Three').closest('a')).toBeNull()
    expect(screen.getByText('McDo Old').closest('a')).toBeNull()
    expect(screen.getByText('PS Old').closest('a')).toBeNull()
  })

  it('asks the Manpower-listing read only for the shown rows of a client with a Manpower page, with the request-clock today', async () => {
    loadEndedStores.mockResolvedValue({ close: [], held: Array.from({ length: 8 }, (_, i) => held(`d${i}`, { name: `S${i}` })) })
    const clients = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`d${i}`, i === 1 ? 'Other' : 'McDonalds']))
    render(await EndedManhoursCard({ ctx: ctx({ detachmentIds: Object.keys(clients), sa: { detachmentClients: clients } } as unknown as Partial<RoleHomeContext>) }))
    expect(loadManpowerListedIds).toHaveBeenCalledTimes(1)
    expect(loadManpowerListedIds).toHaveBeenCalledWith({ admin: true }, ['d0', 'd2', 'd3', 'd4', 'd5'], '2026-11-10')
  })

  it('a failed listing read keeps the card, with no links', async () => {
    loadEndedStores.mockResolvedValue({ close: [{ id: 'd1', name: 'McDo One', lastEnd: '2026-11-09', status: 'operational' }], held: [] })
    loadManpowerListedIds.mockRejectedValue(new Error('Manpower link read failed'))
    render(await EndedManhoursCard({ ctx: ctx() }))
    expect(screen.getByText('McDo One').closest('a')).toBeNull()
    expect(screen.queryByText("Couldn't load this right now.")).toBeNull()
  })

  it('shows 6 rows and "+N more"', async () => {
    loadEndedStores.mockResolvedValue({ close: [], held: Array.from({ length: 8 }, (_, i) => held(`d${i}`, { name: `S${i}` })) })
    render(await EndedManhoursCard({ ctx: ctx() }))
    expect(screen.getByText('8')).toBeTruthy()
    expect(screen.getByText('+2 more')).toBeTruthy()
    expect(screen.queryByText('S6')).toBeNull()
  })

  it('uses the request clock for "today" and the next run (01:59 vs 02:31 PHT)', async () => {
    loadEndedStores.mockResolvedValue({ close: [{ id: 'd1', name: 'McDo One', lastEnd: '2026-10-25', status: 'operational' }], held: [] })
    nowMs = Date.parse('2026-11-09T17:59:00Z') // 01:59 PHT Nov 10
    const a = render(await EndedManhoursCard({ ctx: ctx() }))
    expect(screen.getByText(/next automatic run Nov 10, 2026 02:30 PHT/)).toBeTruthy()
    expect(loadEndedStores).toHaveBeenLastCalledWith(expect.anything(), '2026-11-10', expect.anything())
    a.unmount()
    nowMs = Date.parse('2026-11-09T18:31:00Z') // 02:31 PHT Nov 10
    render(await EndedManhoursCard({ ctx: ctx() }))
    expect(screen.getByText(/next automatic run Nov 11, 2026 02:30 PHT/)).toBeTruthy()
  })

  it('setting states reach the text: switched off and could not be checked', async () => {
    loadEndedStores.mockResolvedValue({ close: [], held: [held('d1')] })
    readAutoCloseEnabled.mockResolvedValue({ ok: true, enabled: false })
    const a = render(await EndedManhoursCard({ ctx: ctx() }))
    expect(screen.getByText(/automatic closing is switched off/)).toBeTruthy()
    a.unmount()
    readAutoCloseEnabled.mockResolvedValue({ ok: false, reason: 'invalid' })
    render(await EndedManhoursCard({ ctx: ctx() }))
    expect(screen.getByText(/automatic closing status could not be checked/)).toBeTruthy()
  })

  it('reads with the admin client, scoped to ctx.detachmentIds only (extra props are ignored)', async () => {
    loadEndedStores.mockResolvedValue({ close: [], held: [] })
    const props = { ctx: ctx({ detachmentIds: ['d9'] }), detachmentIds: ['evil'], as: 'someone-else' } as unknown as { ctx: RoleHomeContext }
    render(await EndedManhoursCard(props))
    expect(loadEndedStores).toHaveBeenCalledTimes(1)
    expect(loadEndedStores).toHaveBeenCalledWith({ admin: true }, '2026-11-10', { detachmentIds: ['d9'] })
    expect(readAutoCloseEnabled).toHaveBeenCalledWith({ admin: true })
  })

  it('renders no person name even if the loader were to carry one in a spare field', async () => {
    loadEndedStores.mockResolvedValue({ close: [], held: [held('d1', { guardName: 'Juan Dela Cruz', detail: { ...detail, guardNames: ['Juan Dela Cruz'] } })] })
    const { container } = render(await EndedManhoursCard({ ctx: ctx() }))
    expect(container.textContent).not.toMatch(/Juan|Dela Cruz/)
  })
})
