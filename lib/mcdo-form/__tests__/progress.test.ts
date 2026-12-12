// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const w = vi.hoisted(() => ({
  scope: { ok: true, scope: { storeIds: ['s1'], detachmentIds: ['d1'] } } as
    | { ok: true; scope: { storeIds: string[]; detachmentIds: string[] } }
    | { ok: false },
  rpc: vi.fn(),
  production: true,
  budget: { capUsd: 100, spendUsd: 10, filingPaused: false, reviewPaused: false, unavailable: false },
  pool: null as unknown,
}))

vi.mock('@/lib/auth', () => ({ requireSaOrAdmin: async () => ({ isAdmin: false, storeIds: ['s1'], detachmentIds: ['d1'] }) }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: w.rpc }) }))
vi.mock('@/lib/uir/scope', () => ({ resolveClientUirScopeChecked: async () => w.scope }))
vi.mock('@/lib/ai-grammar/settings', () => ({ getBudgetState: async () => w.budget }))
vi.mock('@/lib/ai-grammar/key-pool', () => ({ getKeyPoolView: async () => w.pool }))
vi.mock('../targets', () => ({ mcdoTargetConfig: () => (w.production ? { target: 'mcdo', formId: 'x', formUrl: 'https://forms.office.com/r?id=SECRET' } : null) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestNow: () => Date.parse('2026-11-13T04:00:00Z') }))

import { loadMcdoProgress, todayBacklogLimit, type McdoAccess } from '../progress'
import { backlogAllowance } from '../pace'

const NOW = Date.parse('2026-11-13T04:00:00Z') // 12:00 PHT, 2026-11-13
const ADMIN: McdoAccess = { isAdmin: true, storeIds: [], detachmentIds: [] }
const SA: McdoAccess = { isAdmin: false, storeIds: ['s1'], detachmentIds: ['d1'] }

function scoped(over: Record<string, unknown> = {}) {
  return {
    backlog: { total: 1000, sent: 300, duplicate: 20, repeat: 10, held: 50, queued: 5, awaitingAi: 2, uncertain: 1, failed: 3, notEligibleAfterApproval: 4 },
    ai: { tidied: 200, noFixes: 90, awaitingAi: 2, aiFailed: 1 },
    newLane: { sentToday: 4, sent7d: 20, avgMinutesApproveToSent: 12.5 },
    doneUpTo: '2026-05-01',
    daily: Array.from({ length: 30 }, (_, i) => ({ day: `2026-10-${String(15 + i).padStart(2, '0')}`, backlog: i === 29 ? 70 : 10, new: 1, failed: i === 5 ? 2 : 0 })),
    heldByReason: [{ reason: 'no_store_link', count: 40 }, { reason: 'mystery_code', count: 10 }],
    byMonth: [{ month: '2026-01', sent: 100, remaining: 5 }],
    byColour: [{ colour: 'Red', total: 10, sent: 5, remaining: 5 }],
    topStoresRemaining: [{ storeId: 'store-uuid-1', name: 'McDo Alpha', remaining: 7 }],
    ...over,
  }
}

function glob(over: Record<string, unknown> = {}) {
  return {
    todayPht: '2026-11-13',
    backlogEnabled: true, newEnabled: true, backlogPaused: false, aiPaused: false, sendPaused: false,
    importConfirmed: true, formApproved: true, formChanged: false,
    backlogStartedOn: '2026-11-10', continueAt: '2026-11-13T01:00:00Z', backoffUntil: null, lastSentAt: '2026-11-13T03:50:00Z',
    aiPausedReason: 'Anthropic said: sk-ant-secret', sendPausedReason: 'POST https://forms.office.com/r?id=SECRET failed',
    ramp: { day1: 50, days2to4: 200, after: 600 },
    windowStart: '08:00', windowEnd: '18:00', newCapRun: 5, newCapDay: 100,
    sendDaysPht: ['2026-11-10', '2026-11-11', '2026-11-12'],
    sentTodayBacklog: 70, sentTodayNew: 4, backlogRemainingToSend: 660, queuedNow: 5,
    oldestNewReadyAt: null, oldestBacklogTouchedAt: null, lastBacklogSentAt: '2026-11-13T03:50:00Z',
    ...over,
  }
}

