import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { DOC201_DOC_KEYS } from '@/lib/doc201/types'
import { unrecordedColumns } from '@/lib/doc201/freshness'
import { makeFakeAdmin, hasCall, callArgs, type Call, type Handler, type RpcHandler } from './fake-admin'

const mocks = vi.hoisted(() => ({
  admin: { current: null as any },
  block: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireAdminSectionEdit: vi.fn(async () => ({ ok: true, access: { userId: 'u1' } })),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  withRateLimit: (_name: unknown, fn: (user: unknown, ...a: any[]) => unknown) => (...a: any[]) => fn({ id: 'u1' }, ...a),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => mocks.admin.current, createAdminClientAs: () => mocks.admin.current }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(async () => {}) }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: vi.fn(async () => {}) }))
vi.mock('../unfinished', async (orig) => ({ ...(await orig<typeof import('../unfinished')>()), unfinishedImportBlock: mocks.block }))

import { commitDoc201Import } from '../actions'

const NOW = new Date('2026-10-30T12:00:00.000Z')
const TYPE_IDS = Object.fromEntries(DOC201_DOC_KEYS.map((k) => [k, `t-${k}`]))
const STILL_SAVING = /^This import is still saving \(started .+\)\. Wait a few minutes, then reload the page\.$/
const APPLY = 'doc201_apply_import_writes'
const MARK = 'doc201_mark_tracker_dates'
const CLAIM_LOST = { error: 'Another save took over this import. Reload the page to see where it stands.', unfinishedBlock: true }
const RETRY = (what: string) => ({ error: `${what} The import was not committed; you can retry.` })

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  mocks.block.mockClear()
  mocks.block.mockResolvedValue(null)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'info').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

const isBatchTable = (t: string) => t === 'doc201_import_batches'
const updateArg = (calls: Call[]) => (callArgs(calls, 'update') as any[] | undefined)?.[0] as Record<string, unknown> | undefined
const isClaim = (t: string, calls: Call[]) => isBatchTable(t) && !!updateArg(calls) && 'commit_started_at' in updateArg(calls)! && updateArg(calls)!.commit_started_at !== null
const isRelease = (t: string, calls: Call[]) => isBatchTable(t) && hasCall(calls, 'update') && updateArg(calls)?.commit_started_at === null
const isFlip = (t: string, calls: Call[]) => isBatchTable(t) && updateArg(calls)?.status === 'committed'
const isStage = (t: string, calls: Call[]) => isBatchTable(t) && !!updateArg(calls) && !!updateArg(calls)!.commit_plan
const eqValue = (calls: Call[], col: string) => calls.find(([m, a]) => m === 'eq' && a[0] === col)?.[1][1]

type ModelEvent = { employee_id: string; document_type_id: string; kind: string; old_expiry: string | null; new_expiry: string | null }

/** What the database holds, as far as the apply function is concerned. */
interface Model {
  /** `${employeeId}:${typeId}` → expiry (null = a row with no expiry). Absent = no row. */
  records: Map<string, string | null>
  /** employeeId → licence expiry. */
  licences: Map<string, string | null>
  events: ModelEvent[]
  confirmed: string[]
  /** Submissions that are not pending (rejected): the function leaves them alone. A reopen takes the id out again. */
  rejected: Set<string>
  /** The batch row the function's fence reads. */
  fence: { status: 'preview' | 'committed'; claimedAt: string | null; plan: boolean }
}

interface World {
  batch: Record<string, unknown>
  /** What the claim UPDATE returns: the claimed row (default = batch) or null (lost). */
  claim?: Record<string, unknown> | null
  /** What the fenced final flip returns (default: derived from the fence). */
  flipRows?: { id: string } | null
  /** Re-read after a lost claim. */
  reread?: Record<string, unknown> | null
  claimError?: unknown
  /** Committed batches the supersession read (imported_at > created_at) returns. */
  committed?: unknown[]
  committedError?: unknown
  /** The employees table the match phase reads (default: none). */
  employees?: Array<{ id: string; guard_code: string | null; full_name: string | null; status: string | null; license_expiry_date: string | null }>
  /** Rows present before the commit, over the default (update writes hold their prevExpiry). */
  records?: Record<string, string | null>
  licences?: Record<string, string | null>
  /** Serve the model's CURRENT records / licences to the post-write re-read of earlier dates. */
  liveReads?: boolean
  /** An error for that re-read of the records table. */
  liveReadError?: unknown
  /** An error (or `'throw'` = dropped connection) for the rpc call with this index. */
  rpcFail?: (index: number, args: any) => { error: unknown } | 'throw' | undefined
  /** Runs just before / after the rpc call with this index is handled. */
  beforeRpc?: (index: number, model: Model) => void
  afterRpc?: (index: number, model: Model) => void
  /** markersSkipped the function reports for every confirmation call (a marked record another transaction held at the clear). */
  markersSkippedPerConfirm?: number | ((index: number) => number)
  /** The submission ids the function names in skippedMarkerIds for a call that reports skipped markers (default: that call's own confirm / clear ids). */
  skippedMarkerIdsPerCall?: (index: number, p: any) => string[]
  /** Leave skippedMarkerIds out of the result (the shape of a function that predates it). */
  omitSkippedMarkerIds?: boolean
  /** Runs when the plan is about to be staged (e.g. a takeover landing first). */
  beforeStage?: (model: Model) => void
  /** Rows of doc201_tracker_dates, or the error reading them. */
  tracker?: unknown[]
  trackerError?: unknown
  /** An error reading doc201_renewal_submissions. */
  renewalError?: unknown
  /** An error for every read of the named table. */
  tableErrors?: Record<string, unknown>
  /** An error for doc201_mark_tracker_dates. */
  markError?: unknown
  /** document_types.id per record key (default: TYPE_IDS). */
  typeIds?: Record<string, string>
  /** What the expired-total count after the save answers (default: 0); may throw. */
  expiredCount?: () => { count?: number; error?: unknown }
  /** The final status update throws. */
  flipThrows?: boolean
}

/** The apply function, as far as these tests need it: the same fence, the same
 *  conditional writes and the same "event with its write, once per key". */
function applyModel(model: Model, p: any) {
  const f = model.fence
  if (f.status !== 'preview') return { error: { code: 'P0001', message: 'doc201_batch_committed' } }
  if (!f.plan || f.claimedAt !== p.claimedAt) return { error: { code: 'P0001', message: 'doc201_claim_lost' } }
  const out = { applied: 0, already: 0, skipped: 0, missing: 0, eventsInserted: 0, confirmed: 0 }
  const addEvent = (employeeId: string, documentTypeId: string, e: { kind: string; oldExpiry: string | null; newExpiry: string | null } | undefined) => {
    if (!e) return
    if (model.events.some((x) => x.employee_id === employeeId && x.document_type_id === documentTypeId)) return
    model.events.push({ employee_id: employeeId, document_type_id: documentTypeId, kind: e.kind, old_expiry: e.oldExpiry, new_expiry: e.newExpiry })
    out.eventsInserted++
  }
  const conditional = (store: Map<string, string | null>, key: string, w: any): 'applied' | 'already' | 'skipped' | 'missing' => {
    if (w.prevExpiry === undefined) { // legacy plan: unconditional
      if (!store.has(key)) return 'missing'
      store.set(key, w.expiry)
      return 'applied'
    }
    if (!store.has(key)) return 'skipped'
    const cur = store.get(key)
    if (cur === w.expiry) return 'already'
    if (cur === w.prevExpiry) { store.set(key, w.expiry); return 'applied' }
    return 'skipped'
  }
  for (const w of p.recordWrites ?? []) {
    const key = `${w.employeeId}:${w.documentTypeId}`
    let res: 'applied' | 'already' | 'skipped' | 'missing'
    if (w.op === 'insert') {
      if (!model.records.has(key)) { model.records.set(key, w.expiry); res = 'applied' }
      else res = model.records.get(key) === w.expiry ? 'already' : 'skipped'
    } else res = conditional(model.records, key, w)
    out[res]++
    // legacy updates write their event even when no row matched (as before)
    if (res === 'applied' || res === 'already' || (res === 'missing' && w.prevExpiry === undefined)) addEvent(w.employeeId, w.documentTypeId, w.event)
  }
  for (const w of p.licenseWrites ?? []) {
    const res = conditional(model.licences, w.employeeId, w)
    out[res]++
    if (res === 'applied' || res === 'already') addEvent(w.employeeId, w.event?.documentTypeId ?? p.lescTypeId, w.event)
  }
  for (const e of p.events ?? []) addEvent(e.employeeId, e.documentTypeId, e)
  for (const id of p.confirmSubmissionIds ?? []) {
    if (model.rejected.has(id)) continue
    model.confirmed.push(id)
    out.confirmed++
  }
  // like the function: the ids of this call that stand confirmed_by_import (this call's or an earlier one's)
  const confirmedIds = (p.confirmSubmissionIds ?? []).filter((id: string) => model.confirmed.includes(id))
  return { data: { ...out, confirmedIds } }
}

