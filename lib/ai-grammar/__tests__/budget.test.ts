import { describe, it, expect, vi, beforeEach } from 'vitest'

const rpc = vi.hoisted(() => vi.fn())
const tables = vi.hoisted(() => new Map<string, any[]>())
// Lets a test force the NEXT read of a given table to come back as a real
// DB error, to prove error handling is distinguished from "zero rows" (P2-14).
const forceReadError = vi.hoisted(() => new Map<string, string>())
// Codex recheck 2 finding 4: lets a test force the NEXT WRITE to a given
// table whose patch touches a specific field to come back as a real
// `{ error }` — proving a delivery-state write failure (the final
// `markAlertDelivered`, in particular) is recovered on a LATER pass rather
// than silently losing the outcome. Keyed by field (not just table) because
// one pass writes `ai_grammar_budget_alerts` up to three times (claim,
// attempts, markAlertDelivered) with different patches.
const forceWriteError = vi.hoisted(() => new Map<string, { field: string; message: string }>())
const sendEmail = vi.hoisted(() => vi.fn())
const emailDeliveryAvailable = vi.hoisted(() => vi.fn())

// P2-17: a REAL chainable + thenable fake, matching how supabase-js actually
// behaves — a query builder executes and resolves `{data, error}` when
// awaited directly (`then` is a genuine function), not only when `.select()`
// is followed by `.maybeSingle()`/`.single()`. The ORIGINAL version of this
// fake set `then: undefined` everywhere and hid every `.update(...).eq(...)`
// write's actual mutation behind an `_apply()` escape hatch nothing in
// budget.ts ever calls — so every bare-awaited write (attempts increments,
// `delivered_at` stamps, `markAlertDelivered`) was a silent no-op, and every
// bare-awaited multi-row read (the `alerts`/`recipients` queries in
// deliverPendingAlerts) destructured `{data, error}` off the un-awaited proxy
// object itself, getting `undefined` for both and returning early. Filters
// are applied lazily so ordering of .eq()/.is()/.lt() calls doesn't matter.
function fakeFrom(table: string) {
  const rows = () => tables.get(table) ?? []
  const filters: ((r: any) => boolean)[] = []
  const apply = (list: any[]) => list.filter((r) => filters.every((f) => f(r)))
  let pendingPatch: Record<string, unknown> | null = null
  // Returns the rows the CURRENT filters match, evaluated BEFORE the patch is
  // applied (matching real `UPDATE ... WHERE <cond> RETURNING *` semantics —
  // Postgres evaluates the predicate against the pre-update row, then returns
  // the post-update row). Re-filtering AFTER mutating in place would wrongly
  // exclude, e.g., a claim update whose own WHERE clause was
  // `claimed_at.is.null` — the row no longer matches that clause once
  // `claimed_at` has just been set, so the "row I just updated" would come
  // back empty even though the update genuinely happened.
  const applyPendingPatch = () => {
    const matched = apply(rows())
    if (pendingPatch) for (const r of matched) Object.assign(r, pendingPatch)
    return matched
  }

  const chain: any = {
    select: () => chain,
    eq: (col: string, v: unknown) => { filters.push((r) => r[col] === v); return chain },
    is: (col: string, v: unknown) => { filters.push((r) => (v === null ? r[col] == null : r[col] === v)); return chain },
    lt: (col: string, v: unknown) => { filters.push((r) => (r[col] as any) < (v as any)); return chain },
    limit: () => chain,
    in: (col: string, vals: unknown[]) => { filters.push((r) => vals.includes(r[col])); return chain },
    // Codex recheck 2 finding 6d: the ORIGINAL fake ignored this entirely
    // (`or: () => chain`), so the claim-window filter in deliverPendingAlerts
    // — `.or('claimed_at.is.null,claimed_at.lt.<cutoff>')`, the ONE `.or()`
    // shape this module emits — could never actually exclude a row, and no
    // test could tell a genuine claim-interleaving apart from one that never
    // filtered at all. Parses that exact shape for real.
    or: (expr: string) => {
      const clauses = expr.split(',')
      filters.push((r) => clauses.some((c) => {
        const [col, op, val] = c.split('.')
        if (op === 'is' && val === 'null') return r[col] == null
        if (op === 'lt') return r[col] != null && r[col] < val
        return false
      }))
      return chain
    },
    maybeSingle: async () => {
      const forced = forceReadError.get(table)
      if (forced) { forceReadError.delete(table); return { data: null, error: { message: forced } } }
      if (pendingPatch) {
        const wForced = forceWriteError.get(table)
        if (wForced && wForced.field in pendingPatch) { forceWriteError.delete(table); return { data: null, error: { message: wForced.message } } }
      }
      const rs = applyPendingPatch(); return { data: rs[0] ?? null, error: null }
    },
    single: async () => { const rs = applyPendingPatch(); return { data: rs[0], error: null } },
    update: (patch: Record<string, unknown>) => { pendingPatch = patch; return chain },
    insert: async (row: Record<string, unknown> | Record<string, unknown>[]) => {
      const arr = Array.isArray(row) ? row : [row]
      // Simulates the (month, threshold) primary key on
      // ai_grammar_budget_alerts — the only table this test inserts into
      // more than once for the same key.
      for (const r of arr) {
        const list = tables.get(table) ?? []
        const dup = list.some((x) => x.month === r.month && x.threshold === r.threshold)
        if (dup) return { data: null, error: { code: '23505', message: 'duplicate' } }
        // Codex recheck 2 finding 6a: `recipients_status` MUST default to
        // 'pending' here, matching the real table's
        // `not null default 'pending'` (Task B3) — the ORIGINAL fake
        // omitted it, so a row created through this insert() path (rather
        // than hand-constructed by a test) had `recipients_status ===
        // undefined`, which any code checking `=== 'pending'` would never
        // match. A test relying on the NATURAL insert path (not a
        // hand-built fixture) to enter initialization would silently prove
        // nothing without this default.
        list.push({ attempts: 0, delivered_at: null, claimed_at: null, last_error: null, recipients_status: 'pending', ...r })
        tables.set(table, list)
      }
      return { data: arr, error: null }
    },
    upsert: async (row: Record<string, unknown> | Record<string, unknown>[]) => {
      const arr = Array.isArray(row) ? row : [row]
      const list = tables.get(table) ?? []
      for (const r of arr) list.push({ attempts: 0, delivered_at: null, ...r })
      tables.set(table, list)
      return { data: null, error: null }
    },
    // The real thenable: a bare `await db().from(t).select(...).eq(...)` OR
    // `await db().from(t).update(patch).eq(...)` (no further `.select()`)
    // both resolve THROUGH HERE — applying any pending patch first, exactly
    // like a real PostgREST query executing on await.
    then: (resolve: (r: { data: unknown; error: unknown }) => void) => {
      const forced = forceReadError.get(table)
      if (forced && !pendingPatch) { forceReadError.delete(table); resolve({ data: null, error: { message: forced } }); return }
      if (pendingPatch) {
        const wForced = forceWriteError.get(table)
        if (wForced && wForced.field in pendingPatch) { forceWriteError.delete(table); resolve({ data: null, error: { message: wForced.message } }); return }
      }
      const rs = applyPendingPatch()
      resolve({ data: pendingPatch ? null : rs, error: null })
    },
  }
  return chain
}

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: fakeFrom, rpc }) }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail, emailDeliveryAvailable }))
// Codex recheck 2 finding 5: resolveAndPublishRecipients now resolves the
// registry's audience via resolveAudienceStrict (a real, separately-tested
// function — lib/notifications/__tests__/resolve-audience-strict.test.ts)
// rather than a hardcoded profiles query. Mocked here so this suite stays
// focused on budget.ts's own logic (registry read, error branch, publish).
const resolveAudienceStrict = vi.hoisted(() => vi.fn())
vi.mock('@/lib/notifications/resolve-audience', () => ({ resolveAudienceStrict }))

