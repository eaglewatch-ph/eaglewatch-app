import { describe, expect, it, vi } from 'vitest'
import {
  buildChainDecisions,
  classifyReceived,
  evaluateSend,
  processDirtyChains,
  storeHash,
  sweepHeld,
  askDeferredSuggestions,
  type ClassifyDeps,
  type SuggestionBudget,
} from '../classify'
import { resolveQuestions } from '../definition'
import { LeaseLostError } from '../lease-lost'
import type { ChainMemberRow, DirtyGroup, McdoLoader, UirFacts } from '../load'
import type { MappingRow } from '../mapping'
import type { FormDefinition, SendRow } from '../types'
import raw from './fixtures/form-def.synthetic.json'

const resolved = resolveQuestions(raw as unknown as FormDefinition)
if (!resolved.ok) throw new Error('fixture does not resolve')
const q = resolved.q

const NOW = '2026-11-12T02:00:00Z' // 10:00 PHT, 2026-11-12
const FILED = '2026-11-03T15:30:00Z' // 23:30 PHT on 11-03
const GROUP = 'det-1|red|CCTV Down'

const MAPPINGS: MappingRow[] = [
  { ourColour: 'red', ourType: 'CCTV Down', mcdoType: 'Defective CCTV System', ongoing: true, caseClosed: false, active: true },
  { ourColour: 'red', ourType: 'Odd Thing', mcdoType: null, ongoing: false, caseClosed: false, active: true },
]

const STORE = { region: 'NORTH', pc: 'ALPHA', storeCode: '123', storeName: 'Synthetic Store', rgmName: 'Pat Sample', closedAtIso: null }

function sendRow(over: Partial<SendRow> = {}): SendRow {
  return {
    uir_id: 'uir-1',
    lane: 'backlog',
    state: 'received',
    input_rev: 3,
    prepared_input_rev: null,
    hold_reasons: [],
    held_checked_at: null,
    incident_day: '2026-11-03',
    filed_at: FILED,
    chain_group: null,
    chain_generation: null,
    ready_at: '2026-11-12T01:00:00Z',
    approved_by: null,
    mcdo_status: null,
    status_source: null,
    override_mcdo_type: null,
    override_by: null,
    ai_suggested_type: null,
    ai_type_asked_at: null,
    ai_tidy: null,
    ai_op_id: null,
    ai_failures: 0,
    chain_first_uir_id: null,
    repeat_of_uir_id: null,
    is_update: false,
    force_send: false,
    mapping_version: null,
    store_hash: null,
    definition_hash: null,
    response_id: null,
    sent_attempt_id: null,
    sent_at: null,
    duplicate_response_id: null,
    duplicate_cleared_by: null,
    claim_id: null,
    claimed_at: null,
    edited_after_send: false,
    ineligible_after_send: false,
    last_error_code: null,
    next_attempt_at: null,
    created_at: FILED,
    updated_at: FILED,
    ...over,
  }
}

function facts(over: Partial<UirFacts> = {}): UirFacts {
  return {
    uirId: 'uir-1',
    clientId: 'client-1',
    riskCategory: 'red',
    incidentType: 'CCTV Down',
    incidentDateIso: '2026-11-03T12:15:00Z', // 8:15 PM PHT 11-03
    whenText: null,
    filedAtIso: FILED,
    texts: { who: 'Two men', what: 'CCTV was down', where: 'Back door', why: 'Unknown', how: 'Power loss' },
    guardFullName: 'Juan Dela Cruz',
    store: { ...STORE },
    franchise: false,
    roving: null,
    ...over,
  }
}

type Call = { fn: string; args: Record<string, any> }

/** In-memory stand-in for the loader plus the two RPCs the classifier uses (mcdo_transition semantics). */
function harness(opts: { rows?: SendRow[]; facts?: UirFacts[]; markers?: Record<string, number>; withDefinition?: boolean } = {}) {
  const db = new Map<string, SendRow>((opts.rows ?? []).map((r) => [r.uir_id, r]))
  const factMap = new Map<string, UirFacts>((opts.facts ?? [facts()]).map((f) => [f.uirId, f]))
  const markers = new Map<string, number>(Object.entries(opts.markers ?? {}))
  const calls: Call[] = []
  // rows as the classifier READ them (a snapshot taken at read time, so a test can change `db` afterwards)
  let snapshot: SendRow[] = []

  const franchiseCandidates = vi.fn(async ({ limit }: { limit: number }) =>
    [...db.values()]
      .filter((r) => (r.state === 'received' || r.state === 'held') && factMap.get(r.uir_id)?.franchise)
      .sort((a, b) => a.uir_id.localeCompare(b.uir_id))
      .slice(0, limit)
      .map((r) => ({ ...r })),
  )

  const loader: McdoLoader = {
    franchiseCandidates,
    settings: async () => ({ mcdoClientId: 'client-1', mappingVersion: 7 }),
    definition: async () => (opts.withDefinition === false ? null : { definition: raw as unknown as FormDefinition, hash: 'defhash' }),
    mappings: async () => MAPPINGS,
    receivedSends: async () => {
      snapshot = [...db.values()].filter((r) => r.state === 'received').map((r) => ({ ...r }))
      return snapshot
    },
    deferredTypeSends: async ({ limit }) =>
      [...db.values()]
        .filter((r) => r.state === 'held' && r.hold_reasons.includes('held_type') && !r.ai_type_asked_at && !r.ai_suggested_type && !r.override_mcdo_type)
        .sort((a, b) => a.created_at.localeCompare(b.created_at))
        .slice(0, limit)
        .map((r) => ({ ...r })),
    heldSends: async () => {
      snapshot = [...db.values()].filter((r) => r.state === 'held').map((r) => ({ ...r }))
      return snapshot
    },
    uirFacts: async () => factMap,
    dirtyGroups: async () => [] as DirtyGroup[],
    dirtyMarkers: async () => markers,
    chainMembers: async () => [] as ChainMemberRow[],
  }

  const client = {
    rpc: async (fn: string, args: Record<string, any>) => {
      calls.push({ fn, args })
      if (fn === 'mcdo_transition') {
        const r = db.get(args.p_uir)
        if (!r) return { data: false, error: null }
        if (!args.p_expected_state.includes(r.state) || r.input_rev !== args.p_expected_input_rev) return { data: false, error: null }
        db.set(r.uir_id, { ...r, ...args.p_patch, state: args.p_to })
        return { data: true, error: null }
      }
      return { data: null, error: null }
    },
  }

  const suggest = vi.fn(async (_uirId: string): Promise<void | 'not_attempted'> => {})
  const deps: ClassifyDeps = { client, loader, requestTypeSuggestion: suggest }
  return { db, factMap, markers, calls, deps, suggest, loader, franchiseCandidates, getSnapshot: () => snapshot }
}

const transitions = (calls: Call[]) => calls.filter((c) => c.fn === 'mcdo_transition')
const bumps = (calls: Call[]) => calls.filter((c) => c.fn === 'mcdo_bump_chain_dirty')

