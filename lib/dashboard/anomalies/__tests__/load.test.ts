// lib/dashboard/anomalies/__tests__/load.test.ts
// Verifies that getAnomalies() issues the guard_soundoffs history scan exactly
// ONCE (in load.ts) and passes the same soundoffParticipantIds to all rules.

import { describe, it, expect, vi, beforeEach } from 'vitest'

// ---------------------------------------------------------------------------
// Module mocks — must be declared before imports that use them
// ---------------------------------------------------------------------------

vi.mock('next/headers', () => ({
  cookies: vi.fn().mockReturnValue({ getAll: () => [] }),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
}))

vi.mock('@/lib/admin-rbac/access', () => ({
  // No `isAdmin` on this access: the sa-incomplete-duties rule (visibleWhen: canUseSaPayrollAdmin) is therefore
  // HIDDEN here and never evaluated — this file exercises the shared soundoff scan, not that rule. canViewSection
  // is mocked because visibility.ts -> admin-access.ts imports it.
  getAdminAccess: vi.fn().mockResolvedValue({ roles: ['super_admin'], classifications: [] }),
  canViewSection: vi.fn().mockReturnValue(true),
  // The 7th-day decisions card asks for edit too; false keeps it hidden here like the SA rule.
  canEditSection: vi.fn().mockReturnValue(false),
}))

vi.mock('@/lib/dashboard/rbac-visibility', () => ({
  canSeeClassification: vi.fn().mockReturnValue(true),
}))

// The storm-signal rule asks PAGASA for the live wind-signal bulletin. Unmocked,
// the first getAnomalies() call made a real HTTPS request (4s timeout) from a
// unit test, locally and on CI: 490ms wall for ~110ms of CPU when measured
// 2026-10-08, and 1.5-9s for this file's first case in a load-55 full run. A quiet
// status is what fetchPagasaStatus itself returns when the source is unreachable.
vi.mock('@/lib/pagasa/fetch', async () => {
  const { quietStatus } = await import('@/lib/pagasa/types')
  return { fetchPagasaStatus: vi.fn(async () => quietStatus('2026-06-15T00:00:00.000Z')) }
})

// load.ts reads "today" through getRequestTodayPHT() (one instant per render),
// so THAT is what pins the day here — mocking pht's todayPHT would no longer
// reach the code under test. getRequestNow is the same instant handed to every rule as ctx.nowMs.
// (The @/lib/datetime/pht mock below exposes only a couple of helpers beyond the real ones, which is another reason
// the SA rule must not be evaluated in this suite.)
vi.mock('@/lib/datetime/request-now', () => ({
  getRequestTodayPHT: vi.fn().mockReturnValue('2026-06-15'),
  getRequestNow: vi.fn().mockReturnValue(Date.parse('2026-06-15T04:00:00Z')),
}))

vi.mock('@/lib/datetime/pht', async (importOriginal) => ({
  // Keep the real exports: rule modules now import eachDayPHT / dayOfWeekPHT etc. from here too.
  ...(await importOriginal<typeof import('@/lib/datetime/pht')>()),
  // Real arithmetic (not a hardcoded '2026-06-08') so unrelated rules that
  // compute a DIFFERENT trailing window (e.g. dayoff-conflict's own 7d /
  // 28d lookback) don't collide with the shared trailing-7d HISTORY_GTE
  // this suite is specifically tracking below.
  addDaysPHT: vi.fn().mockImplementation((date: string, n: number) => {
    const dt = new Date(`${date}T12:00:00Z`)
    dt.setUTCDate(dt.getUTCDate() + n)
    return dt.toISOString().slice(0, 10)
  }),
  phtDayBoundsUtc: vi.fn().mockImplementation((date: string) => {
    // Return distinct values for history-start vs today so tracking is unambiguous
    if (date === '2026-06-08') {
      return { gteUtc: '2026-06-07T16:00:00.000Z', lteUtc: '2026-06-08T15:59:59.999Z' }
    }
    // today = '2026-06-15'
    return { gteUtc: '2026-06-14T16:00:00.000Z', lteUtc: '2026-06-15T15:59:59.999Z' }
  }),
}))

// ---------------------------------------------------------------------------
// Imports (after mocks)
// ---------------------------------------------------------------------------

import { createClient } from '@/lib/supabase/server'
import { getAnomalies } from '../load'
import { ANOMALY_RULES } from '../registry'
import type { AnomalyCtx } from '../types'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const HISTORY_GTE = '2026-06-07T16:00:00.000Z'

