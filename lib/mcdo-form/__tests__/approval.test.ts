// The approve step's write (SA status / McDo type choice) and the prep-only kick (plan Task 10). Synthetic data only.
import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const submitResponse = vi.hoisted(() => vi.fn())
vi.mock('../forms-client', () => ({ submitResponse }))

import { kickPrep, KICK_BUDGET_MS, recordApprovalChoice, type ApprovalStore } from '../approval'

type FakeRow = { uirId: string; state: string; inputRev: number }

function fakeStore(rows: FakeRow[], over: Partial<ApprovalStore> = {}) {
  const transitions: Array<{ uirId: string; patch: Record<string, unknown>; expectedRev: number; actor: string }> = []
  const invalidated: string[][] = []
  const store: ApprovalStore = {
    sendRows: async (ids) => rows.filter((r) => ids.includes(r.uirId)),
    liveTypes: async () => new Set(['Defective CCTV System', 'Burnt Light Bulb']),
    heldTypeIds: async (ids) => new Set(ids), // by default every UIR's type is held (the picker case)
    transition: async (a) => {
      transitions.push(a)
      return true
    },
    invalidate: async (ids) => {
      invalidated.push(ids)
      return ids.length
    },
    ...over,
  }
  return { store, transitions, invalidated }
}

describe('recordApprovalChoice', () => {
  it('CASE CLOSED is recorded as the SA\'s pick (status_source = sa) and the row is invalidated once', async () => {
    const { store, transitions, invalidated } = fakeStore([{ uirId: 'u1', state: 'received', inputRev: 4 }])
    const r = await recordApprovalChoice(['u1'], { status: 'CASE CLOSED', mcdoType: null }, 'sa-1', { store })
    expect(r).toEqual({ recorded: 1, skipped: 0 })
    expect(transitions).toEqual([
      { uirId: 'u1', expectedRev: 4, actor: 'sa-1', patch: { mcdo_status: 'CASE CLOSED', status_source: 'sa' } },
    ])
    expect(invalidated).toEqual([['u1']])
  })

  it('writes a live McDo type as the override, with who chose it', async () => {
    const { store, transitions } = fakeStore([{ uirId: 'u1', state: 'received', inputRev: 1 }])
    await recordApprovalChoice(['u1'], { status: null, mcdoType: 'Burnt Light Bulb' }, 'sa-1', { store })
    expect(transitions[0].patch).toEqual({ override_mcdo_type: 'Burnt Light Bulb', override_by: 'sa-1' })
  })

  it('a crafted type for a UIR whose type the admin has mapped is ignored (the admin mapping wins); the status still lands', async () => {
    const { store, transitions } = fakeStore(
      [{ uirId: 'mapped', state: 'received', inputRev: 1 }, { uirId: 'held', state: 'received', inputRev: 2 }],
      { heldTypeIds: async () => new Set(['held']) },
    )
    const r = await recordApprovalChoice(['mapped', 'held'], { status: 'CASE CLOSED', mcdoType: 'Burnt Light Bulb' }, 'sa-1', { store })
    expect(r.recorded).toBe(2)
    expect(transitions.find((t) => t.uirId === 'mapped')?.patch).toEqual({ mcdo_status: 'CASE CLOSED', status_source: 'sa' })
    expect(transitions.find((t) => t.uirId === 'held')?.patch).toEqual({
      mcdo_status: 'CASE CLOSED', status_source: 'sa', override_mcdo_type: 'Burnt Light Bulb', override_by: 'sa-1',
    })
  })

  it('a type-only choice for a UIR with a mapped type writes nothing', async () => {
    const { store, transitions, invalidated } = fakeStore([{ uirId: 'mapped', state: 'received', inputRev: 1 }], { heldTypeIds: async () => new Set() })
    const r = await recordApprovalChoice(['mapped'], { status: null, mcdoType: 'Burnt Light Bulb' }, 'sa-1', { store })
    expect(r).toEqual({ recorded: 0, skipped: 0 })
    expect(transitions).toEqual([])
    expect(invalidated).toEqual([])
  })

  it('a type that is not a live choice is dropped, never an error', async () => {
    const { store, transitions } = fakeStore([{ uirId: 'u1', state: 'received', inputRev: 1 }])
    const r = await recordApprovalChoice(['u1'], { status: 'FOR FOLLOW-UP', mcdoType: 'Made Up' }, 'sa-1', { store })
    expect(r.recorded).toBe(1)
    expect(transitions[0].patch).toEqual({ mcdo_status: 'FOR FOLLOW-UP', status_source: 'sa' })
  })

  it('missing fields: nothing is written, the rule default stays in charge', async () => {
    const { store, transitions, invalidated } = fakeStore([{ uirId: 'u1', state: 'received', inputRev: 1 }])
    const r = await recordApprovalChoice(['u1'], { status: null, mcdoType: null }, 'sa-1', { store })
    expect(r).toEqual({ recorded: 0, skipped: 0 })
    expect(transitions).toEqual([])
    expect(invalidated).toEqual([])
  })

  it('a UIR with no send row (not McDo) records nothing', async () => {
    const { store, transitions, invalidated } = fakeStore([])
    const r = await recordApprovalChoice(['other'], { status: 'CASE CLOSED', mcdoType: null }, 'sa-1', { store })
    expect(r).toEqual({ recorded: 0, skipped: 0 })
    expect(transitions).toEqual([])
    expect(invalidated).toEqual([])
  })

  it('locked rows (sent / duplicate / uncertain) are a no-op', async () => {
    const { store, transitions, invalidated } = fakeStore([
      { uirId: 'a', state: 'sent', inputRev: 1 },
      { uirId: 'b', state: 'skipped_duplicate', inputRev: 1 },
      { uirId: 'c', state: 'uncertain', inputRev: 1 },
    ])
    const r = await recordApprovalChoice(['a', 'b', 'c'], { status: 'CASE CLOSED', mcdoType: null }, 'sa-1', { store })
    expect(r).toEqual({ recorded: 0, skipped: 3 })
    expect(transitions).toEqual([])
    expect(invalidated).toEqual([])
  })

  it('a row the classifier already moved on (state or revision changed) is skipped when the RPC refuses', async () => {
    const { store, invalidated } = fakeStore(
      [{ uirId: 'u1', state: 'received', inputRev: 1 }, { uirId: 'u2', state: 'received', inputRev: 1 }],
      { transition: async (a) => a.uirId === 'u2' },
    )
    const r = await recordApprovalChoice(['u1', 'u2'], { status: 'CASE CLOSED', mcdoType: null }, 'sa-1', { store })
    expect(r).toEqual({ recorded: 1, skipped: 1 })
    expect(invalidated).toEqual([['u2']])
  })

  it('bulk: one status goes to every unlocked row', async () => {
    const { store, transitions } = fakeStore([
      { uirId: 'a', state: 'received', inputRev: 1 },
      { uirId: 'b', state: 'received', inputRev: 2 },
    ])
    await recordApprovalChoice(['a', 'b'], { status: 'PROGRESS REPORT TO FOLLOW', mcdoType: null }, 'sa-1', { store })
    expect(transitions.map((t) => [t.uirId, t.patch.mcdo_status])).toEqual([
      ['a', 'PROGRESS REPORT TO FOLLOW'],
      ['b', 'PROGRESS REPORT TO FOLLOW'],
    ])
  })

  it('re-approval without a choice keeps the SA\'s earlier pick; a new choice replaces it', async () => {
    const { store, transitions } = fakeStore([{ uirId: 'u1', state: 'received', inputRev: 5 }])
    await recordApprovalChoice(['u1'], { status: null, mcdoType: null }, 'sa-1', { store })
    expect(transitions).toEqual([])
    await recordApprovalChoice(['u1'], { status: 'FOR FOLLOW-UP', mcdoType: null }, 'sa-2', { store })
    expect(transitions).toHaveLength(1)
    expect(transitions[0].patch.status_source).toBe('sa')
  })

  it('a storage failure never throws (approval is never blocked)', async () => {
    const { store } = fakeStore([], { sendRows: async () => { throw new Error('boom') } })
    const r = await recordApprovalChoice(['u1'], { status: 'CASE CLOSED', mcdoType: null }, 'sa-1', { store })
    expect(r).toEqual({ recorded: 0, skipped: 0, failed: ['u1'] })
  })

  it('reports no failed ids when the write worked', async () => {
    const { store } = fakeStore([{ uirId: 'u1', state: 'received', inputRev: 1 }])
    const r = await recordApprovalChoice(['u1'], { status: 'CASE CLOSED', mcdoType: null }, 'sa-1', { store })
    expect(r.failed).toBeUndefined()
  })
})