describe('franchise posts', () => {
  const FR = { franchise: true, store: null }

  it("a franchise post's received and held rows move to skipped_franchise", async () => {
    const h = harness({
      rows: [sendRow({ uir_id: 'uir-r' }), sendRow({ uir_id: 'uir-h', state: 'held', hold_reasons: ['no_store_link'], held_checked_at: FILED, chain_group: GROUP })],
      facts: [facts({ uirId: 'uir-r', ...FR }), facts({ uirId: 'uir-h', ...FR })],
    })
    const r = await classifyReceived({ limit: 10, nowIso: NOW }, h.deps)
    expect(r.skippedFranchise).toBe(2)
    expect(h.db.get('uir-r')).toMatchObject({ state: 'skipped_franchise', hold_reasons: [], held_checked_at: null })
    expect(h.db.get('uir-h')).toMatchObject({ state: 'skipped_franchise', hold_reasons: [] })
    expect(transitions(h.calls).map((c) => c.args.p_reason)).toEqual(['franchise', 'franchise'])
    expect(transitions(h.calls).find((c) => c.args.p_uir === 'uir-r')!.args).toMatchObject({ p_expected_state: ['received'], p_expected_input_rev: 3, p_to: 'skipped_franchise' })
    // the held row leaving held recomputes its chain
    expect(bumps(h.calls).map((c) => c.args.p_group)).toEqual([GROUP])
  })

  it('franchise rows move even when the form definition is missing', async () => {
    const h = harness({ rows: [sendRow()], facts: [facts(FR)], withDefinition: false })
    const r = await classifyReceived({ limit: 10, nowIso: NOW }, h.deps)
    expect(r.blocked).toBe('no_definition')
    expect(r.skippedFranchise).toBe(1)
    expect(h.db.get('uir-1')!.state).toBe('skipped_franchise')
    // the held sweep decides franchise first too
    const h2 = harness({ rows: [sendRow({ state: 'held', hold_reasons: ['no_store_link'] })], facts: [facts(FR)], withDefinition: false })
    const s = await sweepHeld({ limit: 500, nowIso: NOW }, h2.deps)
    expect(s).toMatchObject({ blocked: 'no_definition', skippedFranchise: 1 })
  })

  it('with 200 older corporate received rows and no definition, the franchise row moves on the first run and stays moved on the second', async () => {
    const corporate = Array.from({ length: 200 }, (_, i) => sendRow({ uir_id: `uir-a${String(i).padStart(3, '0')}` }))
    const rows = [...corporate, sendRow({ uir_id: 'uir-z-franchise' })]
    const h = harness({
      rows,
      facts: [...corporate.map((r) => facts({ uirId: r.uir_id })), facts({ uirId: 'uir-z-franchise', ...FR })],
      withDefinition: false,
    })
    const first = await classifyReceived({ limit: 200, nowIso: NOW }, h.deps)
    expect(first).toMatchObject({ blocked: 'no_definition', skippedFranchise: 1 })
    expect(h.db.get('uir-z-franchise')!.state).toBe('skipped_franchise')
    const second = await classifyReceived({ limit: 200, nowIso: NOW }, h.deps)
    expect(second.skippedFranchise).toBe(0)
    expect(h.db.get('uir-z-franchise')!.state).toBe('skipped_franchise')
    expect(h.db.get('uir-a000')!.state).toBe('received')
  })

  it('a candidate whose live facts say it is not franchise any more is left alone', async () => {
    const h = harness({ rows: [sendRow()], facts: [facts(FR)] })
    h.franchiseCandidates.mockImplementationOnce(async () => [{ ...h.db.get('uir-1')! }])
    h.factMap.set('uir-1', facts({ franchise: false }))
    const r = await classifyReceived({ limit: 10, nowIso: NOW }, h.deps)
    expect(r.skippedFranchise).toBe(0)
    expect(h.db.get('uir-1')!.state).not.toBe('skipped_franchise')
  })

  it('the approval kick does not call franchiseCandidates (a scoped call decides franchise per row)', async () => {
    const h = harness({ rows: [sendRow()], facts: [facts(FR)] })
    const r = await classifyReceived({ limit: 1, uirIds: ['uir-1'], nowIso: NOW, ignoreReadyAt: true }, h.deps)
    expect(h.franchiseCandidates).not.toHaveBeenCalled()
    expect(r.skippedFranchise).toBe(1)
    expect(h.db.get('uir-1')!.state).toBe('skipped_franchise')
  })

  it('a linked non-franchise post classifies exactly as before', async () => {
    const h = harness({ rows: [sendRow()], facts: [facts()] })
    const r = await classifyReceived({ limit: 10, nowIso: NOW }, h.deps)
    expect(r.skippedFranchise).toBe(0)
    expect(r.awaitingAi).toBe(1)
    expect(h.db.get('uir-1')!.state).toBe('awaiting_ai')
  })
})

