import { describe, expect, it, vi } from 'vitest'
import {
  GM_LOST_RESPONSE_SAVED, GM_NOT_STARTED, GM_OUTCOME_UNKNOWN, GM_PARKED_NEEDS_REVIEW,
  GM_WARNINGS_HELP, GM_WARNINGS_TITLE, runGmBulk, type GmResolveFn, type GmTransitionFn,
} from '@/lib/movements/bulk-runner'
import type { GmBulkRowResult } from '@/lib/movements/bulk-eligibility'
import type { BulkProgress, BulkSelection } from '@/components/admin/queue-page/bulk-selection'
import { SIGNED_OUT_BODY } from '@/lib/auth/signed-out'
import { LOGIN_NOT_ACTIVE_BODY } from '@/lib/auth/account-gate'
import type { MovementStatus } from '@/lib/movements/transitions-data'

// The same string status-transitions.ts returns for a lost database reply (that module is server-only, so
// bulk-runner keeps its own copy — this pins the two together).
import { OUTCOME_UNKNOWN_MESSAGE } from '@/lib/movements/status-transitions'

type Stored = { status: MovementStatus; label?: string }
const FILTER_SEL: BulkSelection = { mode: 'filter', filter: {}, excludedIds: [] }
const idsOf = (n: number, prefix = 'm') => Array.from({ length: n }, (_, i) => `${prefix}${String(i + 1).padStart(3, '0')}`)

/** A fake store + resolver: a row is ELIGIBLE for `acknowledge` while it is `pending`; every other status comes
 *  back as skipped with its status; an id that is not in the store comes back (ids mode) as skipped "No longer found"
 *  with a null status (like the real one). */
function harness(rows: Record<string, Stored>) {
  const store = new Map<string, Stored>(Object.entries(rows))
  const resolve = vi.fn<GmResolveFn>(async ({ selection }) => {
    const ids = selection.mode === 'ids' ? selection.ids : [...store.keys()]
    const eligible: Extract<Awaited<ReturnType<GmResolveFn>>, { ok: true }>['eligible'] = []
    const skipped: Extract<Awaited<ReturnType<GmResolveFn>>, { ok: true }>['skipped'] = []
    for (const id of ids) {
      const r = store.get(id)
      // Like the real resolver: a requested id with no row (ids mode only) is a skipped "No longer found" row, status null.
      if (!r) { if (selection.mode === 'ids') skipped.push({ id, reason: 'No longer found', status: null }); continue }
      if (r.status === 'pending') {
        eligible.push({ id, review_status: 'pending', movement_type: 'assignment_order', fromStatus: 'pending', ...(r.label ? { label: r.label } : {}) })
      } else {
        skipped.push({ id, reason: `Not available from ${r.status}.`, status: r.status, ...(r.label ? { label: r.label } : {}) })
      }
    }
    return { ok: true, matched: eligible.length + skipped.length, eligible, skipped }
  })
  return { store, resolve }
}

const okRow = (id: string): GmBulkRowResult => ({ id, ok: true })
const progressMock = () => Object.assign(vi.fn(), { preparing: vi.fn() }) as unknown as BulkProgress & {
  preparing: ReturnType<typeof vi.fn>
} & ReturnType<typeof vi.fn>

/** Every submitted id (eligible + resolver-skipped) is classified exactly once. */
function expectExactlyOnce(
  result: Extract<Awaited<ReturnType<typeof runGmBulk>>, { ok: true }>,
  submitted: string[],
  appliedIds: string[],
) {
  const all = [...appliedIds, ...(result.skipped ?? []).map((x) => x.id), ...(result.warnings ?? []).map((x) => x.id)]
  expect(new Set(all).size).toBe(all.length)
  expect(new Set(all)).toEqual(new Set(submitted))
}