function world(w: World) {
  const planOf = (row: Record<string, unknown> | null | undefined) => (row?.commit_plan ?? null) as any
  const model: Model = {
    records: new Map(), licences: new Map(), events: [], confirmed: [], rejected: new Set(),
    fence: { status: 'preview', claimedAt: null, plan: !!planOf(w.batch) },
  }
  const plan = planOf(w.claim ?? w.batch)
  for (const r of plan?.recordWrites ?? []) {
    if (r.op === 'update') model.records.set(`${r.employeeId}:${r.documentTypeId}`, r.prevExpiry === undefined ? 'legacy-old' : r.prevExpiry)
  }
  for (const l of plan?.licenseWrites ?? []) model.licences.set(l.employeeId, l.prevExpiry === undefined ? 'legacy-old' : l.prevExpiry)
  for (const [k, v] of Object.entries(w.records ?? {})) model.records.set(k, v)
  for (const [k, v] of Object.entries(w.licences ?? {})) model.licences.set(k, v)

  const handler: Handler = (table, calls) => {
    if (table === 'doc201_tracker_dates') return w.trackerError ? { error: w.trackerError } : { data: w.tracker ?? [] }
    if (table === 'doc201_renewal_submissions' && w.renewalError) return { error: w.renewalError }
    if (w.tableErrors?.[table]) return { error: w.tableErrors[table] }
    if (isBatchTable(table)) {
      if (hasCall(calls, 'gt')) return w.committedError ? { error: w.committedError } : { data: w.committed ?? [] }
      if (isClaim(table, calls)) {
        if (w.claimError) return { error: w.claimError }
        const row = w.claim === undefined ? w.batch : w.claim
        if (row) { model.fence.claimedAt = String(updateArg(calls)!.commit_started_at); model.fence.plan = !!planOf(row) }
        return { data: row }
      }
      if (isFlip(table, calls)) {
        if (w.flipThrows) throw new Error('boom')
        const ok = model.fence.status === 'preview' && model.fence.plan
          && model.fence.claimedAt === eqValue(calls, 'commit_started_at')
          && calls.some(([m, a]) => m === 'not' && a[0] === 'commit_plan' && a[1] === 'is' && a[2] === null)
        if (w.flipRows !== undefined) return { data: w.flipRows }
        if (ok) model.fence.status = 'committed'
        return { data: ok ? { id: 'b1' } : null }
      }
      if (isStage(table, calls)) {
        w.beforeStage?.(model)
        const ok = model.fence.status === 'preview' && !model.fence.plan
          && model.fence.claimedAt === eqValue(calls, 'commit_started_at')
          && calls.some(([m, a]) => m === 'is' && a[0] === 'commit_plan' && a[1] === null)
        if (ok) model.fence.plan = true
        return { data: ok ? { id: 'b1' } : null }
      }
      if (isRelease(table, calls) || hasCall(calls, 'update')) return {}
      // the first read is the light status read; the post-claim re-read has no id
      if (String(callArgs(calls, 'select')?.[0]) === 'id, status') return { data: w.batch }
      // history reads (committed summaries, previous import date) carry an order
      if (hasCall(calls, 'order')) return { data: [] }
      return { data: w.reread === undefined ? w.batch : w.reread }
    }
    if (table === 'document_types') {
      if (hasCall(calls, 'in')) return { data: DOC201_DOC_KEYS.map((k) => ({ id: (w.typeIds ?? TYPE_IDS)[k], key: k, reminder_days: [60, 30, 7] })) }
      return { data: { id: 't-lesc' } }
    }
    if (w.liveReads && table === 'employee_document_records' && callArgs(calls, 'select')?.[0] === 'employee_id, document_type_id, expiry_date') {
      if (w.liveReadError) return { error: w.liveReadError }
      const ids = new Set(((calls.find(([m, a]) => m === 'in' && a[0] === 'employee_id')?.[1] as any[])?.[1] ?? []) as string[])
      return { data: [...model.records].map(([k, v]) => ({ employee_id: k.split(':')[0], document_type_id: k.split(':')[1], expiry_date: v })).filter((r) => ids.has(r.employee_id)) }
    }
    if (w.liveReads && table === 'employees' && callArgs(calls, 'select')?.[0] === 'id, license_expiry_date') {
      const ids = new Set(((calls.find(([m, a]) => m === 'in' && a[0] === 'id')?.[1] as any[])?.[1] ?? []) as string[])
      return { data: [...model.licences].map(([id, v]) => ({ id, license_expiry_date: v })).filter((r) => ids.has(r.id)) }
    }
    if (table === 'employees' && w.employees) return { data: w.employees }
    if (table === 'employee_document_records') return w.expiredCount ? w.expiredCount() : { count: 0 }
    return { data: [] }
  }
  const rpcHandler: RpcHandler = (fn, args, index) => {
    // before the flip: the fence still reads preview when the dates are marked
    if (fn === MARK) return w.markError ? { error: w.markError } : { data: model.fence.status === 'preview' ? 1 : -1 }
    if (fn !== APPLY) return { error: { code: '42883' } }
    w.beforeRpc?.(index, model)
    const fail = w.rpcFail?.(index, args)
    if (fail === 'throw') throw new Error('connection dropped')
    const res: any = fail ?? applyModel(model, args.p)
    if (res.data && w.markersSkippedPerConfirm && (args.p.confirmSubmissionIds?.length || args.p.clearMarkerSubmissionIds?.length)) {
      res.data.markersSkipped = typeof w.markersSkippedPerConfirm === 'function' ? w.markersSkippedPerConfirm(index) : w.markersSkippedPerConfirm
      if (res.data.markersSkipped > 0 && !w.omitSkippedMarkerIds) {
        res.data.skippedMarkerIds = w.skippedMarkerIdsPerCall?.(index, args.p) ?? [...(args.p.confirmSubmissionIds ?? []), ...(args.p.clearMarkerSubmissionIds ?? [])]
      }
    }
    w.afterRpc?.(index, model)
    return res
  }
  const fake = makeFakeAdmin(handler, rpcHandler)
  mocks.admin.current = fake.admin
  return { ...fake, model }
}

const stuckBatch = (plan: Record<string, unknown> | null) => ({
  id: 'b1', status: 'preview', file_date: '2026-10-20', created_at: '2026-10-28T01:00:00.000Z', source_filename: 'f.xls',
  parsed_payload: { rows: [], fileDate: '2026-10-27' }, commit_plan: plan,
})
const basePlan = (over: Record<string, unknown>) => ({
  recordWrites: [], licenseWrites: [], events: [], confirmedSubmissionIds: [], renewalConflicts: [],
  diffStats: { recordsCreated: 0, recordsUpdated: 1, renewed: 0, newlyExpired: 0, wentBlank: 0, renewalConflicts: 0 },
  ...over,
})

type Chains = Array<{ table: string; calls: Call[] }>
const claimCalls = (chains: Chains) => chains.filter((c) => isClaim(c.table, c.calls))
const writeChains = (chains: Chains) =>
  chains.filter((c) => !isClaim(c.table, c.calls) && (hasCall(c.calls, 'update') || hasCall(c.calls, 'upsert') || hasCall(c.calls, 'insert') || hasCall(c.calls, 'delete')))
/** F4: the commit writes records, licences and events only through the function. */
const directWrites = (chains: Chains) => chains.filter((c) =>
  ['employee_document_events', 'employee_document_records', 'employees', 'doc201_renewal_submissions'].includes(c.table)
  && ['update', 'upsert', 'insert', 'delete'].some((m) => hasCall(c.calls, m)))