function setRpc(s: Record<string, unknown> = scoped(), g: Record<string, unknown> = glob()) {
  w.rpc.mockResolvedValue({ data: { scoped: s, global: g }, error: null })
}

const ids = (v: { banners: { id: string }[] }) => v.banners.map((b) => b.id)

beforeEach(() => {
  w.scope = { ok: true, scope: { storeIds: ['s1'], detachmentIds: ['d1'] } }
  w.rpc.mockReset()
  w.production = true
  w.pool = null
  w.budget = { capUsd: 100, spendUsd: 10, filingPaused: false, reviewPaused: false, unavailable: false }
  setRpc()
})

describe('loadMcdoProgress scope', () => {
  it('fails closed when the scope lookup fails: nothing is read', async () => {
    w.scope = { ok: false }
    await expect(loadMcdoProgress({ access: SA, nowMs: NOW })).rejects.toThrow(/scope unavailable/)
    expect(w.rpc).not.toHaveBeenCalled()
  })

  it('passes the viewer scope (detachments AND stores) to the RPC', async () => {
    await loadMcdoProgress({ access: SA, nowMs: NOW })
    expect(w.rpc).toHaveBeenCalledWith('uir_mcdo_progress', { p: { detachment_ids: ['d1'], store_ids: ['s1'] } })
  })

  it('throws (no partial page) when the RPC errors', async () => {
    w.rpc.mockResolvedValue({ data: null, error: { message: 'boom' } })
    await expect(loadMcdoProgress({ access: SA, nowMs: NOW })).rejects.toThrow(/progress unavailable/)
  })

  it('throws on a payload that is not the expected shape', async () => {
    w.rpc.mockResolvedValue({ data: { scoped: {}, global: {} }, error: null })
    await expect(loadMcdoProgress({ access: SA, nowMs: NOW })).rejects.toThrow(/progress unavailable/)
  })
})

describe('estimate', () => {
  it('an SA sees the same estimate as an admin: it comes from the global block, not the scoped counts', async () => {
    const sa = await loadMcdoProgress({ access: SA, nowMs: NOW })
    setRpc(scoped({ backlog: { total: 10, sent: 1, duplicate: 0, repeat: 0, held: 0, queued: 0, awaitingAi: 0, uncertain: 0, failed: 0, notEligibleAfterApproval: 0 } }))
    const admin = await loadMcdoProgress({ access: ADMIN, nowMs: NOW })
    expect(sa.pace.estimate).toEqual(admin.pace.estimate)
    expect(sa.pace.estimate.finishDatePht).not.toBeNull()
  })

  it('today limit equals the sender allowance (day 4 -> days2to4 ramp)', async () => {
    const v = await loadMcdoProgress({ access: SA, nowMs: NOW })
    expect(v.pace.dayNumber).toBe(4)
    expect(v.pace.dailyLimit).toBe(200)
    expect(v.pace.sentToday).toBe(70)
    const g = glob()
    const a = backlogAllowance({
      nowIso: new Date(NOW).toISOString(),
      s: { backlogEnabled: true, backlogPaused: false, aiPaused: false, sendPaused: false, continueAt: g.continueAt as string, ramp: g.ramp as never, windowStart: '08:00', windowEnd: '18:00' },
      sendDaysPht: g.sendDaysPht as string[], sentTodayBacklog: 70,
    })
    expect(a.allowed + 70).toBe(v.pace.dailyLimit)
    expect(todayBacklogLimit(g.ramp as never, 1)).toBe(50)
    expect(todayBacklogLimit(g.ramp as never, 5)).toBe(600)
  })

  it('names the block when the switch is off', async () => {
    setRpc(scoped(), glob({ backlogEnabled: false }))
    const v = await loadMcdoProgress({ access: SA, nowMs: NOW })
    expect(v.pace.estimate.finishDatePht).toBeNull()
    expect(v.pace.estimate.blockedBy).toBe('switch_off')
  })

  it('computes the 7-day average from the scoped daily series', async () => {
    const v = await loadMcdoProgress({ access: SA, nowMs: NOW })
    // last 7 days backlog: 6 x 10 + 70 = 130
    expect(v.pace.avg7).toBeCloseTo(130 / 7, 5)
  })
})