describe('runGmBulk — normal path', () => {
  it('runs 60 eligible rows as 25 / 25 / 10 in order and reports progress after preparing()', async () => {
    const ids = idsOf(60)
    const h = harness(Object.fromEntries(ids.map((id) => [id, { status: 'pending' as const }])))
    const transition = vi.fn<GmTransitionFn>(async ({ ids }) => ({ ok: true, results: ids.map(okRow) }))
    const progress = progressMock()
    const r = await runGmBulk({ selection: FILTER_SEL, action: 'acknowledge', resolve: h.resolve, transition, progress })
    expect(transition.mock.calls.map(([i]) => i.ids.length)).toEqual([25, 25, 10])
    expect(transition.mock.calls.flatMap(([i]) => i.ids)).toEqual(ids)
    expect(transition.mock.calls.every(([i]) => i.toStatus === 'acknowledged')).toBe(true)
    expect(progress.preparing).toHaveBeenCalledTimes(1)
    expect(progress.mock.calls).toEqual([[25, 60], [50, 60], [60, 60]])
    // preparing() came before the first progress report
    expect(progress.preparing.mock.invocationCallOrder[0]).toBeLessThan(progress.mock.invocationCallOrder[0])
    expect(r).toEqual({ ok: true, applied: 60, touched: true })
  })

  it('a filter change mid-run does not touch the run: it finishes on the CONFIRMED selection (resolved once)', async () => {
    const ids = idsOf(60)
    const h = harness(Object.fromEntries(ids.map((id) => [id, { status: 'pending' as const }])))
    // the page's live filter, edited by the admin while chunk 1 is in flight; the run never sees it
    let liveFilter = { type: 'all' }
    const confirmed: BulkSelection = { mode: 'filter', filter: { ...liveFilter }, excludedIds: [] }
    const transition = vi.fn<GmTransitionFn>(async ({ ids }) => {
      liveFilter = { type: 'on_sick_leave' }
      return { ok: true, results: ids.map(okRow) }
    })
    const r = await runGmBulk({ selection: confirmed, action: 'acknowledge', resolve: h.resolve, transition })
    expect(liveFilter.type).toBe('on_sick_leave')
    expect(r).toEqual({ ok: true, applied: 60, touched: true })
    expect(transition.mock.calls.flatMap(([i]) => i.ids)).toEqual(ids)
    // one resolve, on the selection that was confirmed
    expect(h.resolve).toHaveBeenCalledTimes(1)
    expect(h.resolve).toHaveBeenCalledWith({ selection: { mode: 'filter', filter: { type: 'all' }, excludedIds: [] }, action: 'acknowledge' })
  })

  it('passes the reason through and uses the action target status', async () => {
    const h = harness({ a: { status: 'pending' } })
    const transition = vi.fn<GmTransitionFn>(async ({ ids }) => ({ ok: true, results: ids.map(okRow) }))
    await runGmBulk({ selection: FILTER_SEL, action: 'flag', reason: 'why', resolve: h.resolve, transition })
    expect(transition).toHaveBeenCalledWith({ ids: ['a'], toStatus: 'flagged', reason: 'why' })
  })

  it('lists resolver-skipped rows with their reason and label; none of them is sent', async () => {
    const h = harness({
      a: { status: 'pending', label: 'ALPHA' },
      b: { status: 'acknowledged', label: 'BRAVO' },
    })
    const transition = vi.fn<GmTransitionFn>(async ({ ids }) => ({ ok: true, results: ids.map(okRow) }))
    const r = await runGmBulk({ selection: FILTER_SEL, action: 'acknowledge', resolve: h.resolve, transition })
    expect(transition.mock.calls.flatMap(([i]) => i.ids)).toEqual(['a'])
    expect(r).toEqual({
      ok: true, applied: 1, touched: true,
      skipped: [{ id: 'b', reason: 'Not available from acknowledged.', label: 'BRAVO' }],
    })
  })

  it('zero eligible rows and some skipped → applied 0, nothing touched, no transition call', async () => {
    const h = harness({ b: { status: 'acknowledged' } })
    const transition = vi.fn<GmTransitionFn>()
    const r = await runGmBulk({ selection: FILTER_SEL, action: 'acknowledge', resolve: h.resolve, transition })
    expect(transition).not.toHaveBeenCalled()
    expect(r).toEqual({
      ok: true, applied: 0, touched: false,
      skipped: [{ id: 'b', reason: 'Not available from acknowledged.' }],
    })
  })

  it('a resolver error is returned as is and nothing is transitioned', async () => {
    const transition = vi.fn<GmTransitionFn>()
    const resolve = vi.fn<GmResolveFn>(async () => ({ ok: false, error: 'Too many rows (201). Refine the filter to ≤ 200.' }))
    const r = await runGmBulk({ selection: FILTER_SEL, action: 'acknowledge', resolve, transition })
    expect(r).toEqual({ ok: false, error: 'Too many rows (201). Refine the filter to ≤ 200.' })
    expect(transition).not.toHaveBeenCalled()
  })
})