describe('commit claim (lease)', () => {
  it('claims with one guarded update: preview only, no live claim, stamped now', async () => {
    const { chains } = world({ batch: stuckBatch(basePlan({})) })
    await commitDoc201Import({ importId: 'b1' })
    const [claim] = claimCalls(chains)
    expect(claim).toBeDefined()
    expect((callArgs(claim.calls, 'update') as any[])[0]).toEqual({ commit_started_at: NOW.toISOString() })
    expect(claim.calls).toContainEqual(['eq', ['status', 'preview']])
    // the claim is the first write: before the guard, plan staging and every other write
    const firstWrite = chains.find((c) => hasCall(c.calls, 'update') || hasCall(c.calls, 'upsert'))!
    expect(firstWrite).toBe(claim)
    // reclaimable when never claimed OR the claim is older than the 10 minute lease
    const staleBefore = new Date(NOW.getTime() - 10 * 60_000).toISOString()
    expect(callArgs(claim.calls, 'or')).toEqual([`commit_started_at.is.null,commit_started_at.lt.${staleBefore}`])
  })

  it('a second concurrent claim is refused with the still-saving text and writes nothing', async () => {
    const started = new Date(NOW.getTime() - 2 * 60_000).toISOString()
    const { chains, rpcCalls } = world({ batch: stuckBatch(basePlan({})), claim: null, reread: { status: 'preview', commit_started_at: started } })
    const res = await commitDoc201Import({ importId: 'b1' })
    expect(res).toEqual({ error: expect.stringMatching(STILL_SAVING), unfinishedBlock: true })
    expect((res as { error: string }).error).toContain('Oct 30, 2026, 7:58 PM')
    // the only write attempted was the (lost) claim itself; no release, no plan, no record write
    expect(writeChains(chains)).toEqual([])
    expect(rpcCalls).toEqual([])
    expect(claimCalls(chains)).toHaveLength(1)
    expect(chains.some((c) => c.table === 'employee_document_records' || c.table === 'employees' || c.table === 'employee_document_events')).toBe(false)
    expect(mocks.block).not.toHaveBeenCalled()
  })

  it('a lost claim on a batch that has since committed says so', async () => {
    world({ batch: stuckBatch(basePlan({})), claim: null, reread: { status: 'committed', commit_started_at: NOW.toISOString() } })
    expect(await commitDoc201Import({ importId: 'b1' })).toEqual({ error: 'This import was already committed.' })
  })

  it('a stale claim (older than the lease) is simply re-claimed: the guarded update wins and the commit runs', async () => {
    // The row still carries the dead attempt's old stamp; the guard in the UPDATE
    // (asserted above) lets the new claim through, and the commit goes on to flip.
    const { chains } = world({ batch: stuckBatch(basePlan({})) })
    const res = await commitDoc201Import({ importId: 'b1' })
    expect(res).toMatchObject({ ok: true })
    expect(chains.some((c) => isFlip(c.table, c.calls))).toBe(true)
    // success keeps the stamp as history: no release
    expect(chains.some((c) => isRelease(c.table, c.calls))).toBe(false)
  })

  it('releases the claim (only its own stamp) when a write fails', async () => {
    const { chains } = world({
      batch: stuckBatch(basePlan({ recordWrites: [ins('e1')] })),
      rpcFail: () => ({ error: { code: 'XX', message: 'secret detail' } }),
    })
    const res = await commitDoc201Import({ importId: 'b1' })
    expect(res).toEqual(RETRY('Failed to save the changes.'))
    const release = chains.find((c) => isRelease(c.table, c.calls))!
    expect(release).toBeDefined()
    expect(release.calls).toContainEqual(['eq', ['id', 'b1']])
    expect(release.calls).toContainEqual(['eq', ['commit_started_at', NOW.toISOString()]])
  })

  it('releases the claim when the guard refuses (first attempt)', async () => {
    const { chains } = world({ batch: stuckBatch(null) })
    mocks.block.mockResolvedValueOnce('An earlier import (old.xls) stopped halfway. Finish it first (the Finish import button on this page), then upload this file again.')
    const res = await commitDoc201Import({ importId: 'b1' })
    expect(res).toMatchObject({ unfinishedBlock: true })
    expect(chains.some((c) => isRelease(c.table, c.calls))).toBe(true)
  })

  it('a failed check carries no refresh flag', async () => {
    world({ batch: stuckBatch(null) })
    mocks.block.mockResolvedValueOnce('Could not check for an unfinished import. Nothing has been saved — please try again.')
    expect(await commitDoc201Import({ importId: 'b1' })).toEqual({ error: 'Could not check for an unfinished import. Nothing has been saved — please try again.' })
  })

  // Failure caught: the renewal read fails, no approval is known, and Confirm writes older file dates over approved ones.
  it('a failed renewal read on the first attempt stages nothing, writes nothing and releases the claim', async () => {
    const { chains, rpcCalls } = world({ batch: stuckBatch(null), renewalError: { message: 'down' } })
    expect(await commitDoc201Import({ importId: 'b1' })).toEqual({ error: expect.stringContaining('Nothing has been saved') })
    expect(chains.some((c) => isStage(c.table, c.calls))).toBe(false)
    expect(rpcCalls).toEqual([])
    expect(chains.some((c) => isRelease(c.table, c.calls))).toBe(true)
  })

  // Failure caught (#818): the records read fails, every paper on file looks new, and Confirm stages that as the plan.
  it('a failed records read on the first attempt stages nothing, writes nothing and releases the claim', async () => {
    const row = {
      rowIndex: 1, guardCode: '100', name: 'Alpha, Ana A.', fileStatus: 'Active', detachmentName: null, licenseExpiry: null,
      expiries: Object.fromEntries(DOC201_DOC_KEYS.map((k) => [k, null])),
    }
    const { chains, rpcCalls } = world({
      batch: { ...stuckBatch(null), parsed_payload: { rows: [row], fileDate: '2026-10-27' } },
      employees: [{ id: 'e1', guard_code: '100', full_name: 'Alpha, Ana A.', status: 'on_duty', license_expiry_date: null }],
      tableErrors: { employee_document_records: { message: 'down' } },
    })
    expect(await commitDoc201Import({ importId: 'b1' })).toEqual({ error: 'Could not read the guards and papers on file. Nothing has been saved \u2014 please try again.' })
    expect(chains.some((c) => isStage(c.table, c.calls))).toBe(false)
    expect(rpcCalls).toEqual([])
    expect(chains.some((c) => isRelease(c.table, c.calls))).toBe(true)
  })

  // Failure caught: a Finish whose read fails claims nothing was saved (part of it may be), or keeps the claim and blocks the retry.
  it('a failed read on a retry says nothing MORE was saved and releases the claim', async () => {
    const { chains, rpcCalls } = world({ batch: stuckBatch(basePlan({})), tableErrors: { employees: { message: 'down' } } })
    expect(await commitDoc201Import({ importId: 'b1' })).toEqual({ error: 'Could not read the guards and papers on file. Nothing more has been saved \u2014 please try again.' })
    expect(rpcCalls).toEqual([])
    expect(chains.some((c) => isRelease(c.table, c.calls))).toBe(true)
  })

  it('releases the claim when the commit throws', async () => {
    // the final update: the reads and the expired-total count answer an error instead of throwing
    const { chains } = world({ batch: stuckBatch(basePlan({})), flipThrows: true })
    await expect(commitDoc201Import({ importId: 'b1' })).rejects.toThrow('boom')
    expect(chains.some((c) => isRelease(c.table, c.calls))).toBe(true)
  })

  it('a claim write error refuses with a retry text and stages nothing', async () => {
    const { chains } = world({ batch: stuckBatch(basePlan({})), claimError: { code: 'XX' } })
    expect(await commitDoc201Import({ importId: 'b1' })).toEqual({ error: 'Could not start the save. Nothing has been saved — please try again.' })
    expect(writeChains(chains)).toEqual([])
  })
})

// ---- R2: the plan is staged on our own claim only ----

describe('staging the plan', () => {
  it('stages with a fenced update (our claim, still a preview, no plan yet) and records the LESC type', async () => {
    const { chains } = world({ batch: stuckBatch(null) })
    expect(await commitDoc201Import({ importId: 'b1' })).toMatchObject({ ok: true })
    const stage = chains.find((c) => isStage(c.table, c.calls))!
    expect(stage.calls).toContainEqual(['eq', ['id', 'b1']])
    expect(stage.calls).toContainEqual(['eq', ['status', 'preview']])
    expect(stage.calls).toContainEqual(['eq', ['commit_started_at', NOW.toISOString()]])
    expect(stage.calls).toContainEqual(['is', ['commit_plan', null]])
    expect(hasCall(stage.calls, 'select')).toBe(true)
    expect((updateArg(stage.calls)!.commit_plan as any).lescTypeId).toBe('t-lesc')
  })

  it('an attempt that lost the claim to a takeover which staged its own plan stops: nothing overwritten, nothing written', async () => {
    const { chains, rpcCalls, model } = world({
      batch: stuckBatch(null),
      // B takes over and stages between A's diff and A's staging update
      beforeStage: (m) => { m.fence.claimedAt = 'B-claim'; m.fence.plan = true },
    })
    expect(await commitDoc201Import({ importId: 'b1' })).toEqual(CLAIM_LOST)
    expect(rpcCalls).toEqual([])
    expect(model.fence.plan).toBe(true) // B's plan stands
    expect(chains.some((c) => isFlip(c.table, c.calls))).toBe(false)
    expect(chains.some((c) => isRelease(c.table, c.calls))).toBe(true) // release only clears our own stamp
  })
})

// ---- the write phase: sequential calls to the apply function ----

const rec = (over: Record<string, unknown> = {}) => ({
  employeeId: 'e1', documentTypeId: 't-nbi_clearance', expiry: '2027-01-01', op: 'update', remindedThresholds: [], prevExpiry: '2025-01-01', ...over,
})
const ev = (over: Record<string, unknown> = {}) => ({
  employeeId: 'e1', documentTypeId: 't-nbi_clearance', kind: 'renewed', oldExpiry: '2025-01-01', newExpiry: '2027-01-01', ...over,
})
const ins = (employeeId: string, documentTypeId = 't-nbi_clearance', expiry = '2027-01-01') =>
  ({ employeeId, documentTypeId, expiry, op: 'insert', remindedThresholds: [] })
const newRecordEv = (employeeId: string, documentTypeId = 't-nbi_clearance', newExpiry = '2027-01-01') =>
  ({ employeeId, documentTypeId, kind: 'new_record', oldExpiry: null, newExpiry })
const chainsOf = (chains: Chains, table: string, m: string) => chains.filter((c) => c.table === table && hasCall(c.calls, m))
const flipStats = (chains: Chains) => updateArg(chains.find((c) => isFlip(c.table, c.calls))!.calls)!.stats as any
const eventKeys = (model: Model) => model.events.map((e) => `${e.employee_id}:${e.document_type_id}`).sort()
const KEY = 'e1:t-nbi_clearance'

describe('shared-code warning is staged with the plan', () => {
  const row = (rowIndex: number, name: string) => ({
    rowIndex, guardCode: '600', name, fileStatus: 'Active', detachmentName: null, licenseExpiry: null,
    expiries: Object.fromEntries(DOC201_DOC_KEYS.map((k) => [k, null])),
  })
  // Synthetic: code 600 is in no guard record; two names, one matches a guard.
  const payload = { rows: [row(1, 'Alpha, Ana A.'), row(2, 'Zulu, Old O.')], fileDate: '2026-10-27' }
  const emp = (status: string) => [{ id: 'e1', guard_code: '100', full_name: 'Alpha, Ana A.', status, license_expiry_date: null }]
  const flipStats = (chains: Chains) => (updateArg(chains.find((c) => isFlip(c.table, c.calls))!.calls)!.stats as any)

  it('first attempt: the plan is staged with the warning as of now, and the done stats use it', async () => {
    const { chains } = world({ batch: { ...stuckBatch(null), parsed_payload: payload }, employees: emp('on_duty') })
    expect(await commitDoc201Import({ importId: 'b1' })).toMatchObject({ ok: true })
    const staged = (updateArg(chains.find((c) => isStage(c.table, c.calls))!.calls)!.commit_plan as any).sharedCodes
    expect(staged.groups[0].rowOutcomes.map((o: any) => o.effect)).toEqual(['applied', 'unmatched'])
    expect(flipStats(chains).sharedCodes).toEqual(staged)
  })

  it('a retry reports the STORED warning even though the guard has become terminated since staging', async () => {
    const stored = { groups: [{ guardCode: '600', rows: [], usedRowIndex: null, app: null, effect: 'mixed', usedRowMatchesApp: true,
      rowOutcomes: [{ rowIndex: 1, effect: 'applied', guardName: 'Alpha, Ana A.', used: true }, { rowIndex: 2, effect: 'unmatched', guardName: null, used: false }] }], identicalRepeats: 0 }
    const { chains } = world({
      batch: { ...stuckBatch(basePlan({ sharedCodes: stored })), parsed_payload: payload },
      employees: emp('resigned'), // today the same row would read "skipped (terminated)"
    })
    expect(await commitDoc201Import({ importId: 'b1' })).toMatchObject({ ok: true })
    expect(flipStats(chains).sharedCodes).toEqual(stored)
    expect(chains.some((c) => isStage(c.table, c.calls))).toBe(false)
  })

  it('a plan staged before the field existed falls back to the recompute from today\u2019s employees', async () => {
    const { chains } = world({
      batch: { ...stuckBatch(basePlan({})), parsed_payload: payload },
      employees: emp('resigned'),
    })
    expect(await commitDoc201Import({ importId: 'b1' })).toMatchObject({ ok: true })
    expect(flipStats(chains).sharedCodes.groups[0].rowOutcomes.map((o: any) => o.effect)).toEqual(['skipped_terminal', 'unmatched'])
  })
})