function buildMockSupabase(soundoffHistoryRows: { detachment_id: string | null }[]) {
  let historyScanCount = 0

  const makeChain = (resolveWith: unknown) => {
    const chain: Record<string, unknown> = {}
    const methods = ['select', 'eq', 'in', 'lte', 'limit', 'or', 'not', 'neq', 'lt', 'gt', 'ilike', 'is', 'order', 'range']
    for (const m of methods) {
      chain[m] = vi.fn(() => chain)
    }
    chain['gte'] = vi.fn((_col: string, val: string) => {
      // Track calls to the trailing-history GTE value specifically
      if (val === HISTORY_GTE) historyScanCount++
      return chain
    })
    ;(chain as { then: unknown }).then = (resolve: (v: unknown) => unknown) =>
      Promise.resolve(resolveWith).then(resolve)
    return chain
  }

  const fromMock = vi.fn((table: string) => {
    if (table === 'guard_soundoffs') {
      return makeChain({ data: soundoffHistoryRows, error: null })
    }
    return makeChain({ data: [], error: null })
  })

  return {
    client: { from: fromMock },
    getHistoryScanCount: () => historyScanCount,
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('getAnomalies — shared soundoff scan deduplication', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('issues the trailing-7d history scan ONCE, not per-rule', async () => {
    // Before this change: silentRule + understaffedRule each ran the history scan
    // = 2 identical queries against guard_soundoffs with historyGte.
    // After: load.ts runs it once and passes soundoffParticipantIds to both rules.
    const soundoffRows = [
      { detachment_id: 'det-alpha' },
      { detachment_id: 'det-beta' },
    ]
    const { client, getHistoryScanCount } = buildMockSupabase(soundoffRows)
    ;(createClient as ReturnType<typeof vi.fn>).mockResolvedValue(client)

    await getAnomalies()

    // Exactly 1 history scan — the shared one in load.ts.
    // understaffed's today-scoped soundoff query uses a different GTE
    // (2026-06-14T16:00:00.000Z, NOT the history GTE) so it won't count here.
    expect(getHistoryScanCount()).toBe(1)
  })

  it('passes soundoffParticipantIds to each rule with duplicates removed and nulls filtered', async () => {
    const soundoffRows: { detachment_id: string | null }[] = [
      { detachment_id: 'det-1' },
      { detachment_id: 'det-2' },
      { detachment_id: 'det-1' },  // duplicate — must appear only once
      { detachment_id: null },      // null — must be filtered
    ]
    const { client } = buildMockSupabase(soundoffRows)
    ;(createClient as ReturnType<typeof vi.fn>).mockResolvedValue(client)

    const capturedIds: (string[] | undefined)[] = []
    const capturedNowMs: (number | undefined)[] = []

    // Spy on all rule.compute() calls to capture what they receive
    const spies = ANOMALY_RULES.map((rule) =>
      vi.spyOn(rule, 'compute').mockImplementation(async (ctx: AnomalyCtx) => {
        capturedIds.push(ctx.soundoffParticipantIds)
        capturedNowMs.push(ctx.nowMs)
        return { key: rule.key, label: rule.label, classification: rule.classification, count: 0, severity: 'ok', items: [], drillHref: '#' }
      }),
    )

    try {
      await getAnomalies()
    } finally {
      spies.forEach((s) => s.mockRestore())
    }

    expect(capturedIds.length).toBeGreaterThan(0)
    // Every rule gets the request instant as ctx.nowMs (one instant per render).
    for (const n of capturedNowMs) expect(n).toBe(Date.parse('2026-06-15T04:00:00Z'))
    for (const ids of capturedIds) {
      // All rules must receive the same defined, deduped list
      expect(ids).toBeDefined()
      expect(ids?.sort()).toEqual(['det-1', 'det-2'])
    }
  })

  it('passes soundoffParticipantIds=undefined to all rules when the shared scan fails', async () => {
    const failingFromMock = vi.fn((table: string) => {
      const chain: Record<string, unknown> = {}
      const methods = ['select', 'eq', 'in', 'gte', 'lte', 'limit', 'or', 'not', 'neq', 'lt', 'gt', 'ilike', 'is', 'order', 'range']
      for (const m of methods) {
        chain[m] = vi.fn(() => chain)
      }
      if (table === 'guard_soundoffs') {
        ;(chain as { then: unknown }).then = (resolve: (v: unknown) => unknown) =>
          Promise.resolve({ data: null, error: { message: 'permission denied' } }).then(resolve)
      } else {
        ;(chain as { then: unknown }).then = (resolve: (v: unknown) => unknown) =>
          Promise.resolve({ data: [], error: null }).then(resolve)
      }
      return chain
    })
    ;(createClient as ReturnType<typeof vi.fn>).mockResolvedValue({ from: failingFromMock })

    const capturedIds: (string[] | undefined)[] = []
    const spies = ANOMALY_RULES.map((rule) =>
      vi.spyOn(rule, 'compute').mockImplementation(async (ctx: AnomalyCtx) => {
        capturedIds.push(ctx.soundoffParticipantIds)
        return { key: rule.key, label: rule.label, classification: rule.classification, count: 0, severity: 'ok', items: [], drillHref: '#' }
      }),
    )

    try {
      await getAnomalies()
    } finally {
      spies.forEach((s) => s.mockRestore())
    }

    // On shared scan failure → undefined, so each rule can self-fetch
    expect(capturedIds.length).toBeGreaterThan(0)
    for (const ids of capturedIds) {
      expect(ids).toBeUndefined()
    }
  })
})