describe('runGmBulk — per-row outcomes', () => {
  async function runWithRows(rows: GmBulkRowResult[], extra?: { labelFor?: (id: string) => string | undefined; hrefFor?: (id: string) => string; labels?: Record<string, string> }) {
    const h = harness(Object.fromEntries(rows.map((r) => [r.id, { status: 'pending' as const, label: extra?.labels?.[r.id] }])))
    const transition = vi.fn<GmTransitionFn>(async () => ({ ok: true, results: rows }))
    const r = await runGmBulk({
      selection: FILTER_SEL, action: 'acknowledge', resolve: h.resolve, transition,
      labelFor: extra?.labelFor, hrefFor: extra?.hrefFor,
    })
    if (!r.ok) throw new Error('expected ok')
    return r
  }

  it('skipped:true and a plain error are skipped (known not changed), with the row error', async () => {
    const r = await runWithRows([
      { id: 'a', ok: false, skipped: true, error: 'Not available from Flagged.' },
      { id: 'b', ok: false, error: 'Movement not found' },
    ])
    expect(r.applied).toBe(0)
    expect(r.warnings).toBeUndefined()
    expect(r.skipped).toEqual([
      { id: 'a', reason: 'Not available from Flagged.' },
      { id: 'b', reason: 'Movement not found' },
    ])
    expect(r.touched).toBe(false)
  })

  it('flaggedAsDuplicate → parked warning, not applied, touched', async () => {
    const r = await runWithRows([{ id: 'a', ok: true, flaggedAsDuplicate: true }])
    expect(r.applied).toBe(0)
    expect(r.warnings).toEqual([{ id: 'a', reason: GM_PARKED_NEEDS_REVIEW, href: '/dashboard/admin/deployment/guard-movement/a' }])
    expect(r.touched).toBe(true)
  })

  it('all-unknown batch: applied 0, every row a warning, touched so the caller still refreshes', async () => {
    const r = await runWithRows([
      { id: 'a', ok: false, outcomeUnknown: true, error: 'x' }, { id: 'b', ok: false, outcomeUnknown: true, error: 'x' },
    ])
    expect(r.applied).toBe(0)
    expect(r.warnings).toHaveLength(2)
    expect(r.touched).toBe(true)
  })

  it('outcomeUnknown → "Outcome unknown" warning (the database reply was lost); a plain error stays skipped', async () => {
    const r = await runWithRows([
      { id: 'a', ok: false, outcomeUnknown: true, error: OUTCOME_UNKNOWN_MESSAGE },
      { id: 'b', ok: false, error: 'Movement not found' },
    ])
    expect(r.warnings).toEqual([{ id: 'a', reason: GM_OUTCOME_UNKNOWN, href: '/dashboard/admin/deployment/guard-movement/a' }])
    expect(r.skipped).toEqual([{ id: 'b', reason: 'Movement not found' }])
    expect(r.touched).toBe(true)
  })

  it('followUp → warning with that text, not applied, touched', async () => {
    const text = "Prior state not recorded — reconcile the guard's record manually"
    const r = await runWithRows([okRow('a'), { id: 'b', ok: true, followUp: text }])
    expect(r.applied).toBe(1)
    expect(r.warnings).toEqual([{ id: 'b', reason: text, href: '/dashboard/admin/deployment/guard-movement/b' }])
    expect(r.touched).toBe(true)
  })

  it('a row missing from the transition result is an outcome-unknown warning, never silently dropped', async () => {
    const h = harness({ a: { status: 'pending' }, b: { status: 'pending' } })
    const transition = vi.fn<GmTransitionFn>(async () => ({ ok: true, results: [okRow('a')] }))
    const r = await runGmBulk({ selection: FILTER_SEL, action: 'acknowledge', resolve: h.resolve, transition })
    if (!r.ok) throw new Error('expected ok')
    expect(r.warnings?.map((w) => [w.id, w.reason])).toEqual([['b', GM_OUTCOME_UNKNOWN]])
    expectExactlyOnce(r, ['a', 'b'], ['a'])
  })

  it('every result with warnings carries GM\'s neutral heading and help (no Undo advice)', async () => {
    const r = await runWithRows([{ id: 'a', ok: false, outcomeUnknown: true, error: 'x' }])
    expect(r.warningsTitle).toBe(GM_WARNINGS_TITLE)
    expect(r.warningsHelp).toBe(GM_WARNINGS_HELP)
    expect(r.warningsHelp).not.toMatch(/undo/i)
    const clean = await runWithRows([okRow('z')])
    expect(clean.warningsTitle).toBeUndefined()
    expect(clean.warningsHelp).toBeUndefined()
  })

  it('a whole-chunk { ok:false } is skipped with its error and the next chunks still run', async () => {
    const ids = idsOf(30)
    const h = harness(Object.fromEntries(ids.map((id) => [id, { status: 'pending' as const }])))
    const transition = vi.fn<GmTransitionFn>()
      .mockResolvedValueOnce({ ok: false, error: 'Not authenticated' })
      .mockImplementationOnce(async ({ ids: c }) => ({ ok: true, results: c.map(okRow) }))
    const r = await runGmBulk({ selection: FILTER_SEL, action: 'acknowledge', resolve: h.resolve, transition })
    if (!r.ok) throw new Error('expected ok')
    expect(transition).toHaveBeenCalledTimes(2)
    expect(r.applied).toBe(5)
    expect(r.skipped).toHaveLength(25)
    expect(r.skipped!.every((s) => s.reason === 'Not authenticated')).toBe(true)
    expectExactlyOnce(r, ids, ids.slice(25))
  })
})