describe('a preview staged before the training certificate is committed after it', () => {
  // Failure caught: the commit re-diffs the old payload and persists a full perType (training_sbr included), so a batch that never had the
  // certificate column counted as a Training carrier in the freshness and drop-rate readers.
  const oldRow = () => {
    const expiries: Record<string, string | null> = Object.fromEntries(DOC201_DOC_KEYS.map((k) => [k, null]))
    delete expiries.training_sbr
    return { rowIndex: 1, guardCode: '100', name: 'Alpha, Ana A.', fileStatus: 'Active', detachmentName: null, licenseExpiry: null, expiries }
  }
  const emp = [{ id: 'e1', guard_code: '100', full_name: 'Alpha, Ana A.', status: 'on_duty', license_expiry_date: null }]

  it('allow: a payload with no training_sbr key commits stats that cannot record the certificate', async () => {
    const { chains } = world({ batch: { ...stuckBatch(null), parsed_payload: { rows: [oldRow()], fileDate: '2026-10-27' } }, employees: emp })
    expect(await commitDoc201Import({ importId: 'b1' })).toMatchObject({ ok: true })
    const stats = flipStats(chains)
    expect('training_sbr' in stats.perType).toBe(false)
    expect(unrecordedColumns(stats)).toEqual(['training_sbr'])
  })

  // Failure caught: a header-only legacy preview has no rows to show the missing key, kept the full perType and counted as a Training carrier.
  it('allow: a payload with zero rows cannot carry a certificate date either', async () => {
    const { chains } = world({ batch: { ...stuckBatch(null), parsed_payload: { rows: [], fileDate: '2026-10-27' } }, employees: emp })
    expect(await commitDoc201Import({ importId: 'b1' })).toMatchObject({ ok: true })
    expect(unrecordedColumns(flipStats(chains))).toEqual(['training_sbr'])
  })

  it('deny: a payload that carries the key (even all-null) keeps the full perType', async () => {
    const row = { ...oldRow(), expiries: Object.fromEntries(DOC201_DOC_KEYS.map((k) => [k, null])) }
    const { chains } = world({ batch: { ...stuckBatch(null), parsed_payload: { rows: [row], fileDate: '2026-10-27' } }, employees: emp })
    expect(await commitDoc201Import({ importId: 'b1' })).toMatchObject({ ok: true })
    const stats = flipStats(chains)
    expect('training_sbr' in stats.perType).toBe(true)
    expect(unrecordedColumns(stats)).toEqual([])
  })
})

describe('match counts are staged with the plan', () => {
  const row = (rowIndex: number, guardCode: string, name: string) => ({
    rowIndex, guardCode, name, fileStatus: 'Active', detachmentName: null, licenseExpiry: null,
    expiries: Object.fromEntries(DOC201_DOC_KEYS.map((k) => [k, null])),
  })
  const payload = { rows: [row(1, '100', 'Alpha, Ana A.')], fileDate: '2026-10-27' }
  // Staged when the guard was on duty: one code match, nothing unmatched.
  const staged = { matchedByCode: 1, matchedByName: 0, skippedTerminal: 0, unmatchedRows: [], codeNameMismatches: [] }
  const emp = (status: string) => [{ id: 'e1', guard_code: '100', full_name: 'Alpha, Ana A.', status, license_expiry_date: null }]

  it('a retry reports the STAGED match counts even though the guard has become terminated since staging', async () => {
    const { chains } = world({
      batch: { ...stuckBatch(basePlan({ matchStats: staged })), parsed_payload: payload },
      employees: emp('resigned'), // today the same row reads "skipped (terminated)"
    })
    expect(await commitDoc201Import({ importId: 'b1' })).toMatchObject({ ok: true })
    const stats = flipStats(chains)
    expect(stats).toMatchObject({ matchedByCode: 1, matchedByName: 0, skippedTerminal: 0, unmatched: 0, unmatchedRows: [], codeNameMismatches: [] })
  })

  it('first attempt: the staged plan carries the match counts and the done stats equal them', async () => {
    const { chains } = world({ batch: { ...stuckBatch(null), parsed_payload: payload }, employees: emp('on_duty') })
    expect(await commitDoc201Import({ importId: 'b1' })).toMatchObject({ ok: true })
    const plan = updateArg(chains.find((c) => isStage(c.table, c.calls))!.calls)!.commit_plan as any
    expect(plan.matchStats).toMatchObject({ matchedByCode: 1, skippedTerminal: 0 })
    expect(flipStats(chains)).toMatchObject({ matchedByCode: 1, unmatched: 0 })
  })

  // Failure caught: a code reassigned after the preview shows no warning there, then the
  // first Confirm stages the mismatch and writes the dates to the new holder.
  it('first attempt: refuses with nothing written when a code-name mismatch is new since the preview, and releases the claim', async () => {
    const mismatchPayload = { rows: [row(1, '100', 'Zulu, Old O.')], fileDate: '2026-10-27' }
    const { chains, rpcCalls } = world({
      batch: { ...stuckBatch(null), parsed_payload: mismatchPayload, stats: { codeNameMismatches: [] } },
      employees: emp('on_duty'),
    })
    expect(await commitDoc201Import({ importId: 'b1' })).toEqual({
      error: 'A guard code in this file now points to a different person than when the preview was made. Nothing has been saved — upload the file again to see the new comparison.',
    })
    expect(rpcCalls).toEqual([])
    expect(chains.some((c) => isStage(c.table, c.calls))).toBe(false)
    expect(chains.some((c) => isFlip(c.table, c.calls))).toBe(false)
    expect(chains.some((c) => isRelease(c.table, c.calls))).toBe(true)
  })

  it('first attempt: a mismatch the preview already showed goes ahead', async () => {
    const mismatchPayload = { rows: [row(1, '100', 'Zulu, Old O.')], fileDate: '2026-10-27' }
    const shown = [{ employeeId: 'e1', guardCode: '100', rowIndex: 1, fileName: 'Zulu, Old O.', app: { fullName: 'Alpha, Ana A.', status: 'on_duty' } }]
    world({ batch: { ...stuckBatch(null), parsed_payload: mismatchPayload, stats: { codeNameMismatches: shown } }, employees: emp('on_duty') })
    expect(await commitDoc201Import({ importId: 'b1' })).toMatchObject({ ok: true })
  })

  // Failure caught: the code moved to a DIFFERENT guard with the same full name, so a
  // name-only comparison passes and the dates go to someone the admin never previewed.
  it('first attempt: refuses when the code now belongs to another employee with the same name', async () => {
    const mismatchPayload = { rows: [row(1, '100', 'Zulu, Old O.')], fileDate: '2026-10-27' }
    const shown = [{ employeeId: 'e1', guardCode: '100', rowIndex: 1, fileName: 'Zulu, Old O.', app: { fullName: 'Alpha, Ana A.', status: 'on_duty' } }]
    const { rpcCalls, chains } = world({
      batch: { ...stuckBatch(null), parsed_payload: mismatchPayload, stats: { codeNameMismatches: shown } },
      employees: [{ id: 'e2', guard_code: '100', full_name: 'Alpha, Ana A.', status: 'on_duty', license_expiry_date: null }],
    })
    expect(await commitDoc201Import({ importId: 'b1' })).toMatchObject({ error: expect.stringContaining('Nothing has been saved') })
    expect(rpcCalls).toEqual([])
    expect(chains.some((c) => isStage(c.table, c.calls))).toBe(false)
  })

  it('a plan staged before matchStats existed falls back to today\u2019s match', async () => {
    const { chains } = world({ batch: { ...stuckBatch(basePlan({})), parsed_payload: payload }, employees: emp('resigned') })
    expect(await commitDoc201Import({ importId: 'b1' })).toMatchObject({ ok: true })
    expect(flipStats(chains)).toMatchObject({ matchedByCode: 0, skippedTerminal: 1 })
  })
})

describe('write phase payloads', () => {
  it('one call: batch id, our claim stamp, user and LESC type; each event rides with its write; unbound events separate', async () => {
    const unbound = ev({ employeeId: 'e2', documentTypeId: 't-police_clearance', kind: 'newly_expired', oldExpiry: '2026-01-01', newExpiry: '2026-01-01' })
    const { rpcCalls, chains } = world({
      batch: stuckBatch(basePlan({
        lescTypeId: 't-lesc',
        recordWrites: [rec()],
        licenseWrites: [{ employeeId: 'e3', expiry: '2030-01-01', prevExpiry: '2026-01-01' }],
        events: [ev(), ev({ employeeId: 'e3', documentTypeId: 't-lesc', newExpiry: '2030-01-01', oldExpiry: '2026-01-01' }), unbound],
      })),
    })
    expect(await commitDoc201Import({ importId: 'b1' })).toMatchObject({ ok: true })
    expect(rpcCalls.map((c) => c.fn)).toEqual([APPLY, APPLY])
    const [writes, events] = rpcCalls.map((c) => c.args.p)
    expect(writes).toMatchObject({ batchId: 'b1', claimedAt: NOW.toISOString(), userId: 'u1', lescTypeId: 't-lesc', events: [], confirmSubmissionIds: [] })
    expect(writes.recordWrites).toEqual([{ ...rec(), event: { kind: 'renewed', oldExpiry: '2025-01-01', newExpiry: '2027-01-01' } }])
    expect(writes.licenseWrites).toEqual([{ employeeId: 'e3', expiry: '2030-01-01', prevExpiry: '2026-01-01', event: { kind: 'renewed', oldExpiry: '2026-01-01', newExpiry: '2030-01-01', documentTypeId: 't-lesc' } }])
    expect(events).toMatchObject({ recordWrites: [], licenseWrites: [], events: [unbound] })
    expect(directWrites(chains)).toEqual([])
  })

  it('a plan staged before prevExpiry existed is sent with the key absent', async () => {
    const legacy: any = rec()
    delete legacy.prevExpiry
    const { rpcCalls } = world({ batch: stuckBatch(basePlan({ recordWrites: [legacy], events: [ev()] })) })
    await commitDoc201Import({ importId: 'b1' })
    const sent = JSON.parse(JSON.stringify(rpcCalls[0].args.p.recordWrites[0]))
    expect(sent).not.toHaveProperty('prevExpiry')
    expect(sent.event).toBeDefined()
  })

  it('a plan staged before lescTypeId existed still binds the licence event, and sends the type its own event names', async () => {
    const { rpcCalls } = world({
      batch: stuckBatch(basePlan({
        recordWrites: [rec()],
        licenseWrites: [{ employeeId: 'e1', expiry: '2030-01-01', prevExpiry: '2026-01-01' }],
        events: [ev(), ev({ documentTypeId: 't-lesc', newExpiry: '2030-01-01', oldExpiry: '2026-01-01' })],
      })),
    })
    await commitDoc201Import({ importId: 'b1' })
    expect(rpcCalls).toHaveLength(1)
    const p = rpcCalls[0].args.p
    expect(p.lescTypeId).toBe('t-lesc')
    expect(p.licenseWrites[0].event).toMatchObject({ kind: 'renewed', newExpiry: '2030-01-01', documentTypeId: 't-lesc' })
    expect(p.events).toEqual([])
  })

  it('splits 2,500 writes into calls of at most 1,000, in order, one after another', async () => {
    const writes = Array.from({ length: 2500 }, (_, i) => ins(`e${i}`))
    let running = 0, maxRunning = 0
    const { rpcCalls } = world({
      batch: stuckBatch(basePlan({ recordWrites: writes, events: writes.map((w) => newRecordEv(w.employeeId)) })),
      beforeRpc: () => { running++; maxRunning = Math.max(maxRunning, running) },
      afterRpc: () => { running-- },
    })
    expect(await commitDoc201Import({ importId: 'b1' })).toMatchObject({ ok: true })
    expect(rpcCalls.map((c) => c.args.p.recordWrites.length)).toEqual([1000, 1000, 500])
    expect(maxRunning).toBe(1)
  })

  it('a plan with nothing to write makes no call', async () => {
    const { rpcCalls } = world({ batch: stuckBatch(basePlan({})) })
    expect(await commitDoc201Import({ importId: 'b1' })).toMatchObject({ ok: true })
    expect(rpcCalls).toEqual([])
  })
})