describe('classifyReceived', () => {
  it('holds an unlinked UIR as no_store_link', async () => {
    const h = harness({ rows: [sendRow()], facts: [facts({ store: null })] })
    const r = await classifyReceived({ limit: 10, nowIso: NOW }, h.deps)
    expect(r.held).toBe(1)
    expect(h.db.get('uir-1')).toMatchObject({ state: 'held', hold_reasons: ['no_store_link'], held_checked_at: NOW })
    expect(transitions(h.calls)[0]!.args).toMatchObject({ p_expected_state: ['received'], p_expected_input_rev: 3, p_source: 'classifier', p_actor: null })
  })

  it('holds a store without an RGM as store_incomplete', async () => {
    const h = harness({ rows: [sendRow()], facts: [facts({ store: { ...STORE, rgmName: null } })] })
    await classifyReceived({ limit: 10, nowIso: NOW }, h.deps)
    expect(h.db.get('uir-1')).toMatchObject({ state: 'held', hold_reasons: ['store_incomplete'] })
  })

  it('holds an unmapped type as held_type and asks for a suggestion once', async () => {
    const h = harness({ rows: [sendRow()], facts: [facts({ incidentType: 'Odd Thing' })] })
    await classifyReceived({ limit: 10, nowIso: NOW }, h.deps)
    expect(h.db.get('uir-1')).toMatchObject({ state: 'held', hold_reasons: ['held_type'] })
    expect(h.suggest).toHaveBeenCalledTimes(1)
    expect(h.suggest).toHaveBeenCalledWith('uir-1')

    // the periodic sweep keeps the hold and does NOT ask again
    await sweepHeld({ limit: 500, nowIso: NOW }, h.deps)
    expect(h.db.get('uir-1')!.state).toBe('held')
    expect(h.suggest).toHaveBeenCalledTimes(1)
  })

  it('a suggestion budget caps the model calls of a run and bounds each call by the run deadline', async () => {
    const rows = [1, 2, 3].map((n) => sendRow({ uir_id: `uir-${n}` }))
    const h = harness({ rows, facts: rows.map((r) => facts({ uirId: r.uir_id, incidentType: 'Odd Thing' })) })
    const renew = vi.fn(async () => {})
    const budget = { remaining: 2, deadlineAt: 100_000, now: () => 60_000, renew, skipped: 0 }
    const r = await classifyReceived({ limit: 10, nowIso: NOW }, { ...h.deps, suggestionBudget: budget })
    expect(r.held).toBe(3) // every row is still held; only the model calls are capped
    expect(h.suggest).toHaveBeenCalledTimes(2)
    expect(h.suggest).toHaveBeenCalledWith('uir-1', { timeoutMs: 20_000, maxRetries: 0 })
    expect(renew).toHaveBeenCalledTimes(2)
    expect(budget).toMatchObject({ remaining: 0, skipped: 1 })
  })

  it('a suggestion budget with too little time left asks for nothing', async () => {
    const h = harness({ rows: [sendRow()], facts: [facts({ incidentType: 'Odd Thing' })] })
    const budget = { remaining: 5, deadlineAt: 100_000, now: () => 90_000, skipped: 0 }
    await classifyReceived({ limit: 10, nowIso: NOW }, { ...h.deps, suggestionBudget: budget })
    expect(h.db.get('uir-1')!.state).toBe('held')
    expect(h.suggest).not.toHaveBeenCalled()
    expect(budget.skipped).toBe(1)
  })

  it('renews the lease BEFORE stamping the ask: a renew that throws leaves the row unstamped, unasked, and stops the run', async () => {
    const rows = [1, 2, 3].map((n) => sendRow({ uir_id: `uir-${n}` }))
    const h = harness({ rows, facts: rows.map((r) => facts({ uirId: r.uir_id, incidentType: 'Odd Thing' })) })
    const renew = vi.fn(async () => {
      throw new LeaseLostError()
    })
    const budget = { remaining: 5, deadlineAt: 100_000, now: () => 60_000, renew, skipped: 0 }
    await expect(classifyReceived({ limit: 10, nowIso: NOW }, { ...h.deps, suggestionBudget: budget })).rejects.toBeInstanceOf(LeaseLostError)
    expect(renew).toHaveBeenCalledTimes(1) // the run stopped at the first row
    expect(h.suggest).not.toHaveBeenCalled()
    expect(h.calls.some((c) => c.args.p_reason === 'ai_type_asked')).toBe(false) // never stamped as asked
    expect(budget.remaining).toBe(5)
  })

  it('a renew that fails for another reason also ends the step without stamping or counting a row error', async () => {
    const h = harness({ rows: [sendRow()], facts: [facts({ incidentType: 'Odd Thing' })] })
    const renew = vi.fn(async () => {
      throw new Error('mcdo-form rpc failed: mcdo_send_lease_renew')
    })
    const budget = { remaining: 5, deadlineAt: 100_000, now: () => 60_000, renew, skipped: 0 }
    await expect(classifyReceived({ limit: 10, nowIso: NOW }, { ...h.deps, suggestionBudget: budget })).rejects.toThrow(/could not be renewed/)
    expect(h.suggest).not.toHaveBeenCalled()
    expect(h.calls.some((c) => c.args.p_reason === 'ai_type_asked')).toBe(false)
  })

  describe('chain invalidations survive an aborted batch', () => {
    // row 1 enters held (its chain must be re-decided), then row 2's suggestion step hits a renew that fails
    const setup = () => {
      const rows = [
        sendRow({ uir_id: 'uir-1', chain_group: 'g1' }),
        sendRow({ uir_id: 'uir-2', chain_group: 'g2' }),
      ]
      const h = harness({
        rows,
        facts: [facts({ uirId: 'uir-1', store: null }), facts({ uirId: 'uir-2', incidentType: 'Odd Thing' })],
        markers: { g1: 1, g2: 1 },
      })
      return h
    }
    const bumpedGroups = (calls: Call[]) => bumps(calls).map((c) => c.args.p_group)

    it('still bumps the chains of committed transitions when a lost lease ends the batch', async () => {
      const h = setup()
      const renew = vi.fn(async () => {
        throw new LeaseLostError()
      })
      const budget = { remaining: 5, deadlineAt: 100_000, now: () => 60_000, renew, skipped: 0 }
      await expect(classifyReceived({ limit: 10, nowIso: NOW }, { ...h.deps, suggestionBudget: budget })).rejects.toBeInstanceOf(LeaseLostError)
      expect(h.db.get('uir-1')!.state).toBe('held')
      expect(h.db.get('uir-2')!.state).toBe('held') // its own held transition committed before the renew
      expect(bumpedGroups(h.calls).sort()).toEqual(['g1', 'g2'])
    })

    it('also when the renew fails for another reason, and the original error still propagates', async () => {
      const h = setup()
      const renew = vi.fn(async () => {
        throw new Error('mcdo-form rpc failed: mcdo_send_lease_renew')
      })
      const budget = { remaining: 5, deadlineAt: 100_000, now: () => 60_000, renew, skipped: 0 }
      await expect(classifyReceived({ limit: 10, nowIso: NOW }, { ...h.deps, suggestionBudget: budget })).rejects.toThrow(/could not be renewed/)
      expect(bumpedGroups(h.calls).sort()).toEqual(['g1', 'g2'])
    })

    it('a failing bump does not mask the lost lease, and the other groups are still tried', async () => {
      const h = setup()
      const rpc = h.deps.client!.rpc.bind(h.deps.client)
      h.deps.client = {
        rpc: async (fn: string, args: Record<string, any>) => {
          if (fn === 'mcdo_bump_chain_dirty') {
            h.calls.push({ fn, args })
            throw new Error('network down')
          }
          return rpc(fn, args)
        },
      } as any
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const renew = vi.fn(async () => {
        throw new LeaseLostError()
      })
      const budget = { remaining: 5, deadlineAt: 100_000, now: () => 60_000, renew, skipped: 0 }
      await expect(classifyReceived({ limit: 10, nowIso: NOW }, { ...h.deps, suggestionBudget: budget })).rejects.toBeInstanceOf(LeaseLostError)
      spy.mockRestore()
      expect(bumpedGroups(h.calls).sort()).toEqual(['g1', 'g2'])
    })

    it('bumps once per group on a normal batch (unchanged)', async () => {
      const h = setup()
      await classifyReceived({ limit: 10, nowIso: NOW }, h.deps)
      expect(bumpedGroups(h.calls).sort()).toEqual(['g1', 'g2'])
    })
  })

  describe('the sweep leaves the send step its time', () => {
    const rows = [1, 2, 3].map((n) => sendRow({ uir_id: `uir-${n}`, state: 'held', hold_reasons: ['store_incomplete'], held_checked_at: '2026-11-11T00:00:00Z' }))
    it.each([
      ['plenty of run left: checks every row', 60_000, 3],
      ['under the sweep floor: checks none', 80_000, 0],
    ])('%s', async (_name, nowMs, checked) => {
      const h = harness({ rows, facts: rows.map((r) => facts({ uirId: r.uir_id, store: { ...STORE, rgmName: null } })) })
      const budget: SuggestionBudget = { remaining: 0, deadlineAt: 100_000, now: () => nowMs, skipped: 0 }
      const r = await sweepHeld({ limit: 500, nowIso: NOW }, { ...h.deps, suggestionBudget: budget })
      expect(r.considered).toBe(3)
      expect(r.stillHeld).toBe(checked) // the rest wait for the next sweep (oldest check first)
      expect(transitions(h.calls)).toHaveLength(checked)
    })
  })

  describe('deferred suggestions (a row the budget skipped is asked by a later run)', () => {
    const budgetOf = (remaining: number): SuggestionBudget => ({ remaining, deadlineAt: 100_000, now: () => 60_000, skipped: 0 })
    const oddRows = (n: number) => Array.from({ length: n }, (_, i) => sendRow({ uir_id: `uir-${i + 1}` }))
    const oddFacts = (rows: SendRow[]) => rows.map((r) => facts({ uirId: r.uir_id, incidentType: 'Odd Thing' }))

    it('asks, in a later run, a held_type row the first run skipped for budget', async () => {
      const rows = oddRows(3)
      const h = harness({ rows, facts: oddFacts(rows) })
      const run1 = budgetOf(1)
      await classifyReceived({ limit: 10, nowIso: NOW }, { ...h.deps, suggestionBudget: run1 })
      expect(h.suggest.mock.calls.map((c) => c[0])).toEqual(['uir-1'])
      expect(run1.skipped).toBe(2)
      expect(h.db.get('uir-1')!.ai_type_asked_at).toBe(NOW)
      expect(h.db.get('uir-2')!.ai_type_asked_at).toBeNull() // skipped: never asked, never stamped

      const run2 = budgetOf(5)
      await sweepHeld({ limit: 500, nowIso: NOW }, { ...h.deps, suggestionBudget: run2 })
      expect(h.suggest.mock.calls.map((c) => c[0])).toEqual(['uir-1', 'uir-2', 'uir-3']) // uir-1 is not asked again
      expect(h.suggest).toHaveBeenCalledWith('uir-2', { timeoutMs: 20_000, maxRetries: 0 })
      expect(run2).toMatchObject({ remaining: 3, skipped: 0 })

      // a third run asks nobody: all three were asked
      await sweepHeld({ limit: 500, nowIso: NOW }, { ...h.deps, suggestionBudget: budgetOf(5) })
      expect(h.suggest).toHaveBeenCalledTimes(3)
    })

    it('a run whose budget the sender zeroed (AI budget paused) writes no stamp and no audited transition for held_type rows, run after run', async () => {
      const rows = oddRows(3)
      const h = harness({ rows, facts: oddFacts(rows) })
      const read = vi.spyOn(h.loader, 'deferredTypeSends')
      const runOnce = async () => {
        const budget = budgetOf(0)
        await classifyReceived({ limit: 10, nowIso: NOW }, { ...h.deps, suggestionBudget: budget })
        await sweepHeld({ limit: 500, nowIso: NOW }, { ...h.deps, suggestionBudget: budget })
        await askDeferredSuggestions({ nowIso: NOW }, { ...h.deps, suggestionBudget: budget })
      }
      await runOnce() // received -> held: the one audited change per row
      h.calls.length = 0
      await runOnce()
      await runOnce()
      expect(h.suggest).not.toHaveBeenCalled()
      expect(read).not.toHaveBeenCalled()
      for (const id of ['uir-1', 'uir-2', 'uir-3']) expect(h.db.get(id)!.ai_type_asked_at).toBeNull() // still never asked: picked up when the budget is back
      // the re-checks that did run send held_checked_at alone, which mcdo_transition does not audit
      expect(transitions(h.calls).length).toBeGreaterThan(0)
      for (const c of transitions(h.calls)) expect(c.args.p_patch).toEqual({ held_checked_at: NOW })
    })

    it('a zeroed budget leaves held_type rows never-asked, and a later run with an open budget asks them', async () => {
      const rows = oddRows(2)
      const h = harness({ rows, facts: oddFacts(rows) })
      await classifyReceived({ limit: 10, nowIso: NOW }, { ...h.deps, suggestionBudget: budgetOf(0) })
      expect(transitions(h.calls).some((c) => c.args.p_reason === 'ai_type_asked' || c.args.p_reason === 'ai_type_asked_cleared')).toBe(false)
      await askDeferredSuggestions({ nowIso: NOW }, { ...h.deps, suggestionBudget: budgetOf(5) })
      expect(h.suggest.mock.calls.map((c) => c[0])).toEqual(['uir-1', 'uir-2'])
    })

    describe('a suggestion that could not be attempted (budget paused) gives the ask back', () => {
      it('clears the stamp, stops asking for the rest of the run, and a later run asks the row again', async () => {
        const rows = oddRows(3)
        const h = harness({ rows, facts: oddFacts(rows) })
        h.suggest.mockResolvedValueOnce('not_attempted')
        const run1 = budgetOf(5)
        await classifyReceived({ limit: 10, nowIso: NOW }, { ...h.deps, suggestionBudget: run1 })
        expect(h.suggest).toHaveBeenCalledTimes(1) // no further asks this run
        expect(run1.remaining).toBe(0)
        expect(run1.unavailable).toBe(true) // the sender remembers this for 30 minutes
        for (const id of ['uir-1', 'uir-2', 'uir-3']) expect(h.db.get(id)!.ai_type_asked_at).toBeNull()
        const clear = transitions(h.calls).find((c) => c.args.p_reason === 'ai_type_asked_cleared')!
        expect(clear.args).toMatchObject({ p_uir: 'uir-1', p_expected_state: ['held'], p_to: 'held', p_patch: { ai_type_asked_at: null } })

        // the budget is back: all three are asked
        await askDeferredSuggestions({ nowIso: NOW }, { ...h.deps, suggestionBudget: budgetOf(5) })
        expect(h.suggest.mock.calls.map((c) => c[0])).toEqual(['uir-1', 'uir-1', 'uir-2', 'uir-3'])
      })

      it('without a run budget it still un-stamps and stops asking for the rest of the batch', async () => {
        const rows = oddRows(3)
        const h = harness({ rows, facts: oddFacts(rows) })
        h.suggest.mockResolvedValue('not_attempted')
        await classifyReceived({ limit: 10, nowIso: NOW }, h.deps)
        expect(h.suggest).toHaveBeenCalledTimes(1)
        expect(h.db.get('uir-1')!.ai_type_asked_at).toBeNull()
        expect(h.db.get('uir-2')!.ai_type_asked_at).toBeNull()
      })

      it('does not flag the budget unavailable for a call that was attempted', async () => {
        const rows = oddRows(2)
        const h = harness({ rows, facts: oddFacts(rows) })
        const run = budgetOf(5)
        await classifyReceived({ limit: 10, nowIso: NOW }, { ...h.deps, suggestionBudget: run })
        expect(run.unavailable).toBeUndefined()
      })

      it('keeps the stamp when the call was attempted but failed, timed out or returned nothing', async () => {
        const rows = oddRows(3)
        const h = harness({ rows, facts: oddFacts(rows) })
        h.suggest.mockRejectedValueOnce(new Error('timed out')).mockResolvedValueOnce(undefined)
        const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
        const run = budgetOf(5)
        await classifyReceived({ limit: 10, nowIso: NOW }, { ...h.deps, suggestionBudget: run })
        spy.mockRestore()
        expect(h.suggest).toHaveBeenCalledTimes(3)
        expect(run.remaining).toBe(2)
        for (const id of ['uir-1', 'uir-2', 'uir-3']) expect(h.db.get(id)!.ai_type_asked_at).toBe(NOW)
        expect(h.calls.some((c) => c.args.p_reason === 'ai_type_asked_cleared')).toBe(false)
      })
    })

    it('never re-asks a row that was asked, even when the answer failed or came back empty', async () => {
      const rows = oddRows(1)
      const h = harness({ rows, facts: oddFacts(rows) })
      h.suggest.mockRejectedValueOnce(new Error('model down'))
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
      await classifyReceived({ limit: 10, nowIso: NOW }, h.deps)
      spy.mockRestore()
      expect(h.db.get('uir-1')).toMatchObject({ ai_type_asked_at: NOW, ai_suggested_type: null })
      await sweepHeld({ limit: 500, nowIso: NOW }, { ...h.deps, suggestionBudget: budgetOf(5) })
      await sweepHeld({ limit: 500, nowIso: NOW }, h.deps)
      expect(h.suggest).toHaveBeenCalledTimes(1)
    })

    it('still caps the deferred asks of one sweep by the run budget', async () => {
      const rows = oddRows(4).map((r) => ({ ...r, state: 'held' as const, hold_reasons: ['held_type' as const], held_checked_at: '2026-11-11T00:00:00Z' }))
      const h = harness({ rows, facts: oddFacts(rows) })
      const budget = budgetOf(2)
      await sweepHeld({ limit: 500, nowIso: NOW }, { ...h.deps, suggestionBudget: budget })
      expect(h.suggest).toHaveBeenCalledTimes(2)
      expect(budget).toMatchObject({ remaining: 0, skipped: 2 })
      expect(h.db.get('uir-3')!.ai_type_asked_at).toBeNull()
    })

    describe('askDeferredSuggestions (any run with budget left, not only the periodic sweep)', () => {
      const heldOdd = (n: number) =>
        oddRows(n).map((r, i) => ({ ...r, state: 'held' as const, hold_reasons: ['held_type' as const], created_at: `2026-11-1${n - i}T00:00:00Z` }))

      it('asks the never-asked held_type rows, oldest first, within the remaining budget', async () => {
        const rows = heldOdd(4) // uir-1 is the newest, uir-4 the oldest
        const h = harness({ rows, facts: oddFacts(rows) })
        const budget = budgetOf(2)
        await askDeferredSuggestions({ nowIso: NOW }, { ...h.deps, suggestionBudget: budget })
        expect(h.suggest.mock.calls.map((c) => c[0])).toEqual(['uir-4', 'uir-3'])
        expect(budget.remaining).toBe(0)
        expect(h.db.get('uir-4')!.ai_type_asked_at).toBe(NOW)
        expect(h.db.get('uir-1')!.ai_type_asked_at).toBeNull()
      })

      it('asks nobody, and reads nothing, when the budget is spent', async () => {
        const rows = heldOdd(2)
        const h = harness({ rows, facts: oddFacts(rows) })
        const read = vi.spyOn(h.loader, 'deferredTypeSends')
        await askDeferredSuggestions({ nowIso: NOW }, { ...h.deps, suggestionBudget: budgetOf(0) })
        expect(h.suggest).not.toHaveBeenCalled()
        expect(read).not.toHaveBeenCalled()
        expect(h.calls).toHaveLength(0)
      })

      it('skips rows that were asked, or already have a suggestion or an override', async () => {
        const rows = [
          sendRow({ uir_id: 'asked', state: 'held', hold_reasons: ['held_type'], ai_type_asked_at: '2026-11-11T00:00:00Z' }),
          sendRow({ uir_id: 'sugg', state: 'held', hold_reasons: ['held_type'], ai_suggested_type: 'Defective CCTV System' }),
          sendRow({ uir_id: 'over', state: 'held', hold_reasons: ['held_type'], override_mcdo_type: 'Defective CCTV System' }),
        ]
        const h = harness({ rows, facts: oddFacts(rows) })
        await askDeferredSuggestions({ nowIso: NOW }, { ...h.deps, suggestionBudget: budgetOf(5) })
        expect(h.suggest).not.toHaveBeenCalled()
      })

      it('needs a budget at all (no budget: nothing is asked)', async () => {
        const rows = heldOdd(1)
        const h = harness({ rows, facts: oddFacts(rows) })
        await askDeferredSuggestions({ nowIso: NOW }, h.deps)
        expect(h.suggest).not.toHaveBeenCalled()
      })
    })

    it('does not ask an old hold that already has a suggestion or an override', async () => {
      const rows = [
        sendRow({ uir_id: 'a', state: 'held', hold_reasons: ['held_type'], ai_suggested_type: 'Defective CCTV System' }),
        sendRow({ uir_id: 'b', state: 'held', hold_reasons: ['held_type'], override_mcdo_type: 'Defective CCTV System' }),
      ]
      const h = harness({ rows, facts: oddFacts(rows) })
      await sweepHeld({ limit: 500, nowIso: NOW }, h.deps)
      expect(h.suggest).not.toHaveBeenCalled()
    })

    it('does not ask when the stamp finds the row moved on', async () => {
      const rows = oddRows(1)
      const h = harness({ rows, facts: oddFacts(rows) })
      const rpc = h.deps.client!.rpc.bind(h.deps.client)
      let n = 0
      h.deps.client = { rpc: async (fn: string, args: Record<string, any>) => (fn === 'mcdo_transition' && ++n === 2 ? { data: false, error: null } : rpc(fn, args)) } as any
      await classifyReceived({ limit: 10, nowIso: NOW }, h.deps)
      expect(h.suggest).not.toHaveBeenCalled()
    })
  })

  it('does not fail the classification when the suggestion request throws', async () => {
    const h = harness({ rows: [sendRow()], facts: [facts({ incidentType: 'Odd Thing' })] })
    h.suggest.mockRejectedValueOnce(new Error('model down'))
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const r = await classifyReceived({ limit: 10, nowIso: NOW }, h.deps)
    spy.mockRestore()
    expect(r.held).toBe(1)
    expect(r.errors).toBe(0)
  })

  it('shows every reason together (type + store) and orders them stably', async () => {
    const h = harness({ rows: [sendRow()], facts: [facts({ incidentType: 'Odd Thing', store: null })] })
    await classifyReceived({ limit: 10, nowIso: NOW }, h.deps)
    expect(h.db.get('uir-1')!.hold_reasons).toEqual(['held_type', 'no_store_link'])
  })

  it('holds no classification when colour or type is missing', async () => {
    const h = harness({ rows: [sendRow()], facts: [facts({ incidentType: null })] })
    await classifyReceived({ limit: 10, nowIso: NOW }, h.deps)
    expect(h.db.get('uir-1')!.hold_reasons).toEqual(['no_classification'])
  })

  it('holds incident_time_suspect when the incident PHT day is after the filing PHT day', async () => {
    const h = harness({ rows: [sendRow()], facts: [facts({ incidentDateIso: '2026-11-05T01:00:00Z' })] })
    await classifyReceived({ limit: 10, nowIso: NOW }, h.deps)
    expect(h.db.get('uir-1')).toMatchObject({ state: 'held', hold_reasons: ['incident_time_suspect'] })
  })

  it('sends a later time on the same PHT day as written', async () => {
    // filed 23:30 PHT 11-03; incident 11:45 PM PHT the same day is not suspect
    const h = harness({ rows: [sendRow()], facts: [facts({ incidentDateIso: '2026-11-03T15:45:00Z' })] })
    await classifyReceived({ limit: 10, nowIso: NOW }, h.deps)
    expect(h.db.get('uir-1')!.state).toBe('awaiting_ai')
  })

  it('holds store_closed when the store closed before the incident day', async () => {
    const h = harness({ rows: [sendRow()], facts: [facts({ store: { ...STORE, closedAtIso: '2026-10-01T00:00:00Z' } })] })
    await classifyReceived({ limit: 10, nowIso: NOW }, h.deps)
    expect(h.db.get('uir-1')).toMatchObject({ state: 'held', hold_reasons: ['store_closed'] })
  })

  it('a linked non-roving post classifies exactly as before (same store, store_hash and holds)', async () => {
    const h = harness({ rows: [sendRow()], facts: [facts()] })
    await classifyReceived({ limit: 10, nowIso: NOW }, h.deps)
    expect(h.db.get('uir-1')).toMatchObject({ state: 'awaiting_ai', hold_reasons: [], store_hash: storeHash(STORE) })
    const held = harness({ rows: [sendRow()], facts: [facts({ store: null })] })
    await classifyReceived({ limit: 10, nowIso: NOW }, held.deps)
    expect(held.db.get('uir-1')!.hold_reasons).toEqual(['no_store_link'])
  })

  it('a roving post with no pick is held no_roving_pick, not no_store_link', async () => {
    // failure caught: a roving report held under the generic reason, invisible to the roving filter and the roving counts
    const h = harness({ rows: [sendRow()], facts: [facts({ store: null, roving: { pickedStoreId: null } })] })
    await classifyReceived({ limit: 10, nowIso: NOW }, h.deps)
    expect(h.db.get('uir-1')).toMatchObject({ state: 'held', hold_reasons: ['no_roving_pick'] })
  })

  it('a roving post with a listed pick builds the payload for that store', async () => {
    const picked = { ...STORE, storeCode: '456', storeName: 'Picked Store' }
    const h = harness({ rows: [sendRow()], facts: [facts({ store: picked, roving: { pickedStoreId: 'ms-2' } })] })
    await classifyReceived({ limit: 10, nowIso: NOW }, h.deps)
    expect(h.db.get('uir-1')).toMatchObject({ state: 'awaiting_ai', hold_reasons: [], store_hash: storeHash(picked) })
  })

  it('a changed pick gives a different store_hash (also for the same store code with another name)', () => {
    // failure caught: a re-pointed report sent with the old store's payload (the sender's p_store_hash check would not move)
    const a = { ...STORE, storeCode: '456', storeName: 'Picked Store' }
    const b = { ...STORE, storeCode: '456', storeName: 'Other Store' }
    expect(storeHash(a)).not.toBe(storeHash(STORE))
    expect(storeHash(a)).not.toBe(storeHash(b))
  })

  it('a picked store closed before the incident day is held as store_closed', async () => {
    // failure caught: a report sent to a closed picked store
    const closed = { ...STORE, closedAtIso: '2026-10-01T00:00:00Z' }
    const h = harness({ rows: [sendRow()], facts: [facts({ store: closed, roving: { pickedStoreId: 'ms-2' } })] })
    await classifyReceived({ limit: 10, nowIso: NOW }, h.deps)
    expect(h.db.get('uir-1')).toMatchObject({ state: 'held', hold_reasons: ['store_closed'] })
  })

  it('moves a clean row to awaiting_ai with the prepared fields and a fresh op id', async () => {
    const h = harness({ rows: [sendRow()] })
    const r = await classifyReceived({ limit: 10, nowIso: NOW }, h.deps)
    expect(r.awaitingAi).toBe(1)
    const row = h.db.get('uir-1')!
    expect(row).toMatchObject({
      state: 'awaiting_ai',
      hold_reasons: [],
      ai_tidy: 'pending',
      prepared_input_rev: 3,
      mapping_version: 7,
      definition_hash: 'defhash',
      store_hash: storeHash(STORE),
    })
    expect(row.ai_op_id).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('keeps the SA-chosen status (never writes mcdo_status / status_source)', async () => {
    const h = harness({ rows: [sendRow({ status_source: 'sa', mcdo_status: 'CASE CLOSED' })] })
    await classifyReceived({ limit: 10, nowIso: NOW }, h.deps)
    const patch = transitions(h.calls)[0]!.args.p_patch
    expect(patch).not.toHaveProperty('mcdo_status')
    expect(patch).not.toHaveProperty('status_source')
    expect(h.db.get('uir-1')).toMatchObject({ state: 'awaiting_ai', mcdo_status: 'CASE CLOSED', status_source: 'sa' })
  })

  it('passes ignoreReadyAt to the read only together with uirIds (the kick), never for the cron call', async () => {
    const h = harness({ rows: [sendRow({ ready_at: '2026-11-12T02:01:00Z' })] }) // still inside its 60 s window
    const seen: Array<{ uirIds?: string[]; ignoreReadyAt?: boolean }> = []
    const orig = h.loader.receivedSends
    h.loader.receivedSends = async (a) => {
      seen.push(a)
      return orig(a)
    }
    await classifyReceived({ limit: 10, nowIso: NOW, ignoreReadyAt: true }, h.deps) // no ids: flag dropped
    await classifyReceived({ limit: 10, nowIso: NOW }, h.deps)
    await classifyReceived({ limit: 1, uirIds: ['uir-1'], nowIso: NOW, ignoreReadyAt: true }, h.deps)
    expect(seen.map((a) => a.ignoreReadyAt)).toEqual([false, false, true])
  })

  it('writes nothing when input_rev moved after the read (stale)', async () => {
    const h = harness({ rows: [sendRow()] })
    // the UIR is edited between our read and our write
    const origRead = h.loader.receivedSends
    h.loader.receivedSends = async (a) => {
      const rows = await origRead(a)
      h.db.set('uir-1', { ...h.db.get('uir-1')!, input_rev: 4 })
      return rows
    }
    const before = { ...h.db.get('uir-1')! }
    const r = await classifyReceived({ limit: 10, nowIso: NOW }, h.deps)
    expect(r.stale).toBe(1)
    expect(r.held + r.awaitingAi + r.skippedRepeat).toBe(0)
    expect(h.db.get('uir-1')).toEqual({ ...before, input_rev: 4 })
    // the transition was attempted once and nothing else was called (no chain bump, no suggestion)
    expect(h.calls.map((c) => c.fn)).toEqual(['mcdo_transition'])
    expect(h.suggest).not.toHaveBeenCalled()
  })

  it('skips an ongoing repeat once its chain is decided', async () => {
    const h = harness({ rows: [sendRow({ chain_group: GROUP, chain_generation: 5, repeat_of_uir_id: 'uir-0', chain_first_uir_id: 'uir-0' })] })
    const r = await classifyReceived({ limit: 10, nowIso: NOW }, h.deps)
    expect(r.skippedRepeat).toBe(1)
    expect(h.db.get('uir-1')).toMatchObject({ state: 'skipped_repeat', hold_reasons: [] })
  })

  it('sends a chain row that is its chain sender (no repeat_of)', async () => {
    const h = harness({ rows: [sendRow({ chain_group: GROUP, chain_generation: 5, chain_first_uir_id: 'uir-1' })] })
    await classifyReceived({ limit: 10, nowIso: NOW }, h.deps)
    expect(h.db.get('uir-1')!.state).toBe('awaiting_ai')
  })

  it('ignores the chain for a force_send row', async () => {
    const h = harness({ rows: [sendRow({ chain_group: GROUP, chain_generation: 5, repeat_of_uir_id: 'uir-0', force_send: true })] })
    await classifyReceived({ limit: 10, nowIso: NOW }, h.deps)
    expect(h.db.get('uir-1')!.state).toBe('awaiting_ai')
  })

  it('leaves an undecided chain row alone and marks the group dirty when no marker exists', async () => {
    const h = harness({ rows: [sendRow({ chain_group: GROUP, chain_generation: null })] })
    const r = await classifyReceived({ limit: 10, nowIso: NOW }, h.deps)
    expect(r.waitingForChain).toBe(1)
    expect(transitions(h.calls)).toHaveLength(0)
    expect(bumps(h.calls).map((c) => c.args)).toEqual([{ p_group: GROUP }])
  })

  it('does not bump again when a marker already exists, and waits on a newer marker', async () => {
    const a = harness({ rows: [sendRow({ chain_group: GROUP, chain_generation: null })], markers: { [GROUP]: 9 } })
    await classifyReceived({ limit: 10, nowIso: NOW }, a.deps)
    expect(bumps(a.calls)).toHaveLength(0)

    const b = harness({ rows: [sendRow({ chain_group: GROUP, chain_generation: 5 })], markers: { [GROUP]: 9 } })
    const r = await classifyReceived({ limit: 10, nowIso: NOW }, b.deps)
    expect(r.waitingForChain).toBe(1)
    expect(transitions(b.calls)).toHaveLength(0)
  })

  it('marks the chain dirty when a chain row becomes held', async () => {
    const h = harness({ rows: [sendRow({ chain_group: GROUP, chain_generation: 5 })], facts: [facts({ store: null })] })
    await classifyReceived({ limit: 10, nowIso: NOW }, h.deps)
    expect(h.db.get('uir-1')!.state).toBe('held')
    expect(bumps(h.calls).map((c) => c.args)).toEqual([{ p_group: GROUP }])
  })

  it('holds even when the chain is undecided (the hold changes who can be the sender)', async () => {
    const h = harness({ rows: [sendRow({ chain_group: GROUP, chain_generation: null })], facts: [facts({ store: null })] })
    await classifyReceived({ limit: 10, nowIso: NOW }, h.deps)
    expect(h.db.get('uir-1')!.state).toBe('held')
    expect(bumps(h.calls)).toHaveLength(1)
  })

  it('does nothing and reports why when the McDo form definition is not stored yet', async () => {
    const h = harness({ rows: [sendRow()], withDefinition: false })
    const r = await classifyReceived({ limit: 10, nowIso: NOW }, h.deps)
    expect(r.blocked).toBe('no_definition')
    expect(h.calls).toHaveLength(0)
  })

  it('counts an RPC error without throwing and continues with the next row', async () => {
    const h = harness({ rows: [sendRow(), sendRow({ uir_id: 'uir-2' })], facts: [facts(), facts({ uirId: 'uir-2' })] })
    const real = (h.deps.client as any).rpc
    let n = 0
    ;(h.deps.client as any).rpc = async (fn: string, args: any) => (n++ === 0 ? { data: null, error: { code: 'XX000' } } : real(fn, args))
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const r = await classifyReceived({ limit: 10, nowIso: NOW }, h.deps)
    spy.mockRestore()
    expect(r.errors).toBe(1)
    expect(r.awaitingAi).toBe(1)
  })
})

describe('sweepHeld', () => {
  const held = (over: Partial<SendRow> = {}) =>
    sendRow({ state: 'held', hold_reasons: ['store_incomplete'], held_checked_at: '2026-11-11T00:00:00Z', ...over })

  it('releases a held row once the RGM is added', async () => {
    const h = harness({ rows: [held()], facts: [facts({ store: { ...STORE, rgmName: null } })] })
    const first = await sweepHeld({ limit: 500, nowIso: NOW }, h.deps)
    expect(first.stillHeld).toBe(1)
    expect(h.db.get('uir-1')).toMatchObject({ state: 'held', hold_reasons: ['store_incomplete'], held_checked_at: NOW })

    h.factMap.set('uir-1', facts()) // RGM added
    const second = await sweepHeld({ limit: 500, nowIso: NOW }, h.deps)
    expect(second.awaitingAi).toBe(1)
    expect(h.db.get('uir-1')).toMatchObject({ state: 'awaiting_ai', hold_reasons: [], held_checked_at: null, ai_tidy: 'pending' })
    expect(transitions(h.calls).at(-1)!.args).toMatchObject({ p_expected_state: ['held'], p_source: 'sweep' })
  })

  it('releases a held row once the PC is added (pc_not_in_form -> live choice)', async () => {
    const h = harness({
      rows: [held({ hold_reasons: ['pc_not_in_form'] })],
      facts: [facts({ store: { ...STORE, pc: 'NOPE' } })],
    })
    const first = await sweepHeld({ limit: 500, nowIso: NOW }, h.deps)
    expect(first.stillHeld).toBe(1)
    expect(h.db.get('uir-1')!.hold_reasons).toEqual(['pc_not_in_form'])

    h.factMap.set('uir-1', facts({ store: { ...STORE, pc: 'BRAVO' } }))
    await sweepHeld({ limit: 500, nowIso: NOW }, h.deps)
    expect(h.db.get('uir-1')!.state).toBe('awaiting_ai')
  })

  it('releases a no_store_link row once linked, and a held_type row once mapped', async () => {
    const h = harness({
      rows: [held({ uir_id: 'a', hold_reasons: ['no_store_link'] }), held({ uir_id: 'b', hold_reasons: ['held_type'] })],
      facts: [facts({ uirId: 'a', store: null }), facts({ uirId: 'b', incidentType: 'Odd Thing' })],
    })
    await sweepHeld({ limit: 500, nowIso: NOW }, h.deps)
    expect([h.db.get('a')!.state, h.db.get('b')!.state]).toEqual(['held', 'held'])
    h.factMap.set('a', facts({ uirId: 'a' }))
    h.factMap.set('b', facts({ uirId: 'b', incidentType: 'CCTV Down' })) // type mapped now
    await sweepHeld({ limit: 500, nowIso: NOW }, h.deps)
    expect([h.db.get('a')!.state, h.db.get('b')!.state]).toEqual(['awaiting_ai', 'awaiting_ai'])
  })

  it('goes to skipped_repeat when released into an already decided repeat', async () => {
    const h = harness({
      rows: [held({ chain_group: GROUP, chain_generation: 5, repeat_of_uir_id: 'uir-0' })],
    })
    await sweepHeld({ limit: 500, nowIso: NOW }, h.deps)
    expect(h.db.get('uir-1')!.state).toBe('skipped_repeat')
    // leaving `held` changes who can send in the chain
    expect(bumps(h.calls).map((c) => c.args)).toEqual([{ p_group: GROUP }])
  })

  it('an unchanged hold re-check sends only held_checked_at (mcdo_transition audits nothing for that patch alone)', async () => {
    const h = harness({ rows: [held()], facts: [facts({ store: { ...STORE, rgmName: null } })] })
    const r = await sweepHeld({ limit: 500, nowIso: NOW }, h.deps)
    expect(r.stillHeld).toBe(1)
    const patch = transitions(h.calls)[0]!.args.p_patch
    expect(patch).toEqual({ held_checked_at: NOW })
    expect(patch).not.toHaveProperty('hold_reasons')
    expect(h.db.get('uir-1')).toMatchObject({ state: 'held', hold_reasons: ['store_incomplete'], held_checked_at: NOW })
  })

  it('a held row whose holds changed re-sends hold_reasons with held_checked_at', async () => {
    const h = harness({ rows: [held({ hold_reasons: ['no_store_link'] })], facts: [facts({ store: { ...STORE, rgmName: null } })] })
    await sweepHeld({ limit: 500, nowIso: NOW }, h.deps)
    expect(transitions(h.calls)[0]!.args.p_patch).toEqual({ hold_reasons: ['store_incomplete'], held_checked_at: NOW })
  })

  it('a row entering held sends hold_reasons', async () => {
    const h = harness({ rows: [sendRow()], facts: [facts({ store: { ...STORE, rgmName: null } })] })
    await classifyReceived({ limit: 10, nowIso: NOW }, h.deps)
    expect(transitions(h.calls)[0]!.args.p_patch).toEqual({ hold_reasons: ['store_incomplete'], held_checked_at: NOW })
  })

  it('keeps an ai_failed hold (only an explicit send-without-tidy-up releases it)', async () => {
    const h = harness({ rows: [held({ hold_reasons: ['ai_failed'], ai_failures: 2 })] })
    const r = await sweepHeld({ limit: 500, nowIso: NOW }, h.deps)
    expect(r.stillHeld).toBe(1)
    expect(h.db.get('uir-1')).toMatchObject({ state: 'held', hold_reasons: ['ai_failed'] })
  })

  it('does not touch a released-but-undecided chain row', async () => {
    const h = harness({ rows: [held({ chain_group: GROUP, chain_generation: null })], markers: { [GROUP]: 3 } })
    const r = await sweepHeld({ limit: 500, nowIso: NOW }, h.deps)
    expect(r.waitingForChain).toBe(1)
    expect(transitions(h.calls)).toHaveLength(0)
  })

  it('writes nothing when the row moved after the read', async () => {
    const h = harness({ rows: [held()] })
    const orig = h.loader.heldSends
    h.loader.heldSends = async (a) => {
      const rows = await orig(a)
      h.db.set('uir-1', { ...h.db.get('uir-1')!, input_rev: 9 })
      return rows
    }
    const r = await sweepHeld({ limit: 500, nowIso: NOW }, h.deps)
    expect(r.stale).toBe(1)
    expect(h.db.get('uir-1')!.hold_reasons).toEqual(['store_incomplete'])
  })
})

describe('evaluateSend', () => {
  it('is deterministic and independent of the clock for holds', () => {
    const base = { row: sendRow(), facts: facts({ store: null }), q, mappings: MAPPINGS }
    expect(evaluateSend({ ...base, todayPht: '2026-11-12' }).holds).toEqual(['no_store_link'])
    expect(evaluateSend({ ...base, todayPht: '2030-01-01' }).holds).toEqual(['no_store_link'])
  })

  it('holds form_changed when the SA override names a type the form no longer has', () => {
    const e = evaluateSend({ row: sendRow({ override_mcdo_type: 'Not A Choice' }), facts: facts(), q, mappings: MAPPINGS, todayPht: '2026-11-12' })
    expect(e.holds).toEqual(['form_changed'])
  })
})

describe('evaluateSend uses the real filing instant (facts.filedAtIso)', () => {
  // An offline-synced UIR: filed on the 3rd, received on the 6th. The send row's created_at (the 6th) must not stand in for it.
  const offline = (filedAtIso: string) =>
    evaluateSend({
      row: sendRow({ created_at: '2026-11-06T02:00:00Z' }),
      facts: facts({ incidentDateIso: '2026-11-05T04:00:00Z', filedAtIso }), // incident on the 5th (PHT)
      q,
      mappings: MAPPINGS,
      todayPht: '2026-11-12',
    })

  it('flags an incident day after the real filing day, even though the row was received later', () => {
    expect(offline('2026-11-03T10:00:00Z').incident.suspect).toBe(true)
  })

  it('does not flag it when the filing instant is on or after the incident day', () => {
    expect(offline('2026-11-06T02:00:00Z').incident.suspect).toBe(false)
  })
})

describe('storeHash', () => {
  it('changes with any store field the answers use', () => {
    const base = storeHash(STORE)
    expect(storeHash({ ...STORE })).toBe(base)
    for (const k of ['region', 'pc', 'storeCode', 'storeName', 'rgmName', 'closedAtIso'] as const) {
      expect(storeHash({ ...STORE, [k]: 'changed' })).not.toBe(base)
    }
    expect(storeHash(null)).not.toBe(base)
  })
})

describe('buildChainDecisions / processDirtyChains', () => {
  const member = (id: string, day: string, over: Partial<ChainMemberRow> = {}): ChainMemberRow => ({
    uirId: id,
    state: 'received',
    inputRev: 1,
    incidentDay: day,
    filedAt: `${day}T08:00:00Z`,
    forceSend: false,
    chainGeneration: null,
    chainFirstUirId: null,
    repeatOfUirId: null,
    isUpdate: false,
    receiptSource: null,
    ...over,
  })

  it('first member sends, the next within 7 days is a repeat of it', () => {
    const { decisions } = buildChainDecisions([member('a', '2026-11-01'), member('b', '2026-11-04')])
    const byId = new Map(decisions.map((d) => [d.uir_id, d]))
    expect(byId.get('a')!.patch).toMatchObject({ chain_first_uir_id: 'a', repeat_of_uir_id: null, is_update: false })
    expect(byId.get('b')!.patch).toMatchObject({ chain_first_uir_id: 'a', repeat_of_uir_id: 'a' })
    expect(byId.get('a')).toMatchObject({ expected_state: 'received', expected_input_rev: 1 })
    expect(byId.get('a')!.to_state).toBeUndefined()
  })

  it('moves a queued row to skipped_repeat (AI fields cleared) when an earlier sender appears', () => {
    const { decisions } = buildChainDecisions([
      member('a', '2026-11-01', { state: 'sent', chainGeneration: 1 }),
      member('b', '2026-11-04', { state: 'queued', chainGeneration: 1, chainFirstUirId: 'b' }),
    ])
    expect(decisions).toHaveLength(1)
    expect(decisions[0]).toMatchObject({ uir_id: 'b', to_state: 'skipped_repeat', expected_state: 'queued' })
    expect(decisions[0]!.patch).toMatchObject({ repeat_of_uir_id: 'a', ai_tidy: null, ai_op_id: null, prepared_input_rev: null })
  })

  it('sends a skipped_repeat row again when its anchor is gone (back to received)', () => {
    const { decisions } = buildChainDecisions([
      member('a', '2026-11-01', { state: 'held', chainGeneration: 1 }),
      member('b', '2026-11-04', { state: 'skipped_repeat', chainGeneration: 1, chainFirstUirId: 'a', repeatOfUirId: 'a' }),
    ])
    const b = decisions.find((d) => d.uir_id === 'b')!
    expect(b).toMatchObject({ to_state: 'received', expected_state: 'skipped_repeat' })
    expect(b.patch).toMatchObject({ repeat_of_uir_id: null, chain_first_uir_id: 'b' })
  })

  it('treats a hand-filed duplicate / manual receipt / forced row as an anchor', () => {
    for (const anchor of [{ state: 'skipped_duplicate' as const }, { receiptSource: 'manual' as const }, { forceSend: true }]) {
      const { decisions } = buildChainDecisions([member('a', '2026-11-01', anchor), member('b', '2026-11-04')])
      expect(decisions.find((d) => d.uir_id === 'b')!.patch).toMatchObject({ repeat_of_uir_id: 'a', is_update: true })
    }
  })

  it('never touches locked or in-flight rows and emits nothing for a settled chain', () => {
    const { decisions } = buildChainDecisions([
      member('a', '2026-11-01', { state: 'sent' }),
      member('b', '2026-11-02', { state: 'sending' }),
      member('c', '2026-11-04', { state: 'skipped_repeat', chainGeneration: 2, chainFirstUirId: 'a', repeatOfUirId: 'a', isUpdate: true }),
    ])
    expect(decisions.map((d) => d.uir_id)).toEqual([])
  })

  it('processDirtyChains applies decisions per group at the marker generation', async () => {
    const h = harness()
    h.loader.dirtyGroups = async () => [{ group: GROUP, generation: 12 }]
    h.loader.chainMembers = async () => [member('a', '2026-11-01'), member('b', '2026-11-04')]
    const r = await processDirtyChains({ limit: 50 }, h.deps)
    expect(r).toMatchObject({ groups: 1, errors: 0 })
    const call = h.calls.find((c) => c.fn === 'mcdo_apply_chain_decisions')!
    expect(call.args).toMatchObject({ p_group: GROUP, p_generation: 12 })
    expect(call.args.p_decisions).toHaveLength(2)
  })

  it('still clears the marker (empty decision list) when the chain has nothing to change', async () => {
    const h = harness()
    h.loader.dirtyGroups = async () => [{ group: GROUP, generation: 4 }]
    h.loader.chainMembers = async () => [] as ChainMemberRow[]
    await processDirtyChains({ limit: 50 }, h.deps)
    expect(h.calls.find((c) => c.fn === 'mcdo_apply_chain_decisions')!.args).toEqual({ p_group: GROUP, p_generation: 4, p_decisions: [] })
  })

  it('counts an RPC error and carries on with the next group', async () => {
    const h = harness()
    h.loader.dirtyGroups = async () => [
      { group: 'g1', generation: 1 },
      { group: 'g2', generation: 2 },
    ]
    h.loader.chainMembers = async () => [] as ChainMemberRow[]
    let n = 0
    ;(h.deps.client as any).rpc = async () => (n++ === 0 ? { data: null, error: { code: 'XX000' } } : { data: 0, error: null })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const r = await processDirtyChains({ limit: 50 }, h.deps)
    spy.mockRestore()
    expect(r).toMatchObject({ groups: 2, errors: 1 })
  })
})