import { reserveRuns, reserveReviewRun, evaluateBudgetAlerts, deliverPendingAlerts } from '../budget'

// P2-17: production calls BOTH `db().rpc(fn, args)` awaited directly (e.g.
// reserveRuns → 'ai_grammar_reserve') AND `db().rpc(fn, args).maybeSingle()`
// chained (evaluateBudgetAlerts → 'ai_grammar_budget_state'). A mock built
// with `rpc.mockResolvedValue(...)` returns a bare Promise with no
// `.maybeSingle` method — calling `.maybeSingle()` on it throws. `rpcResult`
// is a real thenable that ALSO exposes `.maybeSingle()` resolving to the
// same value, so either call shape works against the same configured value.
function rpcResult(data: unknown, error: unknown = null) {
  const value = { data, error }
  const p: Promise<typeof value> & { maybeSingle?: () => Promise<typeof value> } = Promise.resolve(value)
  p.maybeSingle = () => Promise.resolve(value)
  return p
}
// Codex recheck finding 5: `ai_grammar_alert_publish_recipients` is a real
// SQL function (Task B3) that atomically inserts every recipient row AND
// flips `recipients_status` to 'ready' in one statement. Simulating it here
// as a plain rpcResult() would silently skip that mutation and every test
// asserting on `tables` afterward would prove nothing — so this fake
// actually performs both writes against the SAME `tables` map `fakeFrom`
// reads from, exactly like the real RPC would inside Postgres.
//
// Codex recheck 2 finding 3: the real RPC is now single-publisher-safe — it
// refuses (returns false, writes nothing) unless the row is STILL
// `recipients_status='pending' AND delivered_at is null`. Mirrored here so
// this suite's "re-evaluating does not re-publish" test is exercising the
// SAME eligibility shape the real function enforces, not a fake that always
// succeeds.
function publishRecipientsRpc(args: Record<string, unknown> | undefined) {
  const { p_month, p_threshold, p_emails } = (args ?? {}) as { p_month: string; p_threshold: number; p_emails: string[] }
  const alert = (tables.get('ai_grammar_budget_alerts') ?? []).find((a) => a.month === p_month && a.threshold === p_threshold)
  if (!alert || alert.recipients_status !== 'pending' || alert.delivered_at) return rpcResult(false)
  alert.recipients_status = 'ready'
  const recipients = tables.get('ai_grammar_budget_alert_recipients') ?? []
  for (const email of p_emails ?? []) {
    if (!recipients.some((r) => r.month === p_month && r.threshold === p_threshold && r.email === email)) {
      recipients.push({ month: p_month, threshold: p_threshold, email, attempts: 0, delivered_at: null })
    }
  }
  tables.set('ai_grammar_budget_alert_recipients', recipients)
  return rpcResult(true)
}
// Dispatch by RPC name so a test configuring 'ai_grammar_reserve' doesn't
// also (accidentally) reconfigure what 'ai_grammar_budget_state' returns,
// and vice versa — each test below overrides only what it needs.
function makeRpc(budgetState: unknown, reserveRows: unknown = []) {
  return (fn: string, args?: Record<string, unknown>) => {
    if (fn === 'ai_grammar_budget_state') return rpcResult(budgetState)
    if (fn === 'ai_grammar_alert_publish_recipients') return publishRecipientsRpc(args)
    return rpcResult(reserveRows)
  }
}
// Default budget-state result used by every test unless overridden: low
// spend so reserveRuns' now-mandatory evaluateBudgetAlerts() call (P2-14)
// never crosses a threshold and pollutes an unrelated test's `tables`.
const LOW_SPEND_BUDGET_STATE = { month: '2026-09', cap_usd: 100, spend_usd: 0 }