describe('write phase failures', () => {
  it('claim lost: the takeover text with the refresh flag, no flip, nothing further written', async () => {
    const writes = Array.from({ length: 1500 }, (_, i) => ins(`e${i}`))
    const { chains, rpcCalls, model } = world({
      batch: stuckBatch(basePlan({ recordWrites: writes, events: writes.map((w) => newRecordEv(w.employeeId)) })),
      rpcFail: (i) => (i === 1 ? { error: { code: 'P0001', message: 'doc201_claim_lost' } } : undefined),
    })
    expect(await commitDoc201Import({ importId: 'b1' })).toEqual(CLAIM_LOST)
    expect(rpcCalls).toHaveLength(2)
    expect(model.records.size).toBe(1000)
    expect(chains.some((c) => isFlip(c.table, c.calls))).toBe(false)
    expect(chains.some((c) => isRelease(c.table, c.calls))).toBe(true)
  })

  it('batch already committed: says so, no flip', async () => {
    const { chains } = world({
      batch: stuckBatch(basePlan({ recordWrites: [ins('e1')] })),
      rpcFail: () => ({ error: { code: 'P0001', message: 'doc201_batch_committed' } }),
    })
    expect(await commitDoc201Import({ importId: 'b1' })).toEqual({ error: 'This import was already committed.' })
    expect(chains.some((c) => isFlip(c.table, c.calls))).toBe(false)
  })

  it('any other error: fixed retry text, claim released, no flip, constant log without the error message', async () => {
    const { chains, rpcCalls } = world({
      batch: stuckBatch(basePlan({ recordWrites: [ins('e1'), ins('e2')] })),
      rpcFail: () => ({ error: { code: '57014', message: 'personal detail ABC' } }),
    })
    expect(await commitDoc201Import({ importId: 'b1' })).toEqual(RETRY('Failed to save the changes.'))
    expect(rpcCalls).toHaveLength(1) // stops at the first failure
    expect(chains.some((c) => isFlip(c.table, c.calls))).toBe(false)
    expect(chains.some((c) => isRelease(c.table, c.calls))).toBe(true)
    const logged = JSON.stringify((console.error as any).mock.calls)
    expect(logged).toContain('[doc201 import] write call failed')
    expect(logged).not.toContain('personal detail')
  })

  it('the function missing (code not deployed with its migration) fails safe: nothing written, retry text', async () => {
    const { chains, model } = world({
      batch: stuckBatch(basePlan({ recordWrites: [ins('e1')] })),
      rpcFail: () => ({ error: { code: '42883', message: 'function does not exist' } }),
    })
    expect(await commitDoc201Import({ importId: 'b1' })).toEqual(RETRY('Failed to save the changes.'))
    expect(model.records.size).toBe(0)
    expect(directWrites(chains)).toEqual([])
  })
})

// ---- conditional writes: what the function reports back, and what survives ----

describe('conditional replay writes', () => {
  it('a record changed since staging is left alone and counted; its event is not written; unbound events still are', async () => {
    const { chains, model } = world({
      batch: stuckBatch(basePlan({ recordWrites: [rec()], events: [ev(), ev({ employeeId: 'e2', documentTypeId: 't-police_clearance' })] })),
      records: { [KEY]: '2026-06-06' }, // edited since staging
    })
    expect(await commitDoc201Import({ importId: 'b1' })).toMatchObject({ ok: true })
    expect(model.records.get(KEY)).toBe('2026-06-06')
    expect(eventKeys(model)).toEqual(['e2:t-police_clearance'])
    expect(flipStats(chains).skippedChangedSinceStaged).toBe(1)
    // log carries the count only
    expect(console.info).toHaveBeenCalledWith('[doc201 import] writes left as they are because they changed after staging', { skippedChanged: 1 })
  })

  it('a row already holding the target (our own earlier attempt) is not counted as skipped and keeps its single event', async () => {
    const { chains, model } = world({
      batch: stuckBatch(basePlan({ recordWrites: [rec()], events: [ev()] })),
      records: { [KEY]: '2027-01-01' },
    })
    await commitDoc201Import({ importId: 'b1' })
    expect(flipStats(chains).skippedChangedSinceStaged).toBe(0)
    expect(eventKeys(model)).toEqual([KEY])
    expect(console.info).not.toHaveBeenCalled()
  })

  it('a record that had no expiry when staged is sent with prevExpiry null (present, not absent)', async () => {
    const { rpcCalls } = world({ batch: stuckBatch(basePlan({ recordWrites: [rec({ prevExpiry: null })] })) })
    await commitDoc201Import({ importId: 'b1' })
    const sent = rpcCalls[0].args.p.recordWrites[0]
    expect('prevExpiry' in sent && sent.prevExpiry === null).toBe(true)
  })

  it('a legacy plan (no prevExpiry) stays unconditional: never counted as a skip, event written even with no row', async () => {
    const legacy: any = rec()
    delete legacy.prevExpiry
    const { chains, model } = world({ batch: stuckBatch(basePlan({ recordWrites: [legacy], events: [ev()] })), records: {} })
    model.records.delete(KEY) // no row at all
    await commitDoc201Import({ importId: 'b1' })
    expect(flipStats(chains).skippedChangedSinceStaged).toBe(0)
    expect(eventKeys(model)).toEqual([KEY])
  })

  it('a licence changed since staging is skipped, counted, and the LESC event is not written', async () => {
    const { chains, model } = world({
      batch: stuckBatch(basePlan({
        lescTypeId: 't-lesc',
        licenseWrites: [{ employeeId: 'e1', expiry: '2030-01-01', prevExpiry: '2026-01-01' }],
        events: [ev({ documentTypeId: 't-lesc', newExpiry: '2030-01-01', oldExpiry: '2026-01-01' })],
      })),
      licences: { e1: '2028-08-08' },
    })
    await commitDoc201Import({ importId: 'b1' })
    expect(model.licences.get('e1')).toBe('2028-08-08')
    expect(model.events).toEqual([])
    expect(flipStats(chains).skippedChangedSinceStaged).toBe(1)
  })

  it('a record someone else created since staging (different expiry) is skipped, counted, with no new_record event', async () => {
    const { chains, model } = world({
      batch: stuckBatch(basePlan({ recordWrites: [ins('e1'), ins('e2')], events: [newRecordEv('e1'), newRecordEv('e2')] })),
      records: { [KEY]: '2026-05-05' },
    })
    expect(await commitDoc201Import({ importId: 'b1' })).toMatchObject({ ok: true })
    expect(eventKeys(model)).toEqual(['e2:t-nbi_clearance'])
    expect(model.records.get(KEY)).toBe('2026-05-05')
    expect(flipStats(chains).skippedChangedSinceStaged).toBe(1)
  })

  it('a retry of our own earlier insert (row already holds the planned expiry) keeps its event and is not counted', async () => {
    const { chains, model } = world({
      batch: stuckBatch(basePlan({ recordWrites: [ins('e1')], events: [newRecordEv('e1')] })),
      records: { [KEY]: '2027-01-01' },
    })
    await commitDoc201Import({ importId: 'b1' })
    expect(eventKeys(model)).toEqual([KEY])
    expect(flipStats(chains).skippedChangedSinceStaged).toBe(0)
    expect(console.info).not.toHaveBeenCalled()
  })

  it('skippedChangedSinceStaged is the sum of skipped across all calls', async () => {
    const writes = Array.from({ length: 1500 }, (_, i) => rec({ employeeId: `e${i}` }))
    const edited = { 'e3:t-nbi_clearance': 'x', 'e7:t-nbi_clearance': 'x', 'e1200:t-nbi_clearance': 'x' }
    const { chains, rpcCalls } = world({ batch: stuckBatch(basePlan({ recordWrites: writes })), records: edited })
    await commitDoc201Import({ importId: 'b1' })
    expect(rpcCalls).toHaveLength(2)
    expect(flipStats(chains).skippedChangedSinceStaged).toBe(3)
  })
})

// ---- earlier dates: only rows whose write really landed are reported as saved ----