describe('banners', () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['backlog_paused', { backlogPaused: true }],
    ['awaiting_continue', { continueAt: null }],
    ['ai_paused', { aiPaused: true }],
    ['form_changed', { formChanged: true }],
    ['send_paused', { sendPaused: true }],
    ['new_cap', { sentTodayNew: 100 }],
    ['backlog_off', { backlogEnabled: false }],
  ]
  for (const [id, over] of cases) {
    it(`raises ${id}`, async () => {
      setRpc(scoped(), glob(over))
      const v = await loadMcdoProgress({ access: SA, nowMs: NOW })
      expect(ids(v)).toContain(id)
    })
  }

  it('raises none of them on a healthy day', async () => {
    const v = await loadMcdoProgress({ access: SA, nowMs: NOW })
    expect(ids(v)).toEqual([])
  })

  // NOW = 12:00 PHT on 2026-11-13, window 08:00-18:00 in glob(), so a stale backlog row has one 10-hour window-day.
  it('names the new lane when its oldest sendable row has waited over 30 minutes', async () => {
    setRpc(scoped(), glob({ oldestNewReadyAt: '2026-11-13T03:10:00Z' }))
    const v = await loadMcdoProgress({ access: SA, nowMs: NOW })
    expect(ids(v)).toEqual(['stalled_new'])
    expect(v.banners[0].text).toMatch(/new-UIR lane/)
    setRpc(scoped(), glob({ oldestNewReadyAt: '2026-11-13T03:40:00Z' }))
    expect(ids(await loadMcdoProgress({ access: SA, nowMs: NOW }))).toEqual([])
  })

  it('names the backlog when a sendable row had no progress for a full window-day, in window time', async () => {
    // 11-12 12:00 PHT -> now 11-13 12:00 PHT = 6h + 4h = 10h of window time... 08:00-18:00 gives 6 + 4 = 10h: stalled
    setRpc(scoped(), glob({ oldestBacklogTouchedAt: '2026-11-12T04:00:00Z', lastBacklogSentAt: null, continueAt: null, sentTodayBacklog: 0, sendDaysPht: [] }))
    const v = await loadMcdoProgress({ access: SA, nowMs: NOW })
    expect(ids(v)).toEqual(['stalled_backlog'])
    expect(v.banners[0].text).toMatch(/backlog/i)
    // touched yesterday 15:00 PHT: 3h + 4h = 7h of window time, not a full window-day
    setRpc(scoped(), glob({ oldestBacklogTouchedAt: '2026-11-12T07:00:00Z', lastBacklogSentAt: null, continueAt: null, sentTodayBacklog: 0, sendDaysPht: [] }))
    expect(ids(await loadMcdoProgress({ access: SA, nowMs: NOW }))).toEqual([])
  })

  it('a stale backlog row is not stalled while awaiting continue, over the day allowance or paused', async () => {
    const stale = { oldestBacklogTouchedAt: '2026-11-01T04:00:00Z', lastBacklogSentAt: null }
    setRpc(scoped(), glob({ ...stale, continueAt: null }))
    expect(ids(await loadMcdoProgress({ access: SA, nowMs: NOW }))).not.toContain('stalled_backlog')
    setRpc(scoped(), glob({ ...stale, sentTodayBacklog: 200 }))
    expect(ids(await loadMcdoProgress({ access: SA, nowMs: NOW }))).not.toContain('stalled_backlog')
    setRpc(scoped(), glob({ ...stale, backlogPaused: true }))
    expect(ids(await loadMcdoProgress({ access: SA, nowMs: NOW }))).not.toContain('stalled_backlog')
  })

  it('is not stalled overnight: 02:00 PHT, backlog row last touched 20:30 PHT the day before', async () => {
    setRpc(scoped(), glob({ oldestBacklogTouchedAt: '2026-11-12T12:30:00Z', lastBacklogSentAt: null, windowStart: '07:00', windowEnd: '21:00' }))
    const v = await loadMcdoProgress({ access: SA, nowMs: Date.parse('2026-11-12T18:00:00Z') })
    expect(ids(v)).not.toContain('stalled_backlog')
  })

  it('does not call it stalled while a pause flag is set, or with nothing sendable', async () => {
    setRpc(scoped(), glob({ oldestNewReadyAt: '2026-11-13T02:00:00Z', sendPaused: true }))
    expect(ids(await loadMcdoProgress({ access: SA, nowMs: NOW }))).not.toContain('stalled_new')
    setRpc(scoped(), glob({ oldestNewReadyAt: null, oldestBacklogTouchedAt: null }))
    const v = await loadMcdoProgress({ access: SA, nowMs: NOW })
    expect(ids(v).filter((id) => id.startsWith('stalled'))).toEqual([])
  })

  it('says so when this is not production', async () => {
    w.production = false
    const v = await loadMcdoProgress({ access: SA, nowMs: NOW })
    expect(ids(v)).toContain('not_production')
    expect(v.production).toBe(false)
  })

  it('warns from 80 percent of the AI cap and escalates at 100', async () => {
    w.budget = { capUsd: 100, spendUsd: 80, filingPaused: false, reviewPaused: false, unavailable: false }
    const warn = await loadMcdoProgress({ access: SA, nowMs: NOW })
    expect(warn.banners.find((b) => b.id === 'ai_spend')?.severity).toBe('warn')
    w.budget = { capUsd: 100, spendUsd: 100, filingPaused: true, reviewPaused: true, unavailable: false }
    const hit = await loadMcdoProgress({ access: SA, nowMs: NOW })
    expect(hit.banners.find((b) => b.id === 'ai_spend')?.severity).toBe('error')
    w.budget = { capUsd: 100, spendUsd: 79, filingPaused: false, reviewPaused: false, unavailable: false }
    expect(ids(await loadMcdoProgress({ access: SA, nowMs: NOW }))).not.toContain('ai_spend')
  })
})