beforeEach(() => {
  vi.clearAllMocks()
  tables.clear()
  forceReadError.clear()
  forceWriteError.clear()
  sendEmail.mockResolvedValue({ ok: true })
  emailDeliveryAvailable.mockResolvedValue(true)
  // Codex recheck 2 finding 5: the registry row Task B3 seeds
  // (source='admin', key='ai_grammar_budget', audience=[{"t":"owner"}]) —
  // resolveAndPublishRecipients reads this table directly and error-checked.
  tables.set('notification_registry', [{ source: 'admin', key: 'ai_grammar_budget', audience: [{ t: 'owner' }] }])
  // The (now separately mocked, separately tested) resolveAudienceStrict
  // call — a successful resolution by default, unless a test overrides it.
  resolveAudienceStrict.mockResolvedValue({ emails: ['super1@x.test'] })
  rpc.mockImplementation(makeRpc(LOW_SPEND_BUDGET_STATE))
})

describe('reserveRuns', () => {
  it('maps the RPC rows back onto the ORIGINAL item order by idx', async () => {
    rpc.mockImplementation(makeRpc(LOW_SPEND_BUDGET_STATE, [{ idx: 1, run_id: 'r1' }, { idx: 0, run_id: 'r0' }]))
    const r = await reserveRuns('review', 'u1', [
      { kind: 'ci', reportId: 'a', filingToken: null, model: 'm', fieldCount: 1, estimatedCostUsd: 1, sentTexts: {} },
      { kind: 'ci', reportId: 'b', filingToken: null, model: 'm', fieldCount: 1, estimatedCostUsd: 1, sentTexts: {} },
    ])
    expect(r).toEqual({ status: 'reserved', runIds: ['r0', 'r1'] })
  })
  it('empty RPC result ⇒ paused', async () => {
    rpc.mockImplementation(makeRpc(LOW_SPEND_BUDGET_STATE, []))
    expect(await reserveRuns('review', 'u1', [{ kind: 'ci', reportId: 'a', filingToken: null, model: 'm', fieldCount: 1, estimatedCostUsd: 1, sentTexts: {} }]))
      .toEqual({ status: 'paused' })
  })
  it('empty items ⇒ reserved with an empty list, no RPC call at all', async () => {
    expect(await reserveRuns('review', 'u1', [])).toEqual({ status: 'reserved', runIds: [] })
    expect(rpc).not.toHaveBeenCalled()
  })
  it('P2-14: a successful reservation evaluates budget alerts (spec §17.4.2 hook)', async () => {
    rpc.mockImplementation(makeRpc({ month: '2026-09', cap_usd: 100, spend_usd: 75 }, [{ idx: 0, run_id: 'r0' }]))
    await reserveRuns('review', 'u1', [{ kind: 'ci', reportId: 'a', filingToken: null, model: 'm', fieldCount: 1, estimatedCostUsd: 1, sentTexts: {} }])
    expect(rpc).toHaveBeenCalledWith('ai_grammar_budget_state')
    expect(tables.get('ai_grammar_budget_alerts')).toEqual([expect.objectContaining({ threshold: 70, recipients_status: 'ready' })])
  })
  it('a THROWING alert evaluation never loses a committed reservation — the caller still gets its run ids', async () => {
    rpc.mockImplementation(makeRpc({ month: '2026-09', cap_usd: 100, spend_usd: 75 }, [{ idx: 0, run_id: 'r0' }]))
    resolveAudienceStrict.mockRejectedValue(new Error('network down'))
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const r = await reserveRuns('review', 'u1', [{ kind: 'ci', reportId: 'a', filingToken: null, model: 'm', fieldCount: 1, estimatedCostUsd: 1, sentTexts: {} }])
    expect(r).toEqual({ status: 'reserved', runIds: ['r0'] })
    expect(errSpy).toHaveBeenCalled()
    errSpy.mockRestore()
  })
  // A refused reservation stops spend just SHORT of the cap/threshold, so the
  // spend-derived pct never reaches it: the refusal itself must raise the alert
  // (spec §17.1 O2/O14 — "spend pauses and raises the 100% alert").
  const item = (n: string) => ({ kind: 'ci' as const, reportId: n, filingToken: null, model: 'm', fieldCount: 1, estimatedCostUsd: 5, sentTexts: {} })
  const thresholds = () => (tables.get('ai_grammar_budget_alerts') ?? []).map((r) => r.threshold as number).sort((x, y) => x - y)
  it('a refused REVIEW reservation at 99% raises the 70, 80 and 100 alerts (published ready)', async () => {
    rpc.mockImplementation(makeRpc({ month: '2026-09', cap_usd: 100, spend_usd: 99 }, []))
    expect(await reserveRuns('review', 'u1', [item('a')])).toEqual({ status: 'paused' })
    expect(thresholds()).toEqual([70, 80, 100])
    expect((tables.get('ai_grammar_budget_alerts') ?? []).every((r) => r.recipients_status === 'ready')).toBe(true)
  })
  it('a refused FILING reservation at 65% raises ONLY the 70 alert', async () => {
    rpc.mockImplementation(makeRpc({ month: '2026-09', cap_usd: 100, spend_usd: 65 }, []))
    expect(await reserveRuns('filing', null, [item('a')])).toEqual({ status: 'paused' })
    expect(thresholds()).toEqual([70])
  })
  it('a PARTIAL batch that skipped an item (refused < requested) raises the 100 alert', async () => {
    rpc.mockImplementation(makeRpc({ month: '2026-09', cap_usd: 100, spend_usd: 99 }, [{ idx: 0, run_id: 'r0' }]))
    const r = await reserveRuns('review', null, [item('a'), item('b')], { partial: true })
    expect(r).toEqual({ status: 'reserved', runIds: ['r0'] })
    expect(thresholds()).toContain(100)
  })
  it('a fully admitted reservation at 50% inserts no alert rows (the floor is not applied)', async () => {
    rpc.mockImplementation(makeRpc({ month: '2026-09', cap_usd: 100, spend_usd: 50 }, [{ idx: 0, run_id: 'r0' }, { idx: 1, run_id: 'r1' }]))
    await reserveRuns('review', 'u1', [item('a'), item('b')])
    expect(tables.get('ai_grammar_budget_alerts') ?? []).toEqual([])
  })
  it('evaluateBudgetAlerts({ floorPct }) raises the effective pct but never lowers it', async () => {
    rpc.mockImplementation(makeRpc({ month: '2026-09', cap_usd: 100, spend_usd: 60 }))
    await evaluateBudgetAlerts({ floorPct: 70 })
    expect(thresholds()).toEqual([70])
    tables.clear()
    tables.set('notification_registry', [{ source: 'admin', key: 'ai_grammar_budget', audience: [{ t: 'owner' }] }])
    rpc.mockImplementation(makeRpc({ month: '2026-09', cap_usd: 100, spend_usd: 95 }))
    await evaluateBudgetAlerts({ floorPct: 70 })
    expect(thresholds()).toEqual([70, 80])
  })
})