describe('dates moved earlier after a skipped write', () => {
  const earlierRow = (employeeId: string, documentTypeId = 't-nbi_clearance', incoming = '2026-03-01') =>
    ({ employeeId, documentTypeId, existing: '2027-01-15', incoming })
  const earlierPlan = (over: Record<string, unknown> = {}) => basePlan({
    lescTypeId: 't-lesc',
    recordWrites: [rec({ employeeId: 'e1', expiry: '2026-03-01', prevExpiry: '2027-01-15' }), rec({ employeeId: 'e2', expiry: '2026-03-01', prevExpiry: '2027-01-15' })],
    datesMovedEarlier: [earlierRow('e1'), earlierRow('e2')],
    diffStats: { recordsCreated: 0, recordsUpdated: 2, renewed: 0, newlyExpired: 0, wentBlank: 0, renewalConflicts: 0, datesMovedEarlier: 2 },
    ...over,
  })
  const employees = ['e1', 'e2'].map((id) => ({ id, guard_code: `c${id}`, full_name: `Test Guard ${id}`, status: 'active', license_expiry_date: null }))

  it('drops a row whose write was skipped (record edited since staging) and lowers the count', async () => {
    const { chains } = world({
      batch: stuckBatch(earlierPlan()), employees, liveReads: true,
      records: { 'e1:t-nbi_clearance': '2027-01-15', 'e2:t-nbi_clearance': '2028-02-02' }, // e2 edited since staging
    })
    const res = await commitDoc201Import({ importId: 'b1' })
    expect(flipStats(chains).skippedChangedSinceStaged).toBe(1)
    expect(flipStats(chains).datesMovedEarlier).toBe(1)
    expect(res).toMatchObject({ ok: true, datesMovedEarlier: [{ guardName: 'Test Guard e1', incoming: '2026-03-01' }] })
    expect((res as any).datesMovedEarlier).toHaveLength(1)
    expect('datesMovedEarlierUnverified' in res).toBe(false)
  })

  it('keeps every row whose write landed, even when another write was skipped', async () => {
    const { chains } = world({
      batch: stuckBatch(earlierPlan({ datesMovedEarlier: [earlierRow('e1')], recordWrites: [rec({ employeeId: 'e1', expiry: '2026-03-01', prevExpiry: '2027-01-15' }), rec({ employeeId: 'e3', expiry: '2030-01-01', prevExpiry: '2025-01-01' })] })),
      employees, liveReads: true,
      records: { 'e1:t-nbi_clearance': '2027-01-15', 'e3:t-nbi_clearance': '2024-04-04' }, // an unrelated write is skipped
    })
    const res = await commitDoc201Import({ importId: 'b1' })
    expect(flipStats(chains).skippedChangedSinceStaged).toBe(1)
    expect((res as any).datesMovedEarlier.map((r: any) => r.guardName)).toEqual(['Test Guard e1'])
    expect(flipStats(chains).datesMovedEarlier).toBe(1)
  })

  it('a licence earlier date is checked against the current licence expiry', async () => {
    const lesc = (employeeId: string) => earlierRow(employeeId, 't-lesc', '2026-01-01')
    const { chains } = world({
      batch: stuckBatch(earlierPlan({
        recordWrites: [],
        licenseWrites: [
          { employeeId: 'e1', expiry: '2026-01-01', prevExpiry: '2030-01-01' },
          { employeeId: 'e2', expiry: '2026-01-01', prevExpiry: '2030-01-01' },
        ],
        datesMovedEarlier: [lesc('e1'), lesc('e2')],
      })),
      employees, liveReads: true,
      licences: { e1: '2030-01-01', e2: '2031-03-03' }, // e2 edited since staging
    })
    const res = await commitDoc201Import({ importId: 'b1' })
    expect(flipStats(chains).skippedChangedSinceStaged).toBe(1)
    expect((res as any).datesMovedEarlier.map((r: any) => r.guardName)).toEqual(['Test Guard e1'])
    expect(flipStats(chains).datesMovedEarlier).toBe(1)
  })

  it('makes no extra read when nothing was skipped', async () => {
    const { chains } = world({
      batch: stuckBatch(earlierPlan()), employees, liveReads: true,
      records: { 'e1:t-nbi_clearance': '2027-01-15', 'e2:t-nbi_clearance': '2027-01-15' },
    })
    const res = await commitDoc201Import({ importId: 'b1' })
    expect(flipStats(chains).skippedChangedSinceStaged).toBe(0)
    expect(flipStats(chains).datesMovedEarlier).toBe(2)
    expect((res as any).datesMovedEarlier).toHaveLength(2)
    expect(chains.some((c) => c.table === 'employee_document_records' && callArgs(c.calls, 'select')?.[0] === 'employee_id, document_type_id, expiry_date')).toBe(false)
  })

  it('a failed re-read keeps the staged list and flags it unverified', async () => {
    const { chains } = world({
      batch: stuckBatch(earlierPlan()), employees, liveReads: true, liveReadError: { message: 'boom' },
      records: { 'e1:t-nbi_clearance': '2027-01-15', 'e2:t-nbi_clearance': '2028-02-02' },
    })
    const res = await commitDoc201Import({ importId: 'b1' })
    expect(res).toMatchObject({ ok: true, datesMovedEarlierUnverified: true })
    expect((res as any).datesMovedEarlier).toHaveLength(2)
    expect(flipStats(chains).datesMovedEarlier).toBe(2)
  })
})

// ---- the gap this change closes: a crash between a record write and its event ----

describe('crash, admin edit, Finish', () => {
  it('an edit after the crash neither loses the event of a write that landed nor invents one for a write that never did', async () => {
    const N = 1400
    const writes = Array.from({ length: N }, (_, i) => rec({ employeeId: `e${i}` }))
    const events = writes.map((w) => ev({ employeeId: w.employeeId }))
    const w: World = {
      batch: stuckBatch(basePlan({ recordWrites: writes, events })),
      rpcFail: (i) => (i === 1 ? 'throw' : undefined), // attempt 1: call 0 (1,000 writes) lands, call 1 dies
    }
    const { chains, rpcCalls, model } = world(w)

    // attempt 1 dies after the first call
    await expect(commitDoc201Import({ importId: 'b1' })).rejects.toThrow('connection dropped')
    expect(rpcCalls).toHaveLength(2)
    expect(model.events).toHaveLength(1000)

    // the admin edits one key whose write landed (call 0) and one that never did (call 1)
    model.records.set('e5:t-nbi_clearance', 'ADMIN-1')
    model.records.set('e1200:t-nbi_clearance', 'ADMIN-2')

    // Finish: the same plan is replayed in full
    w.rpcFail = undefined
    expect(await commitDoc201Import({ importId: 'b1' })).toMatchObject({ ok: true })
    const replay = rpcCalls.slice(2).map((c) => c.args.p)
    expect(replay.map((p) => p.recordWrites.length)).toEqual([1000, 400]) // every chunk sent again
    expect(replay.flatMap((p) => p.recordWrites.map((r: any) => r.employeeId))).toEqual(writes.map((x) => x.employeeId))

    const keys = eventKeys(model)
    expect(keys).toHaveLength(N - 1)
    expect(new Set(keys).size).toBe(keys.length) // never a duplicate
    expect(keys).toContain('e5:t-nbi_clearance') // landed then edited: its event survives
    expect(keys).not.toContain('e1200:t-nbi_clearance') // never landed, edited: no event
    expect(model.records.get('e5:t-nbi_clearance')).toBe('ADMIN-1')
    expect(model.records.get('e1200:t-nbi_clearance')).toBe('ADMIN-2')
    expect(flipStats(chains).skippedChangedSinceStaged).toBe(2)
    expect(directWrites(chains)).toEqual([]) // F4: nothing but the function writes
  })
})

describe('only the apply function writes records, licences and events', () => {
  it('never touches those tables with update / upsert / insert / delete, whatever the plan holds', async () => {
    const { chains } = world({
      batch: stuckBatch(basePlan({
        lescTypeId: 't-lesc',
        recordWrites: [rec(), ins('e2')],
        licenseWrites: [{ employeeId: 'e1', expiry: '2030-01-01', prevExpiry: '2026-01-01' }],
        events: [ev(), newRecordEv('e2'), ev({ documentTypeId: 't-lesc' }), ev({ employeeId: 'e9', kind: 'newly_expired' })],
        confirmedSubmissionIds: ['s1'],
      })),
    })
    expect(await commitDoc201Import({ importId: 'b1' })).toMatchObject({ ok: true })
    expect(directWrites(chains)).toEqual([])
    expect(chains.filter((c) => c.table === 'employee_document_events')).toEqual([])
  })
})

// ---- renewal confirmations: their own fenced calls ----

