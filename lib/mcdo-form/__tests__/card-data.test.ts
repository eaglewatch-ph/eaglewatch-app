// @vitest-environment node
// The queue's "Sent to McDo" card reads only the scoped backlog counts: no AI budget, key pool or pace. Synthetic data only.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const w = vi.hoisted(() => ({
  scope: { ok: true, scope: { storeIds: ['s1'], detachmentIds: ['d1'] } } as
    | { ok: true; scope: { storeIds: string[]; detachmentIds: string[] } }
    | { ok: false },
  rpc: vi.fn(),
  getBudgetState: vi.fn(),
  getKeyPoolView: vi.fn(),
}))

vi.mock('@/lib/auth', () => ({ requireSaOrAdmin: async () => ({ isAdmin: false, storeIds: ['s1'], detachmentIds: ['d1'] }) }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: w.rpc }) }))
vi.mock('@/lib/uir/scope', () => ({ resolveClientUirScopeChecked: async () => w.scope }))
vi.mock('@/lib/ai-grammar/settings', () => ({ getBudgetState: w.getBudgetState }))
vi.mock('@/lib/ai-grammar/key-pool', () => ({ getKeyPoolView: w.getKeyPoolView }))
vi.mock('../targets', () => ({ mcdoTargetConfig: () => null }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestNow: () => Date.parse('2026-11-13T04:00:00Z') }))

import { loadMcdoCard } from '../card-data'
import { mcdoCardSummary } from '../card'
import { loadMcdoProgress, type McdoAccess } from '../progress'

const SA: McdoAccess = { isAdmin: false, storeIds: ['s1'], detachmentIds: ['d1'] }
const ADMIN: McdoAccess = { isAdmin: true, storeIds: [], detachmentIds: [] }

const RPC_DATA = {
  scoped: {
    backlog: { total: 1000, sent: 300, duplicate: 20, repeat: 10, held: 50, queued: 5, awaitingAi: 2, uncertain: 1, failed: 3, notEligibleAfterApproval: 4 },
    ai: {}, newLane: {}, daily: [], heldByReason: [], byMonth: [], byColour: [], topStoresRemaining: [],
  },
  global: {
    todayPht: '2026-11-13', backlogEnabled: true, ramp: { day1: 50, days2to4: 200, after: 600 },
    windowStart: '08:00', windowEnd: '18:00', sendDaysPht: [], sentTodayBacklog: 0, backlogRemainingToSend: 660,
  },
}

beforeEach(() => {
  vi.clearAllMocks()
  w.scope = { ok: true, scope: { storeIds: ['s1'], detachmentIds: ['d1'] } }
  w.rpc.mockResolvedValue({ data: RPC_DATA, error: null })
  w.getBudgetState.mockResolvedValue({ capUsd: 100, spendUsd: 10, filingPaused: false, reviewPaused: false, unavailable: false })
  w.getKeyPoolView.mockResolvedValue(null)
})

describe('loadMcdoCard', () => {
  it('reads neither the AI budget nor the key pool (admin or SA)', async () => {
    await loadMcdoCard(SA)
    await loadMcdoCard(ADMIN)
    expect(w.rpc).toHaveBeenCalledTimes(2)
    expect(w.getBudgetState).not.toHaveBeenCalled()
    expect(w.getKeyPoolView).not.toHaveBeenCalled()
  })

  it('adds the new lane to the card: one combined waiting / held figure', async () => {
    w.rpc.mockResolvedValue({
      data: { ...RPC_DATA, scoped: { ...RPC_DATA.scoped, newQueue: { total: 10, sent: 4, duplicate: 1, repeat: 0, held: 2, queued: 3 } } },
      error: null,
    })
    // backlog 1000 - (300 + 20 + 10) = 670 waiting, held 50; new lane 10 - (4 + 1) = 5 waiting, held 2
    expect(await loadMcdoCard(SA)).toEqual({ notYetSent: 675, held: 52 })
  })

  it('shows the same numbers as the progress page for the same fixture, with the same scope argument', async () => {
    const card = await loadMcdoCard(SA)
    const view = await loadMcdoProgress({ access: SA, nowMs: 0 })
    expect(card).toEqual(mcdoCardSummary(view.backlog))
    expect(card).toEqual({ notYetSent: 670, held: 50 })
    expect(w.rpc.mock.calls[0]).toEqual(w.rpc.mock.calls[1])
    expect(w.rpc.mock.calls[0]).toEqual(['uir_mcdo_progress', { p: { detachment_ids: ['d1'], store_ids: ['s1'] } }])
  })

  it('fails closed: a failed scope lookup hides the card and reads nothing', async () => {
    w.scope = { ok: false }
    expect(await loadMcdoCard(SA)).toBeNull()
    expect(w.rpc).not.toHaveBeenCalled()
  })

  it('hides the card when the numbers cannot be read (RPC error or malformed answer)', async () => {
    w.rpc.mockResolvedValueOnce({ data: null, error: { code: '42501' } })
    expect(await loadMcdoCard(SA)).toBeNull()
    w.rpc.mockResolvedValueOnce({ data: { scoped: {} }, error: null })
    expect(await loadMcdoCard(SA)).toBeNull()
  })
})