describe('runGmBulk — labels and links', () => {
  it('prefers labelFor, falls back to the resolver label for an off-page row (warning AND resolver-skipped row)', async () => {
    const h = harness({
      onpage: { status: 'pending', label: 'RESOLVER-ONPAGE' },
      offpage: { status: 'pending', label: 'DELA CRUZ, J.' },
      offskip: { status: 'acknowledged', label: 'SANTOS, M.' },
    })
    const transition = vi.fn<GmTransitionFn>(async () => ({
      ok: true,
      results: [
        { id: 'onpage', ok: false, outcomeUnknown: true, error: 'x' },
        { id: 'offpage', ok: false, outcomeUnknown: true, error: 'x' },
      ],
    }))
    const r = await runGmBulk({
      selection: FILTER_SEL, action: 'acknowledge', resolve: h.resolve, transition,
      labelFor: (id) => (id === 'onpage' ? 'ON PAGE (G1)' : undefined),
    })
    if (!r.ok) throw new Error('expected ok')
    const label = (xs: { id: string; label?: string }[] | undefined, id: string) => xs?.find((x) => x.id === id)?.label
    expect(label(r.warnings, 'onpage')).toBe('ON PAGE (G1)')
    expect(label(r.warnings, 'offpage')).toBe('DELA CRUZ, J.')
    expect(label(r.skipped, 'offskip')).toBe('SANTOS, M.')
  })

  it('hrefFor overrides the default link', async () => {
    const h = harness({ a: { status: 'pending' } })
    const transition = vi.fn<GmTransitionFn>(async () => ({ ok: true, results: [{ id: 'a', ok: false, outcomeUnknown: true, error: 'x' }] }))
    const r = await runGmBulk({ selection: FILTER_SEL, action: 'acknowledge', resolve: h.resolve, transition, hrefFor: (id) => `/x/${id}` })
    if (!r.ok) throw new Error('expected ok')
    expect(r.warnings![0].href).toBe('/x/a')
  })
})