describe('renewal confirmations', () => {
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `s${i}`)

  it('a plan that only confirms renewals still confirms them, in calls of at most 200 ids, before the flip', async () => {
    const { chains, rpcCalls, model } = world({ batch: stuckBatch(basePlan({ confirmedSubmissionIds: ids(450) })) })
    expect(await commitDoc201Import({ importId: 'b1' })).toMatchObject({ ok: true })
    expect(rpcCalls.map((c) => c.args.p.confirmSubmissionIds.length)).toEqual([200, 200, 50])
    for (const c of rpcCalls) {
      expect(c.args.p).toMatchObject({ recordWrites: [], licenseWrites: [], events: [], claimedAt: NOW.toISOString() })
    }
    expect(model.confirmed).toEqual(ids(450))
    expect(chains.some((c) => isFlip(c.table, c.calls))).toBe(true)
    expect(directWrites(chains)).toEqual([]) // no direct UPDATE of submissions or markers
  })

  it('markers still skipped after one replay of the confirmation call are logged as a summed count and never fail the import', async () => {
    const { rpcCalls } = world({ batch: stuckBatch(basePlan({ confirmedSubmissionIds: ids(450) })), markersSkippedPerConfirm: 1 })
    expect(await commitDoc201Import({ importId: 'b1' })).toMatchObject({ ok: true })
    expect(rpcCalls).toHaveLength(6) // 3 confirmation calls, each replayed once (never more)
    expect(console.warn).toHaveBeenCalledWith('[doc201 import] renewal markers left in place because their record was busy, even after a replay', { markersSkipped: 3 })
  })

  it('a marker skipped on the first confirmation call is cleared by the replay: same call sent twice, nothing logged', async () => {
    // the record was busy on the first attempt only
    const { rpcCalls } = world({ batch: stuckBatch(basePlan({ confirmedSubmissionIds: ids(3) })), markersSkippedPerConfirm: (index) => (index === 0 ? 1 : 0) })
    expect(await commitDoc201Import({ importId: 'b1' })).toMatchObject({ ok: true })
    // the second call is the CLEAR-ONLY replay: it names the skipped submissions and confirms nothing (an old replay re-sent the confirm list)
    expect(rpcCalls.map((c) => [c.args.p.confirmSubmissionIds, c.args.p.clearMarkerSubmissionIds])).toEqual([[ids(3), undefined], [[], ids(3)]])
    expect(console.warn).not.toHaveBeenCalledWith(expect.stringContaining('renewal markers left in place'), expect.anything())
  })

  it('#2629: the skipped marker of a REJECTED submission is cleared by the replay (named by skippedMarkerIds), and one HR reopens in between is never confirmed', async () => {
    const { rpcCalls, model } = world({
      batch: stuckBatch(basePlan({ confirmedSubmissionIds: ids(3) })),
      markersSkippedPerConfirm: (index) => (index === 0 ? 1 : 0),
      skippedMarkerIdsPerCall: () => ['s1'], // s1 was rejected after staging: not in confirmedIds, but its marker is still there
      beforeRpc: (index, m) => { if (index === 0) m.rejected.add('s1') },
      afterRpc: (index, m) => { if (index === 0) m.rejected.delete('s1') }, // HR reopens it before the replay
    })
    expect(await commitDoc201Import({ importId: 'b1' })).toMatchObject({ ok: true })
    expect(rpcCalls[1].args.p).toMatchObject({ confirmSubmissionIds: [], clearMarkerSubmissionIds: ['s1'], recordWrites: [], licenseWrites: [], events: [] })
    expect(model.confirmed).not.toContain('s1')
  })

  it('a result without skippedMarkerIds (a function that predates it) is not replayed: the skipped markers are counted and logged', async () => {
    const { rpcCalls } = world({ batch: stuckBatch(basePlan({ confirmedSubmissionIds: ids(3) })), markersSkippedPerConfirm: 2, omitSkippedMarkerIds: true })
    expect(await commitDoc201Import({ importId: 'b1' })).toMatchObject({ ok: true })
    expect(rpcCalls).toHaveLength(1)
    expect(console.warn).toHaveBeenCalledWith('[doc201 import] renewal markers left in place because their record was busy, even after a replay', { markersSkipped: 2 })
  })

  it('the staging fences travel with their ids on every call, a restarted Finish (persisted plan) included; a plan without fences sends none', async () => {
    const fences = { s0: '2026-11-27T10:00:00.12+00:00', s2: '2026-11-27T10:00:00+00:00' }
    const fenced = world({ batch: stuckBatch(basePlan({ confirmedSubmissionIds: ids(3), confirmedSubmissionFences: fences })) })
    expect(await commitDoc201Import({ importId: 'b1' })).toMatchObject({ ok: true })
    expect(fenced.rpcCalls.map((c) => c.args.p.confirmSubmissionFences)).toEqual([fences])
    const legacy = world({ batch: stuckBatch(basePlan({ confirmedSubmissionIds: ids(3) })) })
    expect(await commitDoc201Import({ importId: 'b1' })).toMatchObject({ ok: true })
    expect(legacy.rpcCalls.map((c) => 'confirmSubmissionFences' in c.args.p)).toEqual([false])
  })

  it('confirmations come after every write call', async () => {
    const { rpcCalls } = world({ batch: stuckBatch(basePlan({ recordWrites: [ins('e1')], confirmedSubmissionIds: ['s1'] })) })
    await commitDoc201Import({ importId: 'b1' })
    expect(rpcCalls.map((c) => [c.args.p.recordWrites.length, c.args.p.confirmSubmissionIds.length])).toEqual([[1, 0], [0, 1]])
  })

  it('claim lost on the confirmation call: nothing confirmed, no flip', async () => {
    const { chains, model } = world({
      batch: stuckBatch(basePlan({ confirmedSubmissionIds: ids(3) })),
      rpcFail: () => ({ error: { code: 'P0001', message: 'doc201_claim_lost' } }),
    })
    expect(await commitDoc201Import({ importId: 'b1' })).toEqual(CLAIM_LOST)
    expect(model.confirmed).toEqual([])
    expect(chains.some((c) => isFlip(c.table, c.calls))).toBe(false)
  })
})

// ---- R3: a Discard revokes the fence ----

describe('Discard while a commit is running', () => {
  const discard = (m: Model) => { m.fence.plan = false; m.fence.claimedAt = null }

  it('between two calls: the next call is refused as claim lost and nothing more is written', async () => {
    const writes = Array.from({ length: 1500 }, (_, i) => ins(`e${i}`))
    const { chains, rpcCalls, model } = world({
      batch: stuckBatch(basePlan({ recordWrites: writes, events: writes.map((x) => newRecordEv(x.employeeId)) })),
      afterRpc: (i, m) => { if (i === 0) discard(m) },
    })
    expect(await commitDoc201Import({ importId: 'b1' })).toEqual(CLAIM_LOST)
    expect(rpcCalls).toHaveLength(2)
    expect(model.records.size).toBe(1000) // the second call wrote nothing
    expect(model.events).toHaveLength(1000)
    expect(chains.some((c) => isFlip(c.table, c.calls))).toBe(false)
  })

  it('just before the flip: the flip matches no row and the batch stays a preview', async () => {
    const { chains, model } = world({
      batch: stuckBatch(basePlan({ recordWrites: [ins('e1')], events: [newRecordEv('e1')] })),
      afterRpc: (_i, m) => discard(m),
    })
    expect(await commitDoc201Import({ importId: 'b1' })).toEqual(CLAIM_LOST)
    expect(model.fence.status).toBe('preview')
    const flip = chains.find((c) => isFlip(c.table, c.calls))!
    expect(flip.calls).toContainEqual(['not', ['commit_plan', 'is', null]])
  })
})

// ---- replay of a superseded batch is refused server-side ----

const NEWER = { id: 'n', source_filename: 'new.xls', file_date: '2026-10-27', imported_at: '2026-10-29T02:00:00.000Z' }

describe('replay of a superseded batch', () => {
  it('refuses a Finish when a newer import was saved after the batch stopped, writes nothing and releases the claim', async () => {
    const { chains, rpcCalls } = world({
      batch: stuckBatch(basePlan({ recordWrites: [rec()], events: [ev()] })),
      committed: [NEWER],
    })
    expect(await commitDoc201Import({ importId: 'b1' })).toEqual({
      error: 'A newer import was saved after this one stopped, so finishing it would put older dates back. Discard it instead (reload the page to see the Discard button).',
      unfinishedBlock: true,
    })
    // the supersession read is bounded by the batch's own created_at
    const read = chains.find((c) => c.table === 'doc201_import_batches' && hasCall(c.calls, 'gt'))!
    expect(read.calls).toContainEqual(['gt', ['imported_at', '2026-10-28T01:00:00.000Z']])
    expect(chains.some((c) => ['employee_document_records', 'employees', 'employee_document_events'].includes(c.table))).toBe(false)
    expect(rpcCalls).toEqual([])
    expect(chains.some((c) => isRelease(c.table, c.calls))).toBe(true)
    expect(chains.some((c) => isFlip(c.table, c.calls))).toBe(false)
  })

  it('a replay with no newer import goes ahead', async () => {
    const { chains } = world({ batch: stuckBatch(basePlan({})), committed: [] })
    expect(await commitDoc201Import({ importId: 'b1' })).toMatchObject({ ok: true })
    expect(chains.some((c) => isFlip(c.table, c.calls))).toBe(true)
  })

  it('a first attempt (no stored plan) does not run the replay check', async () => {
    const { chains } = world({ batch: stuckBatch(null), committed: [NEWER] })
    await commitDoc201Import({ importId: 'b1' })
    expect(chains.some((c) => c.table === 'doc201_import_batches' && hasCall(c.calls, 'gt'))).toBe(false)
  })

  it('fails closed when the committed read fails: nothing written, claim released', async () => {
    const { chains, rpcCalls } = world({ batch: stuckBatch(basePlan({ recordWrites: [rec()] })), committedError: { code: 'XX' } })
    expect(await commitDoc201Import({ importId: 'b1' })).toEqual({
      error: 'Could not check whether a newer import was saved. Nothing has been saved — please try again.',
    })
    expect(chains.some((c) => ['employee_document_records', 'employees', 'employee_document_events'].includes(c.table))).toBe(false)
    expect(rpcCalls).toEqual([])
    expect(chains.some((c) => isRelease(c.table, c.calls))).toBe(true)
  })
})

// ---- the claim returns the row; the flip is fenced ----

const batchWrites = (chains: Chains) => chains.filter((c) => c.table === 'doc201_import_batches' && hasCall(c.calls, 'update'))

describe('the claim returns the row the commit works from', () => {
  it('selects the commit columns on the claim UPDATE itself', async () => {
    const { chains } = world({ batch: stuckBatch(basePlan({})) })
    await commitDoc201Import({ importId: 'b1' })
    const [claim] = claimCalls(chains)
    expect(callArgs(claim.calls, 'select')).toEqual(['id, status, source, file_date, created_at, source_filename, parsed_payload, commit_plan, stats'])
  })

  it('a plan staged between the pre-read and the claim is replayed, not re-diffed over', async () => {
    // pre-read saw no plan; by the time the claim won, another attempt had staged one
    const staged = stuckBatch(basePlan({ recordWrites: [rec()], events: [ev()] }))
    const { chains, rpcCalls } = world({ batch: stuckBatch(null), claim: staged })
    expect(await commitDoc201Import({ importId: 'b1' })).toMatchObject({ ok: true })
    // took the replay path: first-attempt guard never ran, no new plan was written
    expect(mocks.block).not.toHaveBeenCalled()
    expect(batchWrites(chains).some((c) => isStage(c.table, c.calls))).toBe(false)
    // and it replayed the STAGED plan's write
    expect(rpcCalls).toHaveLength(1)
    expect(rpcCalls[0].args.p.recordWrites).toHaveLength(1)
  })
})