describe('kickPrep', () => {
  const T0 = 1_800_000_000_000

  it('classifies and pre-sends only the given ids, with the deadline measured from request start', async () => {
    const classify = vi.fn(async () => ({}))
    const presend = vi.fn(async () => ({}))
    await kickPrep(['u1', 'u2'], T0, { classify, presend, now: () => T0 + 3_000 })
    expect(classify).toHaveBeenCalledWith(expect.objectContaining({ uirIds: ['u1', 'u2'], ignoreReadyAt: true }), expect.any(Object))
    expect(presend).toHaveBeenCalledWith(expect.objectContaining({ uirIds: ['u1', 'u2'], deadline: T0 + KICK_BUDGET_MS }))
    expect(KICK_BUDGET_MS).toBe(45_000)
  })

  it('does nothing when the 45 s budget of the request is already spent', async () => {
    const classify = vi.fn(async () => ({}))
    const presend = vi.fn(async () => ({}))
    await kickPrep(['u1'], T0, { classify, presend, now: () => T0 + 45_000 })
    expect(classify).not.toHaveBeenCalled()
    expect(presend).not.toHaveBeenCalled()
  })

  it('skips the AI step when the classify step ran past the deadline', async () => {
    let t = T0
    const classify = vi.fn(async () => { t = T0 + 46_000; return {} })
    const presend = vi.fn(async () => ({}))
    await kickPrep(['u1'], T0, { classify, presend, now: () => t })
    expect(presend).not.toHaveBeenCalled()
  })

  it('never throws, even when both steps fail', async () => {
    const boom = vi.fn(async () => { throw new Error('boom') })
    await expect(kickPrep(['u1'], T0, { classify: boom, presend: boom, now: () => T0 })).resolves.toBeUndefined()
    expect(boom).toHaveBeenCalledTimes(2)
  })

  describe('type-suggestion guards (the same preflight and 30-minute backstop as the sender)', () => {
    const RETRY_KEY = 'mcdo_form.suggest_retry_at'
    const fakeSettings = (initial: Record<string, string> = {}) => {
      const map = new Map(Object.entries(initial))
      const writes: Array<[string, string]> = []
      return {
        writes,
        io: {
          get: async (k: string) => map.get(k) ?? null,
          set: async (k: string, v: string) => { writes.push([k, v]); map.set(k, v) },
        },
      }
    }
    type Calls = { mock: { calls: unknown[][] } }
    const budgetOf = (classify: Calls) => (classify.mock.calls[0]![1] as { suggestionBudget: { remaining: number; deadlineAt: number; renew?: unknown } }).suggestionBudget
    const run = async (over: Record<string, unknown>, classify: Calls & ((...a: never[]) => Promise<unknown>) = vi.fn(async (..._a: unknown[]) => ({}))) => {
      await kickPrep(['u1', 'u2'], T0, { classify, presend: async () => ({}), now: () => T0 + 1_000, ...over } as never)
      return classify
    }

    it('an available AI budget gives the classifier a capped budget that ends at the kick deadline', async () => {
      const { io, writes } = fakeSettings()
      const classify = await run({ settings: io, suggestionsAvailable: async () => true })
      const b = budgetOf(classify)
      expect(b.remaining).toBe(2)
      expect(b.deadlineAt).toBe(T0 + KICK_BUDGET_MS)
      expect(b.renew).toBeUndefined()
      expect((classify.mock.calls[0]![1] as { requestTypeSuggestion: unknown }).requestTypeSuggestion).toEqual(expect.any(Function))
      expect(writes).toEqual([])
    })

    it('the cap never exceeds the kick call limit', async () => {
      const { io } = fakeSettings()
      const ids = Array.from({ length: 30 }, (_, i) => `u${i}`)
      const classify = vi.fn(async (..._a: unknown[]) => ({}))
      await kickPrep(ids, T0, { classify, presend: async () => ({}), now: () => T0, settings: io, suggestionsAvailable: async () => true } as never)
      expect(budgetOf(classify).remaining).toBe(20)
    })

    it('a paused or unavailable budget means no asks (remaining 0) while classify still runs', async () => {
      const { io } = fakeSettings()
      const classify = await run({ settings: io, suggestionsAvailable: async () => false })
      expect(classify).toHaveBeenCalledTimes(1)
      expect(budgetOf(classify).remaining).toBe(0)
    })

    it('a retry time still in the future means no asks, and the availability check is not even made', async () => {
      const { io } = fakeSettings({ [RETRY_KEY]: new Date(T0 + 10 * 60_000).toISOString() })
      const available = vi.fn(async () => true)
      const classify = await run({ settings: io, suggestionsAvailable: available })
      expect(budgetOf(classify).remaining).toBe(0)
      expect(available).not.toHaveBeenCalled()
    })

    it('a retry time in the past no longer blocks', async () => {
      const { io } = fakeSettings({ [RETRY_KEY]: new Date(T0 - 60_000).toISOString() })
      const classify = await run({ settings: io, suggestionsAvailable: async () => true })
      expect(budgetOf(classify).remaining).toBe(2)
    })

    it('a not_attempted ask writes the retry time (now + 30 min) exactly once', async () => {
      const { io, writes } = fakeSettings()
      const classify = vi.fn(async (_a: unknown, d?: { suggestionBudget?: { unavailable?: boolean } }) => {
        if (d?.suggestionBudget) d.suggestionBudget.unavailable = true
        return {}
      })
      await run({ settings: io, suggestionsAvailable: async () => true }, classify)
      expect(writes).toEqual([[RETRY_KEY, new Date(T0 + 1_000 + 30 * 60_000).toISOString()]])
    })

    it('a failed retry-time write never fails the kick, and the pre-send still runs', async () => {
      const presend = vi.fn(async () => ({}))
      const classify = vi.fn(async (_a: unknown, d?: { suggestionBudget?: { unavailable?: boolean } }) => {
        if (d?.suggestionBudget) d.suggestionBudget.unavailable = true
        return {}
      })
      const io = { get: async () => null, set: async () => { throw new Error('write failed') } }
      await expect(
        kickPrep(['u1'], T0, { classify, presend, now: () => T0, settings: io, suggestionsAvailable: async () => true }),
      ).resolves.toBeUndefined()
      expect(presend).toHaveBeenCalledTimes(1)
    })

    it('a preflight read that throws means no asks (fail closed) and the kick still never throws', async () => {
      const io = { get: async () => { throw new Error('read failed') }, set: async () => {} }
      const classify = vi.fn(async (..._a: unknown[]) => ({}))
      await expect(
        kickPrep(['u1'], T0, { classify, presend: async () => ({}), now: () => T0, settings: io, suggestionsAvailable: async () => true }),
      ).resolves.toBeUndefined()
      expect(budgetOf(classify).remaining).toBe(0)
      const throwingCheck = vi.fn(async (..._a: unknown[]) => ({}))
      await kickPrep(['u1'], T0, { classify: throwingCheck, presend: async () => ({}), now: () => T0, settings: fakeSettings().io, suggestionsAvailable: async () => { throw new Error('check failed') } })
      expect(budgetOf(throwingCheck).remaining).toBe(0)
    })

    it('without a service-role client the default settings access fails closed', async () => {
      const classify = vi.fn(async (..._a: unknown[]) => ({}))
      await kickPrep(['u1'], T0, { classify, presend: async () => ({}), now: () => T0, suggestionsAvailable: async () => true })
      expect(budgetOf(classify).remaining).toBe(0)
    })
  })

  it('never sends: submitResponse is not called and approval.ts does not import the sender or the forms client', async () => {
    await kickPrep(['u1'], T0, { classify: async () => ({}), presend: async () => ({}), now: () => T0 })
    expect(submitResponse).not.toHaveBeenCalled()
    const src = readFileSync(join(__dirname, '..', 'approval.ts'), 'utf8')
    expect(src).not.toMatch(/submitResponse|from '\.\/sender'|from '\.\/forms-client'/)
  })
})