// R4-B2: the key is written right after reservation so a pending run is attributed to the account that will
// bill it (not left to the date/kind guess), including when the UIR key is unset and a UIR run uses main.
describe('reservation records the API key on the reserved runs', () => {
  const runs = () => tables.get('ai_grammar_runs') ?? []
  const keyItem = (n: string, apiKey?: 'main' | 'uir', batchId?: string) =>
    ({ kind: 'uir' as const, reportId: n, filingToken: null, model: 'm', fieldCount: 1, estimatedCostUsd: 1, sentTexts: {}, apiKey, batchId })
  beforeEach(() => {
    tables.set('ai_grammar_runs', ['r0', 'r1', 'r2', 'other'].map((id) => ({ id, api_key: null, outcome: 'pending', batch_id: id === 'other' ? 'b9' : id === 'r2' ? 'b1' : null })))
  })
  it('reserveRuns sets api_key on each admitted run id by its item key', async () => {
    rpc.mockImplementation(makeRpc(LOW_SPEND_BUDGET_STATE, [{ idx: 0, run_id: 'r0' }, { idx: 1, run_id: 'r1' }]))
    await reserveRuns('review', 'u1', [keyItem('a', 'main'), keyItem('b', 'uir')])
    expect(runs().map((r) => [r.id, r.api_key])).toEqual([['r0', 'main'], ['r1', 'uir'], ['r2', null], ['other', null]])
  })
  it('an item without a key leaves the run NULL', async () => {
    rpc.mockImplementation(makeRpc(LOW_SPEND_BUDGET_STATE, [{ idx: 0, run_id: 'r0' }]))
    await reserveRuns('review', 'u1', [keyItem('a')])
    expect(runs().find((r) => r.id === 'r0')?.api_key).toBeNull()
  })
  it('a batch reservation writes the key by batch id onto that batch\'s pending runs only', async () => {
    rpc.mockImplementation(makeRpc(LOW_SPEND_BUDGET_STATE, [{ idx: 0, run_id: 'r2' }]))
    await reserveRuns('review', null, [keyItem('a', 'main', 'b1')], { partial: true })
    expect(runs().map((r) => [r.id, r.api_key])).toEqual([['r0', null], ['r1', null], ['r2', 'main'], ['other', null]])
  })
  it('a refused (paused) reservation writes nothing', async () => {
    rpc.mockImplementation(makeRpc(LOW_SPEND_BUDGET_STATE, []))
    await reserveRuns('review', 'u1', [keyItem('a', 'uir')])
    expect(runs().every((r) => r.api_key === null)).toBe(true)
  })
  it('a failed key write never loses the committed reservation (run ids still returned, error logged)', async () => {
    rpc.mockImplementation(makeRpc(LOW_SPEND_BUDGET_STATE, [{ idx: 0, run_id: 'r0' }]))
    forceWriteError.set('ai_grammar_runs', { field: 'api_key', message: 'column missing' })
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await reserveRuns('review', 'u1', [keyItem('a', 'uir')])).toEqual({ status: 'reserved', runIds: ['r0'] })
    expect(errSpy).toHaveBeenCalled()
    errSpy.mockRestore()
  })
  it('reserveReviewRun sets api_key on the reserved run', async () => {
    rpc.mockImplementation(makeRpc(LOW_SPEND_BUDGET_STATE, [{ status: 'reserved', run_id: 'r1' }]))
    expect(await reserveReviewRun('u1', keyItem('a', 'uir'))).toEqual({ status: 'reserved', runId: 'r1' })
    expect(runs().map((r) => [r.id, r.api_key])).toEqual([['r0', null], ['r1', 'uir'], ['r2', null], ['other', null]])
    // and the key is NOT sent to the RPC (the RPC signature is unchanged)
    expect(rpc).toHaveBeenCalledWith('ai_grammar_reserve_review', expect.objectContaining({ p_item: expect.not.objectContaining({ apiKey: expect.anything(), api_key: expect.anything() }) }))
  })
  it('reserveReviewRun in_flight / paused writes nothing', async () => {
    rpc.mockImplementation(makeRpc(LOW_SPEND_BUDGET_STATE, [{ status: 'in_flight', run_id: null }]))
    await reserveReviewRun('u1', keyItem('a', 'uir'))
    expect(runs().every((r) => r.api_key === null)).toBe(true)
  })
})