describe('runGmBulk — ids selection with rows deleted by another admin', () => {
  it('a "No longer found" skipped row is reported as skipped (nothing applied is never a clean success)', async () => {
    const h = harness({ a: { status: 'pending' } })
    const transition = vi.fn<GmTransitionFn>(async ({ ids }) => ({ ok: true, results: ids.map(okRow) }))
    const r = await runGmBulk({ selection: { mode: 'ids', ids: ['a', 'gone'] }, action: 'acknowledge', resolve: h.resolve, transition })
    if (!r.ok) throw new Error('expected ok')
    expect(r.applied).toBe(1)
    expect(r.skipped).toEqual([{ id: 'gone', reason: 'No longer found' }])
  })

  it('the lost-response reconcile reads a "No longer found" row as missing → Outcome unknown, never "not changed"', async () => {
    const h = harness({ a: { status: 'pending' }, b: { status: 'pending' } })
    const transition = vi.fn<GmTransitionFn>(async () => { h.store.delete('b'); throw new Error('network') })
    const r = await runGmBulk({ selection: { mode: 'ids', ids: ['a', 'b'] }, action: 'acknowledge', resolve: h.resolve, transition })
    if (!r.ok) throw new Error('expected ok')
    // the reconcile re-read returned b as skipped 'No longer found' (status null): classified Outcome unknown
    expect(r.warnings!.find((w) => w.id === 'b')?.reason).toBe(GM_OUTCOME_UNKNOWN)
    expect(r.skipped ?? []).toEqual([])
  })
})