describe('projection', () => {
  it('drops raw reasons, ids, URLs and every field the page does not show', async () => {
    const v = await loadMcdoProgress({ access: SA, nowMs: NOW })
    const json = JSON.stringify(v)
    for (const secret of ['sk-ant-secret', 'SECRET', 'forms.office.com', 'store-uuid-1', 'aiPausedReason', 'sendPausedReason', 'storeId', 'continueAt', 'importConfirmed']) {
      expect(json).not.toContain(secret)
    }
    expect(v.topStores).toEqual([{ name: 'McDo Alpha', remaining: 7 }])
  })

  it('shows AI spend in dollars to admins only', async () => {
    const sa = await loadMcdoProgress({ access: SA, nowMs: NOW })
    const admin = await loadMcdoProgress({ access: ADMIN, nowMs: NOW })
    expect(sa.ai.spend).toBeNull()
    expect(admin.ai.spend).toMatchObject({ capUsd: 100, spendUsd: 10 })
    expect(admin.isAdmin).toBe(true)
    expect(sa.isAdmin).toBe(false)
  })

  it('builds the progress numbers and labels held reasons in words', async () => {
    const v = await loadMcdoProgress({ access: SA, nowMs: NOW })
    expect(v.backlog.done).toBe(330)
    expect(v.backlog.percentDone).toBe(33)
    expect(v.backlog.percentHeld).toBe(5)
    expect(v.heldByReason[0]).toMatchObject({ reason: 'no_store_link', count: 40 })
    expect(v.heldByReason[0].label).not.toBe('no_store_link')
    // an unknown code is not linked to the held list
    expect(v.heldByReason[1]).toMatchObject({ reason: null, count: 10 })
    expect(v.daily).toHaveLength(30)
    expect(v.doneUpTo).toBe('2026-05-01')
  })
})