describe('reserveReviewRun (3a)', () => {
  const it8 = { kind: 'ci' as const, reportId: 'a', filingToken: null, model: 'm', fieldCount: 1, estimatedCostUsd: 1, sentTexts: { what_text: 'x' } }
  it('reserved ⇒ the run id, and the RPC gets the item + the 90 s window', async () => {
    rpc.mockImplementation(makeRpc(LOW_SPEND_BUDGET_STATE, [{ status: 'reserved', run_id: 'r0' }]))
    expect(await reserveReviewRun('u1', it8)).toEqual({ status: 'reserved', runId: 'r0' })
    expect(rpc).toHaveBeenCalledWith('ai_grammar_reserve_review', expect.objectContaining({
      p_actor: 'u1', p_inflight_seconds: 90,
      p_item: expect.objectContaining({ kind: 'ci', report_id: 'a', sent_texts: { what_text: 'x' } }),
    }))
  })
  it('in_flight ⇒ in_flight, and NO budget evaluation (nothing was reserved)', async () => {
    rpc.mockImplementation(makeRpc(LOW_SPEND_BUDGET_STATE, [{ status: 'in_flight', run_id: null }]))
    expect(await reserveReviewRun('u1', it8)).toEqual({ status: 'in_flight' })
    expect(rpc).not.toHaveBeenCalledWith('ai_grammar_budget_state')
  })
  it('already_checked ⇒ already_checked, and NO budget evaluation', async () => {
    rpc.mockImplementation(makeRpc(LOW_SPEND_BUDGET_STATE, [{ status: 'already_checked', run_id: null }]))
    expect(await reserveReviewRun('u1', it8)).toEqual({ status: 'already_checked' })
    expect(rpc).not.toHaveBeenCalledWith('ai_grammar_budget_state')
  })
  it('paused at 99% ⇒ paused and the 100 alert is raised', async () => {
    rpc.mockImplementation(makeRpc({ month: '2026-09', cap_usd: 100, spend_usd: 99 }, [{ status: 'paused', run_id: null }]))
    expect(await reserveReviewRun('u1', it8)).toEqual({ status: 'paused' })
    expect((tables.get('ai_grammar_budget_alerts') ?? []).map((r) => r.threshold)).toContain(100)
  })
  it('a THROWING alert evaluation never loses a committed reservation (shared hook, same rule as reserveRuns)', async () => {
    rpc.mockImplementation(makeRpc({ month: '2026-09', cap_usd: 100, spend_usd: 75 }, [{ status: 'reserved', run_id: 'r0' }]))
    resolveAudienceStrict.mockRejectedValue(new Error('network down'))
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await reserveReviewRun('u1', it8)).toEqual({ status: 'reserved', runId: 'r0' })
    expect(errSpy).toHaveBeenCalled()
    errSpy.mockRestore()
  })
  it('an RPC error or an unknown row throws (the caller turns it into the error view)', async () => {
    rpc.mockImplementation(() => rpcResult(null, { message: 'boom' }))
    await expect(reserveReviewRun('u1', it8)).rejects.toThrow(/ai_grammar_reserve_review failed/)
    rpc.mockImplementation(makeRpc(LOW_SPEND_BUDGET_STATE, []))
    await expect(reserveReviewRun('u1', it8)).rejects.toThrow(/unexpected result/)
  })
})