describe('runGmBulk — a chunk call that rejects (P4 / R2)', () => {
  const ids = idsOf(60)
  const labels = Object.fromEntries(ids.map((id) => [id, `GUARD ${id}`]))
  function setup(onChunk2: (h: ReturnType<typeof harness>, chunk: string[]) => Promise<never> | void | Promise<void>) {
    const h = harness(Object.fromEntries(ids.map((id) => [id, { status: 'pending' as const, label: labels[id] }])))
    let call = 0
    const transition = vi.fn<GmTransitionFn>(async ({ ids: chunk }) => {
      call++
      if (call === 2) { await onChunk2(h, chunk); throw new Error('network') }
      for (const id of chunk) h.store.get(id)!.status = 'acknowledged'
      return { ok: true, results: chunk.map(okRow) }
    })
    return { h, transition }
  }
  const chunk2 = ids.slice(25, 50)
  const chunk3 = ids.slice(50)

  it('commit THEN reject: reconciles once with an ids-mode read; rows now in the target status → "response was lost"; later chunks not started', async () => {
    const { h, transition } = setup(async (hh, chunk) => { for (const id of chunk) hh.store.get(id)!.status = 'acknowledged' })
    const r = await runGmBulk({ selection: FILTER_SEL, action: 'acknowledge', resolve: h.resolve, transition })
    if (!r.ok) throw new Error('expected ok')
    // resolve: the first (filter) read + exactly one reconcile read of chunk 2's ids
    expect(h.resolve).toHaveBeenCalledTimes(2)
    expect(h.resolve.mock.calls[1][0]).toEqual({ selection: { mode: 'ids', ids: chunk2 }, action: 'acknowledge' })
    expect(transition).toHaveBeenCalledTimes(2)   // chunk 3 never sent
    expect(r.applied).toBe(25)
    expect(r.warnings).toHaveLength(25)
    expect(r.warnings!.every((w) => w.reason === GM_LOST_RESPONSE_SAVED && w.href?.endsWith(`/${w.id}`))).toBe(true)
    expect(r.warnings!.map((w) => w.id)).toEqual(chunk2)
    expect(r.skipped).toHaveLength(10)
    expect(r.skipped!.every((s) => s.reason === GM_NOT_STARTED)).toBe(true)
    expect(r.skipped!.map((s) => s.id)).toEqual(chunk3)
    expect(r.touched).toBe(true)
    expectExactlyOnce(r, ids, ids.slice(0, 25))
  })

  it('commit AFTER the reconcile read: rows still look unchanged but are "Outcome unknown" warnings, NEVER skipped', async () => {
    const { h, transition } = setup(async () => {})
    // the fake commits chunk 2 only once the reconcile read has happened (the rejected request was still running)
    const baseResolve = h.resolve.getMockImplementation()!
    let reconciled = false
    h.resolve.mockImplementation(async (i) => {
      const out = await baseResolve(i)
      if (i.selection.mode === 'ids' && !reconciled) {
        reconciled = true
        for (const id of i.selection.ids) h.store.get(id)!.status = 'acknowledged'
      }
      return out
    })
    const r = await runGmBulk({ selection: FILTER_SEL, action: 'acknowledge', resolve: h.resolve, transition })
    if (!r.ok) throw new Error('expected ok')
    const w2 = r.warnings!.filter((w) => chunk2.includes(w.id))
    expect(w2).toHaveLength(25)
    expect(w2.every((w) => w.reason === GM_OUTCOME_UNKNOWN && !!w.href)).toBe(true)
    expect((r.skipped ?? []).some((s) => chunk2.includes(s.id))).toBe(false)
    expectExactlyOnce(r, ids, ids.slice(0, 25))
  })

  it('reconcile sees needs_review → parked warning; missing or any other status (cancelled) → Outcome unknown', async () => {
    const { h, transition } = setup(async (hh, chunk) => {
      hh.store.get(chunk[0])!.status = 'needs_review'
      hh.store.get(chunk[1])!.status = 'cancelled'
      hh.store.delete(chunk[2])
      for (const id of chunk.slice(3)) hh.store.get(id)!.status = 'acknowledged'
    })
    const r = await runGmBulk({ selection: FILTER_SEL, action: 'acknowledge', resolve: h.resolve, transition })
    if (!r.ok) throw new Error('expected ok')
    const reason = (id: string) => r.warnings!.find((w) => w.id === id)?.reason
    expect(reason(chunk2[0])).toBe(GM_PARKED_NEEDS_REVIEW)
    expect(reason(chunk2[1])).toBe(GM_OUTCOME_UNKNOWN)
    expect(reason(chunk2[2])).toBe(GM_OUTCOME_UNKNOWN)
    expect(reason(chunk2[3])).toBe(GM_LOST_RESPONSE_SAVED)
    expectExactlyOnce(r, ids, ids.slice(0, 25))
  })

  it('Cancel from needs_review: reject, re-read still needs_review (its ORIGINAL status) → Outcome unknown, never "Parked"', async () => {
    const row = { id: 'n1', review_status: 'needs_review' as const, movement_type: 'assignment_order', fromStatus: 'needs_review' as const }
    const resolve = vi.fn<GmResolveFn>(async () => ({ ok: true, matched: 1, eligible: [row], skipped: [] }))
    const transition = vi.fn<GmTransitionFn>(async () => { throw new Error('network') })
    const r = await runGmBulk({ selection: FILTER_SEL, action: 'cancel', reason: 'dup', resolve, transition })
    if (!r.ok) throw new Error('expected ok')
    expect(r.warnings).toEqual([{ id: 'n1', reason: GM_OUTCOME_UNKNOWN, href: '/dashboard/admin/deployment/guard-movement/n1' }])
    expect(r.touched).toBe(true)
  })

  it('a rejected chunk call is reported with rejected: true (the caller must refresh through the safe-refresh probe)', async () => {
    const { h, transition } = setup(async () => {})
    const r = await runGmBulk({ selection: FILTER_SEL, action: 'acknowledge', resolve: h.resolve, transition })
    if (!r.ok) throw new Error('expected ok')
    expect(r.rejected).toBe(true)
    expect(r.touched).toBe(true)
  })

  it('no chunk call rejected → no rejected flag, even when rows are skipped or warned', async () => {
    const h = harness({ a: { status: 'pending' }, b: { status: 'flagged' } })
    const transition = vi.fn<GmTransitionFn>(async ({ ids: chunk }) => ({ ok: true, results: chunk.map((id) => ({ id, ok: false, outcomeUnknown: true, error: 'x' })) }))
    const r = await runGmBulk({ selection: FILTER_SEL, action: 'acknowledge', resolve: h.resolve, transition })
    if (!r.ok) throw new Error('expected ok')
    expect(r.warnings).toHaveLength(1)
    expect(r.rejected).toBeUndefined()
  })

  it('a signed-out chunk rejection: signedOut is set, no reconcile re-read, that chunk and the rest are known not started', async () => {
    const { h, transition } = setup(async () => { throw new Error(SIGNED_OUT_BODY) })
    const r = await runGmBulk({ selection: FILTER_SEL, action: 'acknowledge', resolve: h.resolve, transition })
    if (!r.ok) throw new Error('expected ok')
    expect(r.signedOut).toBe(true)
    expect(h.resolve).toHaveBeenCalledTimes(1)   // the first (filter) read only: no reconcile
    expect(transition).toHaveBeenCalledTimes(2)  // chunk 3 never sent
    expect(r.applied).toBe(25)
    expect(r.warnings).toBeUndefined()
    expect(r.rejected).toBeUndefined()
    expect(r.skipped!.every((s) => s.reason === GM_NOT_STARTED)).toBe(true)
    expect(r.skipped!.map((s) => s.id)).toEqual([...chunk2, ...chunk3])
    expectExactlyOnce(r, ids, ids.slice(0, 25))
  })

  it('a login-gate chunk rejection (#724): gated names it, never signedOut, and no reconcile re-read', async () => {
    const { h, transition } = setup(async () => { throw new Error(LOGIN_NOT_ACTIVE_BODY) })
    const r = await runGmBulk({ selection: FILTER_SEL, action: 'acknowledge', resolve: h.resolve, transition })
    if (!r.ok) throw new Error('expected ok')
    expect(r.gated).toBe(LOGIN_NOT_ACTIVE_BODY)
    expect(r.signedOut).toBeUndefined()
    expect(h.resolve).toHaveBeenCalledTimes(1)
    expect(r.rejected).toBeUndefined()
    expect(r.skipped!.map((s) => s.id)).toEqual([...chunk2, ...chunk3])
  })

  it('a non-signed-out rejection carries no signedOut flag', async () => {
    const { h, transition } = setup(async () => {})
    const r = await runGmBulk({ selection: FILTER_SEL, action: 'acknowledge', resolve: h.resolve, transition })
    if (!r.ok) throw new Error('expected ok')
    expect(r.signedOut).toBeUndefined()
  })

  it('reject AND the reconcile read rejects → every chunk row is Outcome unknown', async () => {
    const { h, transition } = setup(async () => {})
    const baseResolve = h.resolve.getMockImplementation()!
    h.resolve.mockImplementation(async (i) => {
      if (i.selection.mode === 'ids') throw new Error('read failed')
      return baseResolve(i)
    })
    const r = await runGmBulk({ selection: FILTER_SEL, action: 'acknowledge', resolve: h.resolve, transition })
    if (!r.ok) throw new Error('expected ok')
    expect(r.warnings).toHaveLength(25)
    expect(r.warnings!.every((w) => w.reason === GM_OUTCOME_UNKNOWN)).toBe(true)
    expect(r.touched).toBe(true)
    expectExactlyOnce(r, ids, ids.slice(0, 25))
  })

  it('reject AND the reconcile read returns ok:false → every chunk row is Outcome unknown', async () => {
    const { h, transition } = setup(async () => {})
    const baseResolve = h.resolve.getMockImplementation()!
    h.resolve.mockImplementation(async (i) => (i.selection.mode === 'ids' ? { ok: false as const, error: 'Could not read the movements. Try again.' } : baseResolve(i)))
    const r = await runGmBulk({ selection: FILTER_SEL, action: 'acknowledge', resolve: h.resolve, transition })
    if (!r.ok) throw new Error('expected ok')
    expect(r.warnings).toHaveLength(25)
    expect(r.warnings!.every((w) => w.reason === GM_OUTCOME_UNKNOWN)).toBe(true)
    expectExactlyOnce(r, ids, ids.slice(0, 25))
  })

  it('an off-page row in a lost-response chunk gets the resolver label, not a bare uuid', async () => {
    const { h, transition } = setup(async (hh, chunk) => { for (const id of chunk) hh.store.get(id)!.status = 'acknowledged' })
    const r = await runGmBulk({ selection: FILTER_SEL, action: 'acknowledge', resolve: h.resolve, transition })
    if (!r.ok) throw new Error('expected ok')
    expect(r.warnings!.every((w) => w.label === `GUARD ${w.id}`)).toBe(true)
    expect(r.skipped!.every((s) => s.label === `GUARD ${s.id}`)).toBe(true)
  })

  it('reject on the FIRST chunk: nothing applied, remaining chunks not started, still touched', async () => {
    const h = harness(Object.fromEntries(ids.map((id) => [id, { status: 'pending' as const }])))
    const transition = vi.fn<GmTransitionFn>(async () => { throw new Error('deploy') })
    const r = await runGmBulk({ selection: FILTER_SEL, action: 'acknowledge', resolve: h.resolve, transition })
    if (!r.ok) throw new Error('expected ok')
    expect(r.applied).toBe(0)
    expect(r.warnings).toHaveLength(25)
    expect(r.skipped).toHaveLength(35)
    expect(r.touched).toBe(true)
    expectExactlyOnce(r, ids, [])
  })
})