describe('the final flip is fenced on our own claim', () => {
  it('flips only while the row still carries the claim we stamped and a staged plan', async () => {
    const { chains } = world({ batch: stuckBatch(basePlan({})) })
    expect(await commitDoc201Import({ importId: 'b1' })).toMatchObject({ ok: true })
    const flip = chains.find((c) => isFlip(c.table, c.calls))!
    expect(flip.calls).toContainEqual(['eq', ['status', 'preview']])
    expect(flip.calls).toContainEqual(['eq', ['commit_started_at', NOW.toISOString()]])
    expect(flip.calls).toContainEqual(['not', ['commit_plan', 'is', null]])
    expect(hasCall(flip.calls, 'select')).toBe(true)
  })

  it('a takeover (flip matches no row) is reported and nothing more is written', async () => {
    const { logAuditEvent } = await import('@/lib/audit-log')
    vi.mocked(logAuditEvent).mockClear()
    const { chains } = world({ batch: stuckBatch(basePlan({})), flipRows: null })
    expect(await commitDoc201Import({ importId: 'b1' })).toEqual(CLAIM_LOST)
    // the audit event for a commit that did not happen is not written
    expect(logAuditEvent).not.toHaveBeenCalled()
    // our release only clears our own stamp
    const release = chains.find((c) => isRelease(c.table, c.calls))!
    expect(release.calls).toContainEqual(['eq', ['commit_started_at', NOW.toISOString()]])
  })
})

// ---- dates corrected from HR's tracker sheet (#593) ----

describe('a tracker sheet import records the dates it corrected', () => {
  const tracker = (over: Partial<World> = {}) => ({ batch: { ...stuckBatch(basePlan({ recordWrites: [ins('e1')] })), source: 'tracker_sheet' }, ...over })

  // Failure caught: the dates are never marked, or marked after the batch is closed to a retry.
  it('calls the mark function after the writes and before the status flip', async () => {
    const { chains, rpcCalls, model } = world(tracker())
    expect(await commitDoc201Import({ importId: 'b1' })).toMatchObject({ ok: true, source: 'tracker_sheet' })
    expect(rpcCalls.map((c) => c.fn)).toEqual([APPLY, MARK])
    expect(rpcCalls[1].args).toEqual({ p_batch: 'b1', p_claimed_at: NOW.toISOString() })
    expect(model.fence.status).toBe('committed')
    expect(chains.some((c) => isFlip(c.table, c.calls))).toBe(true)
  })

  // Failure caught: the batch closes although its dates are unprotected.
  it('does not commit when marking fails', async () => {
    const { chains } = world(tracker({ markError: { code: 'XX', message: 'secret detail' } }))
    expect(await commitDoc201Import({ importId: 'b1' })).toEqual(RETRY('Failed to protect the dates from the tracker sheet.'))
    expect(chains.some((c) => isFlip(c.table, c.calls))).toBe(false)
    expect(chains.some((c) => isRelease(c.table, c.calls))).toBe(true)
  })

  it('reports a lost claim from the mark function as the writes do', async () => {
    world(tracker({ markError: { code: 'P0001', message: 'doc201_claim_lost' } }))
    expect(await commitDoc201Import({ importId: 'b1' })).toEqual(CLAIM_LOST)
  })

  it('an old-system import marks nothing', async () => {
    const { rpcCalls } = world({ batch: { ...stuckBatch(basePlan({ recordWrites: [ins('e1')] })), source: 'old_system' } })
    expect(await commitDoc201Import({ importId: 'b1' })).toMatchObject({ ok: true })
    expect(rpcCalls.map((c) => c.fn)).toEqual([APPLY])
  })
})

describe('an old-system import keeps the tracker sheet dates', () => {
  const EMP = '00000000-0000-4000-8000-000000000001'
  const typeIds = Object.fromEntries(DOC201_DOC_KEYS.map((k, i) => [k, `00000000-0000-4000-8000-0000000001${String(i).padStart(2, '0')}`]))
  const NBI = typeIds.nbi_clearance
  const tick = { employeeId: EMP, documentTypeId: NBI, existing: '2027-03-01', incoming: '2026-12-01' }
  const row = {
    rowIndex: 1, guardCode: '100', name: 'Alpha, Ana A.', fileStatus: 'Active', detachmentName: null, licenseExpiry: null,
    expiries: { ...Object.fromEntries(DOC201_DOC_KEYS.map((k) => [k, null])), nbi_clearance: '2026-12-01' },
  }
  const held = (over: Partial<World> = {}) => ({
    batch: { ...stuckBatch(null), source: 'old_system', parsed_payload: { rows: [row], fileDate: '2026-10-27' } },
    employees: [{ id: EMP, guard_code: '100', full_name: 'Alpha, Ana A.', status: 'on_duty', license_expiry_date: null }],
    records: { [`${EMP}:${NBI}`]: '2027-03-01' }, liveReads: true, typeIds,
    tracker: [{ employee_id: EMP, document_type_id: NBI, expiry: '2027-03-01', replaced_expiry: '2026-12-01' }],
    ...over,
  })
  const stagedPlan = (chains: Chains) => updateArg(chains.find((c) => isStage(c.table, c.calls))!.calls)!.commit_plan as any

  it('keeps the date, lists it and writes nothing to the record', async () => {
    const { chains, model } = world(held())
    const res = await commitDoc201Import({ importId: 'b1', acceptHeld: [] })
    expect(res).toMatchObject({ ok: true, stats: { trackerDatesKept: 1 }, trackerDatesKept: [{ guardName: 'Alpha, Ana A.', guardCode: '100', existing: '2027-03-01', incoming: '2026-12-01', kind: 'old_date' }] })
    expect(stagedPlan(chains).recordWrites).toEqual([])
    expect(model.records.get(`${EMP}:${NBI}`)).toBe('2027-03-01')
  })

  // Failure caught: the ticks are dropped on the way to the diff and the person's choice is ignored.
  it('writes the file date for an accepted row', async () => {
    const { chains, model } = world(held())
    expect(await commitDoc201Import({ importId: 'b1', acceptHeld: [tick] })).toMatchObject({ ok: true, trackerDatesKept: [] })
    expect(stagedPlan(chains).recordWrites).toEqual([expect.objectContaining({ employeeId: EMP, documentTypeId: NBI, expiry: '2026-12-01' })])
    expect(model.records.get(`${EMP}:${NBI}`)).toBe('2026-12-01')
  })

  // Failure caught: an unreadable protection list reads as "nothing protected" and the old dates go back.
  it('saves nothing when the tracker dates cannot be read', async () => {
    const { chains, rpcCalls } = world(held({ trackerError: { message: 'down' } }))
    expect(await commitDoc201Import({ importId: 'b1' })).toEqual({ error: expect.stringContaining('Nothing has been saved') })
    expect(chains.some((c) => isStage(c.table, c.calls))).toBe(false)
    expect(rpcCalls).toEqual([])
    expect(chains.some((c) => isRelease(c.table, c.calls))).toBe(true)
  })

  it('refuses ticks it cannot read, before claiming anything', async () => {
    const { chains } = world(held())
    expect(await commitDoc201Import({ importId: 'b1', acceptHeld: [{ ...tick, existing: 'soon' }] })).toEqual({ error: expect.stringContaining('ticked dates') })
    expect(chains).toEqual([])
  })

  // Failure caught: Finish replays a plan staged before the protection existed and writes the replaced date back.
  it('refuses to finish an older plan that would put a replaced date back', async () => {
    const write = { employeeId: EMP, documentTypeId: NBI, expiry: '2026-12-01', op: 'update', remindedThresholds: [], prevExpiry: '2027-03-01' }
    const { rpcCalls, chains } = world(held({ batch: { ...stuckBatch(basePlan({ recordWrites: [write] })), source: 'old_system' } }))
    expect(await commitDoc201Import({ importId: 'b1' })).toEqual({ error: expect.stringContaining('put old dates back') })
    expect(rpcCalls).toEqual([])
    expect(chains.some((c) => isRelease(c.table, c.calls))).toBe(true)
    // The oldest plans carry no prevExpiry, and the database applies those updates unconditionally.
    const { prevExpiry: _, ...legacy } = write
    const old = world(held({ batch: { ...stuckBatch(basePlan({ recordWrites: [legacy] })), source: 'old_system' } }))
    expect(await commitDoc201Import({ importId: 'b1' })).toEqual({ error: expect.stringContaining('put old dates back') })
    expect(old.rpcCalls).toEqual([])
  })

  // Failure caught: the person unticks after a failed save, confirms again, and the first ticks are saved silently.
  it('a second Confirm with other ticks than the staged plan is refused; Finish replays the plan', async () => {
    const batch = { ...stuckBatch(basePlan({ acceptedHeld: [tick] })), source: 'old_system' }
    const refused = world({ batch })
    expect(await commitDoc201Import({ importId: 'b1', acceptHeld: [] })).toEqual({ error: expect.stringContaining('Use Finish import'), unfinishedBlock: true })
    expect(refused.rpcCalls).toEqual([])
    world({ batch })
    expect(await commitDoc201Import({ importId: 'b1' })).toMatchObject({ ok: true })
  })
})

describe('the expired total counted after the save', () => {
  // Failure caught: a count that could not be read is stored and shown as "0 expired" (#829), or it turns the finished import into an error.
  it.each<[string, () => { count?: number; error?: unknown }]>([
    ['answers an error', () => ({ error: { code: '57014' } })],
    ['throws', () => { throw new TypeError('fetch failed') }],
    ['comes back without a number', () => ({})],
    ['comes back as NaN', () => ({ count: Number.NaN })],
  ])('stores null, not 0, and still commits when the count %s', async (_, expiredCount) => {
    const { chains } = world({ batch: stuckBatch(basePlan({})), expiredCount })
    const res = await commitDoc201Import({ importId: 'b1' })
    expect(res).toMatchObject({ ok: true, stats: { totalExpiredActiveScope: null } })
    const flip = chains.find((c) => isFlip(c.table, c.calls))!
    expect((callArgs(flip.calls, 'update') as any[])[0].stats.totalExpiredActiveScope).toBeNull()
  })
})