describe('evaluateBudgetAlerts', () => {
  it('crossing 70% inserts ONE alert row and publishes recipients resolved from the notification registry', async () => {
    rpc.mockImplementation(makeRpc({ month: '2026-09', cap_usd: 100, spend_usd: 75 }))
    await evaluateBudgetAlerts()
    expect(tables.get('ai_grammar_budget_alerts')).toEqual([expect.objectContaining({ month: '2026-09', threshold: 70, recipients_status: 'ready' })])
    expect(tables.get('ai_grammar_budget_alert_recipients')).toEqual([expect.objectContaining({ email: 'super1@x.test' })])
    // Codex recheck 2 finding 5: the registry's `[{"t":"owner"}]` audience
    // really flows through planAudience into resolveAudienceStrict — not a
    // hardcoded query.
    expect(resolveAudienceStrict).toHaveBeenCalledWith(expect.objectContaining({ roles: ['super_admin'] }))
  })
  it('Codex recheck 2 finding 5: a DIFFERENT registry-configured audience is what actually gets resolved — not a hardcoded default', async () => {
    tables.set('notification_registry', [{ source: 'admin', key: 'ai_grammar_budget', audience: [{ t: 'specific_users', ids: ['other-1'] }] }])
    rpc.mockImplementation(makeRpc({ month: '2026-09', cap_usd: 100, spend_usd: 75 }))
    await evaluateBudgetAlerts()
    expect(resolveAudienceStrict).toHaveBeenCalledWith(expect.objectContaining({ specificUserIds: ['other-1'] }))
  })
  it('re-evaluating the SAME crossing does not re-publish recipients (recipients_status is already ready)', async () => {
    rpc.mockImplementation(makeRpc({ month: '2026-09', cap_usd: 100, spend_usd: 75 }))
    await evaluateBudgetAlerts()
    rpc.mockClear()
    await evaluateBudgetAlerts()
    expect(rpc).not.toHaveBeenCalledWith('ai_grammar_alert_publish_recipients', expect.anything())
  })
  it('at 95% only 70 and 80 are inserted, not 100', async () => {
    rpc.mockImplementation(makeRpc({ month: '2026-09', cap_usd: 100, spend_usd: 95 }))
    await evaluateBudgetAlerts()
    const thresholds = (tables.get('ai_grammar_budget_alerts') ?? []).map((r) => r.threshold as number).sort((x, y) => x - y)
    expect(thresholds).toEqual([70, 80])
  })
  it('recheck finding 5: a parent row stuck at recipients_status=pending (a prior crash between insert-parent and publish) gets published on the NEXT evaluation — recoverable, not lost forever', async () => {
    rpc.mockImplementation(makeRpc({ month: '2026-09', cap_usd: 100, spend_usd: 75 }))
    // Simulate the crash/failure: the parent exists but was never published.
    tables.set('ai_grammar_budget_alerts', [{ month: '2026-09', threshold: 70, recipients_status: 'pending', attempts: 0, delivered_at: null, claimed_at: null }])
    await evaluateBudgetAlerts()
    expect(tables.get('ai_grammar_budget_alerts')?.[0].recipients_status).toBe('ready') // recovered, not skipped
    expect((tables.get('ai_grammar_budget_alert_recipients') ?? []).length).toBeGreaterThan(0)
  })
  it('recheck finding 5: resolveAudienceStrict returning {error} leaves recipients_status=pending (NEVER ready) — retried on the next evaluation, not lost', async () => {
    rpc.mockImplementation(makeRpc({ month: '2026-09', cap_usd: 100, spend_usd: 75 }))
    resolveAudienceStrict.mockResolvedValueOnce({ error: 'db down' })
    await evaluateBudgetAlerts()
    expect(tables.get('ai_grammar_budget_alerts')?.[0]).toMatchObject({ recipients_status: 'pending', delivered_at: null })
    expect(tables.get('ai_grammar_budget_alert_recipients') ?? []).toEqual([])
    // mockResolvedValueOnce fires only once — the very next evaluation succeeds.
    await evaluateBudgetAlerts()
    expect(tables.get('ai_grammar_budget_alerts')?.[0].recipients_status).toBe('ready')
  })
  it('recheck finding 5: a notification_registry read error ALSO leaves recipients_status=pending — never confused with "unseeded, use the default audience"', async () => {
    rpc.mockImplementation(makeRpc({ month: '2026-09', cap_usd: 100, spend_usd: 75 }))
    forceReadError.set('notification_registry', 'db down')
    await evaluateBudgetAlerts()
    expect(tables.get('ai_grammar_budget_alerts')?.[0]).toMatchObject({ recipients_status: 'pending', delivered_at: null })
    expect(resolveAudienceStrict).not.toHaveBeenCalled() // never even reached — the registry read itself failed
  })
  it('recheck finding 5: a genuinely resolved EMPTY audience (registry resolves to nobody) still publishes — ready, zero recipients — and closes as delivered rather than sticking pending forever', async () => {
    resolveAudienceStrict.mockResolvedValue({ emails: [] })
    rpc.mockImplementation(makeRpc({ month: '2026-09', cap_usd: 100, spend_usd: 75 }))
    await evaluateBudgetAlerts()
    expect(tables.get('ai_grammar_budget_alerts')?.[0]).toMatchObject({ recipients_status: 'ready', delivered_at: expect.any(String) })
    expect(sendEmail).not.toHaveBeenCalled()
  })

  describe('Codex recheck 2 finding 2: pending-alert recovery is unconditional, not gated on the CURRENT month/pct', () => {
    it('a September pending row is retried in October (month rollover)', async () => {
      tables.set('ai_grammar_budget_alerts', [{ month: '2026-09', threshold: 70, recipients_status: 'pending', attempts: 0, delivered_at: null, claimed_at: null }])
      rpc.mockImplementation(makeRpc({ month: '2026-10', cap_usd: 100, spend_usd: 10 })) // October, low spend — no NEW crossing
      await evaluateBudgetAlerts()
      expect(tables.get('ai_grammar_budget_alerts')?.[0]).toMatchObject({ month: '2026-09', recipients_status: 'ready' })
    })
    it('a pending row is retried even after spend has since dropped back below its own threshold', async () => {
      tables.set('ai_grammar_budget_alerts', [{ month: '2026-09', threshold: 80, recipients_status: 'pending', attempts: 0, delivered_at: null, claimed_at: null }])
      rpc.mockImplementation(makeRpc({ month: '2026-09', cap_usd: 100, spend_usd: 50 })) // 50% now — below 80
      await evaluateBudgetAlerts()
      expect(tables.get('ai_grammar_budget_alerts')?.[0].recipients_status).toBe('ready')
    })
    it('a pending row is retried even after a cap increase drops pct below its own threshold', async () => {
      tables.set('ai_grammar_budget_alerts', [{ month: '2026-09', threshold: 70, recipients_status: 'pending', attempts: 0, delivered_at: null, claimed_at: null }])
      rpc.mockImplementation(makeRpc({ month: '2026-09', cap_usd: 1000, spend_usd: 75 })) // was 75% of $100, now 7.5% of $1000
      await evaluateBudgetAlerts()
      expect(tables.get('ai_grammar_budget_alerts')?.[0].recipients_status).toBe('ready')
    })
  })
})