describe('runGmBulk — the shared copy is pinned', () => {
  it('GM_OUTCOME_UNKNOWN equals the string status-transitions returns for a lost database reply', () => {
    expect(GM_OUTCOME_UNKNOWN).toBe(OUTCOME_UNKNOWN_MESSAGE)
  })
  it('exact copy strings', () => {
    expect(GM_NOT_STARTED).toBe('Not started — the run stopped early. Re-run to continue.')
    expect(GM_LOST_RESPONSE_SAVED).toBe("Saved, but the response was lost — open the movement to check the guard's record")
    expect(GM_PARKED_NEEDS_REVIEW).toBe('Parked in Needs review (possible duplicate) — open the movement to check')
    expect(GM_WARNINGS_TITLE).toBe('Check these movements')
    expect(GM_WARNINGS_HELP).toBe('Each movement below was saved but not finished, was parked for review, or the reply was lost before we could confirm what happened. Open each one to see its current state and finish it there.')
  })
})

describe('runGmBulk: a closed-store skip (#1778)', () => {
  it('lands in skipped (not applied, not a warning) with a link to the movement, counts exactly once', async () => {
    const h = harness({ m001: { status: 'pending' }, m002: { status: 'pending' } })
    const transition = vi.fn<GmTransitionFn>(async () => ({
      ok: true,
      results: [okRow('m001'), { id: 'm002', ok: false, skipped: true, storeClosed: true, error: 'Needs your decision.' }],
    }))
    const r = await runGmBulk({ selection: FILTER_SEL, action: 'acknowledge', resolve: h.resolve, transition })
    if (!r.ok) throw new Error('unexpected')
    expect(r.applied).toBe(1)
    expect(r.skipped).toEqual([{ id: 'm002', reason: 'Needs your decision.', href: '/dashboard/admin/deployment/guard-movement/m002' }])
    expect(r.warnings).toBeUndefined()
    expectExactlyOnce(r, ['m001', 'm002'], ['m001'])
  })
})

describe('runGmBulk — closed-store refusals', () => {
  it('lists a refused row under skipped with its sentence and a link to the movement; other skips carry no link', async () => {
    const h = harness({ a: { status: 'pending', label: 'Juan (G-1)' }, b: { status: 'pending' } })
    const sentence = 'Juan would go back to Old Store, which closed on Oct 1, 2026. This one needs your decision: use its row menu.'
    const transition = vi.fn<GmTransitionFn>(async ({ ids }) => ({
      ok: true,
      results: ids.map((id): GmBulkRowResult => id === 'a'
        ? { id, ok: false, skipped: true, storeClosed: true, error: sentence }
        : { id, ok: false, skipped: true, error: 'Not changed' }),
    }))
    const r = await runGmBulk({ selection: FILTER_SEL, action: 'acknowledge', resolve: h.resolve, transition })
    if (!r.ok) throw new Error('expected ok')
    const a = r.skipped?.find((x) => x.id === 'a')
    expect(a).toMatchObject({ reason: sentence, label: 'Juan (G-1)', href: '/dashboard/admin/deployment/guard-movement/a' })
    expect(r.skipped?.find((x) => x.id === 'b')?.href).toBeUndefined()
  })
})