describe('deliverPendingAlerts', () => {
  it('2d: while the whole email channel is off, a pass makes NO writes, sends nothing and leaves the alert open — then delivers on the first pass after email returns', async () => {
    tables.set('ai_grammar_budget_alerts', [{ month: '2026-09', threshold: 70, recipients_status: 'ready', attempts: 0, delivered_at: null, claimed_at: null }])
    tables.set('ai_grammar_budget_alert_recipients', [
      { month: '2026-09', threshold: 70, email: 'a@x.test', attempts: 0, delivered_at: null },
      { month: '2026-09', threshold: 70, email: 'b@x.test', attempts: 0, delivered_at: null },
    ])
    emailDeliveryAvailable.mockResolvedValue(false)
    await deliverPendingAlerts()
    await deliverPendingAlerts()
    expect(sendEmail).not.toHaveBeenCalled()
    const alert = tables.get('ai_grammar_budget_alerts')?.[0]
    expect(alert?.delivered_at).toBeNull()
    expect(alert?.claimed_at).toBeNull()
    expect(alert?.attempts).toBe(0)
    for (const r of tables.get('ai_grammar_budget_alert_recipients') ?? []) {
      expect(r.attempts).toBe(0)
      expect(r.delivered_at).toBeNull()
      expect(r.last_error).toBeUndefined()
    }
    emailDeliveryAvailable.mockResolvedValue(true)
    await deliverPendingAlerts()
    expect(sendEmail).toHaveBeenCalledTimes(2)
    expect(tables.get('ai_grammar_budget_alerts')?.[0].delivered_at).not.toBeNull()
  })
  it('email paused MID-pass (sendEmail answers suppressed: paused): no recipient attempt is spent, the pass stops, the alert stays open — and delivers once email is back', async () => {
    sendEmail.mockResolvedValue({ ok: false, error: 'Email paused (master switch)', suppressed: 'paused' })
    tables.set('ai_grammar_budget_alerts', [{ month: '2026-09', threshold: 100, recipients_status: 'ready', attempts: 0, delivered_at: null, claimed_at: null }])
    tables.set('ai_grammar_budget_alert_recipients', [
      { month: '2026-09', threshold: 100, email: 'a@x.test', attempts: 4, delivered_at: null },  // one more spent attempt would exhaust it
      { month: '2026-09', threshold: 100, email: 'b@x.test', attempts: 0, delivered_at: null },
    ])
    await deliverPendingAlerts()
    expect(sendEmail).toHaveBeenCalledTimes(1)                           // the pass stops at the first paused send
    const alert = tables.get('ai_grammar_budget_alerts')?.[0]
    expect(alert?.delivered_at).toBeNull()
    expect(alert?.claimed_at).toBeNull()                                 // released: the next pass may claim it at once
    for (const r of tables.get('ai_grammar_budget_alert_recipients') ?? []) {
      expect(r.delivered_at).toBeNull()
      expect(r.attempts).toBe(r.email === 'a@x.test' ? 4 : 0)            // refunded / never touched
    }
    sendEmail.mockResolvedValue({ ok: true })
    await deliverPendingAlerts()
    expect(tables.get('ai_grammar_budget_alerts')?.[0].delivered_at).not.toBeNull()
    expect(tables.get('ai_grammar_budget_alert_recipients')?.every((r) => r.delivered_at !== null)).toBe(true)
  })
  it('sends to every undelivered recipient and marks the parent delivered when all succeed', async () => {
    tables.set('ai_grammar_budget_alerts', [{ month: '2026-09', threshold: 70, recipients_status: 'ready', attempts: 0, delivered_at: null, claimed_at: null }])
    tables.set('ai_grammar_budget_alert_recipients', [
      { month: '2026-09', threshold: 70, email: 'a@x.test', attempts: 0, delivered_at: null },
      { month: '2026-09', threshold: 70, email: 'b@x.test', attempts: 0, delivered_at: null },
    ])
    await deliverPendingAlerts()
    expect(sendEmail).toHaveBeenCalledTimes(2)
    expect(tables.get('ai_grammar_budget_alerts')?.[0].delivered_at).not.toBeNull()
    expect(tables.get('ai_grammar_budget_alert_recipients')?.every((r) => r.delivered_at !== null)).toBe(true)
  })
  it('one recipient failing leaves ONLY that recipient undelivered, and the parent NOT delivered', async () => {
    sendEmail.mockImplementation(async ({ to }) => ({ ok: to !== 'b@x.test' }))
    tables.set('ai_grammar_budget_alerts', [{ month: '2026-09', threshold: 70, recipients_status: 'ready', attempts: 0, delivered_at: null, claimed_at: null }])
    tables.set('ai_grammar_budget_alert_recipients', [
      { month: '2026-09', threshold: 70, email: 'a@x.test', attempts: 0, delivered_at: null },
      { month: '2026-09', threshold: 70, email: 'b@x.test', attempts: 0, delivered_at: null },
    ])
    await deliverPendingAlerts()
    const recips = tables.get('ai_grammar_budget_alert_recipients') ?? []
    expect(recips.find((r) => r.email === 'a@x.test')?.delivered_at).not.toBeNull()
    expect(recips.find((r) => r.email === 'b@x.test')?.delivered_at).toBeNull()
    expect(tables.get('ai_grammar_budget_alerts')?.[0].delivered_at).toBeNull()
  })
  it('P2-14: a recipient reaching its 5th attempt is exhausted and no longer blocks the parent from closing, in the SAME call', async () => {
    sendEmail.mockResolvedValue({ ok: false, error: 'smtp down' })
    tables.set('ai_grammar_budget_alerts', [{ month: '2026-09', threshold: 70, recipients_status: 'ready', attempts: 0, delivered_at: null, claimed_at: null }])
    tables.set('ai_grammar_budget_alert_recipients', [
      { month: '2026-09', threshold: 70, email: 'a@x.test', attempts: 4, delivered_at: null }, // about to become its 5th
    ])
    await deliverPendingAlerts()
    const recip = tables.get('ai_grammar_budget_alert_recipients')?.[0]
    expect(recip?.attempts).toBe(5)
    expect(recip?.delivered_at).toBeNull() // never actually delivered
    expect(tables.get('ai_grammar_budget_alerts')?.[0].delivered_at).not.toBeNull() // but the parent closes anyway
  })
  it(`recheck finding 5 + P2-14: a REAL read error on the recipients query is NEVER treated as "zero recipients", and does NOT consume one of the parent's attempts — the parent stays undelivered and no email is sent`, async () => {
    tables.set('ai_grammar_budget_alerts', [{ month: '2026-09', threshold: 70, recipients_status: 'ready', attempts: 0, delivered_at: null, claimed_at: null }])
    tables.set('ai_grammar_budget_alert_recipients', [{ month: '2026-09', threshold: 70, email: 'a@x.test', attempts: 0, delivered_at: null }])
    forceReadError.set('ai_grammar_budget_alert_recipients', 'db down')
    await deliverPendingAlerts()
    expect(sendEmail).not.toHaveBeenCalled()
    expect(tables.get('ai_grammar_budget_alerts')?.[0].delivered_at).toBeNull()
    expect(tables.get('ai_grammar_budget_alerts')?.[0].attempts).toBe(0) // an infra failure is not an "attempt"
  })
  it('recheck finding 5: a PENDING (not yet published) alert is never touched by delivery, even with recipient rows already present — closes the interleaved init/delivery race', async () => {
    tables.set('ai_grammar_budget_alerts', [{ month: '2026-09', threshold: 70, recipients_status: 'pending', attempts: 0, delivered_at: null, claimed_at: null }])
    tables.set('ai_grammar_budget_alert_recipients', [{ month: '2026-09', threshold: 70, email: 'a@x.test', attempts: 0, delivered_at: null }])
    await deliverPendingAlerts()
    expect(sendEmail).not.toHaveBeenCalled()
    expect(tables.get('ai_grammar_budget_alerts')?.[0].delivered_at).toBeNull()
    expect(tables.get('ai_grammar_budget_alerts')?.[0].recipients_status).toBe('pending')
  })
  it('Codex recheck 2 finding 4: a parent whose OWN `attempts` counter already reached 5 (an earlier interrupted pass) is still retried while its recipient has retryable attempts left', async () => {
    tables.set('ai_grammar_budget_alerts', [{ month: '2026-09', threshold: 70, recipients_status: 'ready', attempts: 5, delivered_at: null, claimed_at: null }])
    tables.set('ai_grammar_budget_alert_recipients', [{ month: '2026-09', threshold: 70, email: 'a@x.test', attempts: 2, delivered_at: null }])
    await deliverPendingAlerts()
    // The PARENT's own attempts count never gated eligibility — only
    // recipient state does.
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(tables.get('ai_grammar_budget_alerts')?.[0].delivered_at).not.toBeNull()
  })
  it('Codex recheck 2 finding 4: the FINAL markAlertDelivered write failing ⇒ recovered on the NEXT delivery pass, not silently lost (the recipient WAS delivered, though)', async () => {
    tables.set('ai_grammar_budget_alerts', [{ month: '2026-09', threshold: 70, recipients_status: 'ready', attempts: 0, delivered_at: null, claimed_at: null }])
    tables.set('ai_grammar_budget_alert_recipients', [{ month: '2026-09', threshold: 70, email: 'a@x.test', attempts: 0, delivered_at: null }])
    forceWriteError.set('ai_grammar_budget_alerts', { field: 'delivered_at', message: 'db down' }) // targets ONLY the markAlertDelivered write — the claim/attempts writes patch different fields
    await deliverPendingAlerts()
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(tables.get('ai_grammar_budget_alert_recipients')?.[0].delivered_at).not.toBeNull() // the send + its own record DID succeed
    expect(tables.get('ai_grammar_budget_alerts')?.[0].delivered_at).toBeNull() // but the parent write failed — stays open

    // Next pass: simulate the 10-minute reclaim window elapsing (the claim
    // set by the FIRST pass above is still "fresh" by wall-clock time within
    // this test, and Codex recheck 2 finding 6d's real claim-window filter
    // would otherwise correctly refuse to re-claim it yet — same as a real
    // cron waiting for RECLAIM_AFTER_MS). The recipient is already
    // delivered (zero retryable remain), so the parent write is retried and
    // this time succeeds.
    const alert = tables.get('ai_grammar_budget_alerts')?.[0]
    if (alert) alert.claimed_at = new Date(Date.now() - 11 * 60_000).toISOString()
    await deliverPendingAlerts()
    expect(tables.get('ai_grammar_budget_alerts')?.[0].delivered_at).not.toBeNull()
  })
  describe('Codex recheck 2 finding 6d: claim-window interleaving is genuinely exercised', () => {
    it('a FRESH claim (claimed_at inside the reclaim window) blocks a second evaluator — no send, no state change', async () => {
      tables.set('ai_grammar_budget_alerts', [{ month: '2026-09', threshold: 70, recipients_status: 'ready', attempts: 0, delivered_at: null, claimed_at: new Date().toISOString() }])
      tables.set('ai_grammar_budget_alert_recipients', [{ month: '2026-09', threshold: 70, email: 'a@x.test', attempts: 0, delivered_at: null }])
      await deliverPendingAlerts()
      expect(sendEmail).not.toHaveBeenCalled()
      expect(tables.get('ai_grammar_budget_alerts')?.[0].delivered_at).toBeNull()
    })
    it('a STALE claim (older than the 10-minute reclaim window) IS re-claimed and delivery proceeds', async () => {
      tables.set('ai_grammar_budget_alerts', [{ month: '2026-09', threshold: 70, recipients_status: 'ready', attempts: 0, delivered_at: null, claimed_at: new Date(Date.now() - 15 * 60_000).toISOString() }])
      tables.set('ai_grammar_budget_alert_recipients', [{ month: '2026-09', threshold: 70, email: 'a@x.test', attempts: 0, delivered_at: null }])
      await deliverPendingAlerts()
      expect(sendEmail).toHaveBeenCalledTimes(1)
      expect(tables.get('ai_grammar_budget_alerts')?.[0].delivered_at).not.toBeNull()
    })
  })
})
