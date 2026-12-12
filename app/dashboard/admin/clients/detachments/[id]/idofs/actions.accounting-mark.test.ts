// markIdofAccountingToday: null-only one-click accounting dates, judged by a final scoped re-read.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { requireAdmin, requireSectionEdit, revalidatePath, createClient, logAuditEvent } = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  requireSectionEdit: vi.fn(),
  revalidatePath: vi.fn(),
  createClient: vi.fn(),
  logAuditEvent: vi.fn(),
}))

vi.mock('@/lib/auth', () => ({ requireAdmin }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath }))
vi.mock('next/server', () => ({ after: (fn: () => void) => fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient }))
vi.mock('@/lib/allowance/tier-crossing-orchestrator', () => ({ snapshotStandards: vi.fn(), notifyAfterIDOFWrite: vi.fn() }))
vi.mock('@/lib/idof/accounting-notify', () => ({ notifyAccountingAfterIdofWrite: vi.fn(), idofCountsChanged: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent,
  AUDIT_ACTIONS: { idof: { hours_match: 'hours_match', hours_unmatch: 'hours_unmatch', accounting_mark: 'idof.accounting_mark' } },
}))

import { markIdofAccountingToday } from './actions'

const DET = '11111111-1111-4111-8111-111111111111'
const IDOF = '22222222-2222-4222-8222-222222222222'
const TODAY = '2026-10-30'
const GONE = 'This entry is no longer available. Refresh the page.'
const NOT_SAVED = "Couldn't save the accounting date. You may not have permission; refresh and try again."

type Row = {
  id: string
  detachment_id: string
  augmentation_report_id: string | null
  accounting_informed_at: string | null
  accounting_confirmed_at: string | null
  accounting_confirmed_by_name?: string | null
  /** The PostgREST embed the re-read asks for (profiles!accounting_informed_by). */
  informed_by_profile?: { full_name: string | null } | null
}
type Opts = {
  row?: Row | null
  ownershipReadError?: boolean
  rereadError?: boolean
  /** UPDATEs resolve with count 0 and change nothing (RLS-filtered write: the row stays readable). */
  filterWrites?: boolean
  /** The row is deleted right after the ownership read, before any UPDATE. */
  deleteAfterOwnershipRead?: boolean
  /** This column's UPDATE resolves with an error. */
  failColumn?: string
  /** After the confirmed UPDATE commits, another writer stamps informed (accounting-notify's auto-stamp). */
  interleaveInformedStamp?: string
}

const baseRow = (over: Partial<Row> = {}): Row => ({
  id: IDOF, detachment_id: DET, augmentation_report_id: null,
  accounting_informed_at: null, accounting_confirmed_at: null, ...over,
})

function makeDb(opts: Opts) {
  const state: { row: Row | null } = { row: 'row' in opts ? (opts.row ?? null) : baseRow() }
  const updates: { col: string; value: unknown; matched: boolean }[] = []
  const payloads: Record<string, unknown>[] = []
  let reads = 0
  function from() {
    let mode: 'read' | 'update' = 'read'
    let payload: Record<string, unknown> = {}
    const eqs: Record<string, unknown> = {}
    const nulls: string[] = []
    function resolve() {
      const r = state.row
      const scoped = r && Object.entries(eqs).every(([k, v]) => (r as Record<string, unknown>)[k] === v)
      if (mode === 'update') {
        const [col] = Object.keys(payload)
        if (opts.failColumn === col) return { data: null, error: { message: 'boom', code: 'XX000' }, count: null }
        const matched = !!scoped && !opts.filterWrites
          && nulls.every((n) => (r as Record<string, unknown>)[n] === null)
        updates.push({ col, value: payload[col], matched })
        payloads.push(payload)
        if (matched) {
          Object.assign(r as Record<string, unknown>, payload)
          if (col === 'accounting_confirmed_at' && opts.interleaveInformedStamp) {
            r!.accounting_informed_at = opts.interleaveInformedStamp
          }
        }
        return { data: null, error: null, count: matched ? 1 : 0 }
      }
      reads += 1
      if (reads === 1 && opts.ownershipReadError) return { data: null, error: { message: 'read failed', code: 'XX000' } }
      if (reads > 1 && opts.rereadError) return { data: null, error: { message: 'read failed', code: 'XX000' } }
      const out = scoped ? { ...r } : null
      if (reads === 1 && opts.deleteAfterOwnershipRead) state.row = null
      return { data: out, error: null }
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const q: any = {
      select: () => q,
      update: (p: Record<string, unknown>) => { mode = 'update'; payload = p; return q },
      eq: (k: string, v: unknown) => { eqs[k] = v; return q },
      is: (k: string, v: null) => { if (v === null) nulls.push(k); return q },
      maybeSingle: async () => resolve(),
      then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(resolve()).then(res, rej),
    }
    return q
  }
  return { state, updates, payloads, client: { from } }
}

function useDb(opts: Opts = {}) {
  const db = makeDb(opts)
  createClient.mockResolvedValue(db.client)
  return db
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-10-30T04:00:00Z'))
  requireAdmin.mockResolvedValue(undefined)
  requireSectionEdit.mockResolvedValue({ ok: true, access: { isAdmin: true } })
  logAuditEvent.mockResolvedValue(undefined)
})
afterEach(() => { vi.useRealTimers() })

describe('markIdofAccountingToday - refusals write nothing and audit nothing', () => {
  it('gate denied', async () => {
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    const db = useDb()
    expect(await markIdofAccountingToday(DET, IDOF, 'informed')).toEqual({ error: 'Read-only access for your classification' })
    expect(db.updates).toEqual([])
    expect(createClient).not.toHaveBeenCalled()
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('unknown kind', async () => {
    const db = useDb()
    const res = await markIdofAccountingToday(DET, IDOF, 'paid' as never)
    expect(res).toEqual({ error: 'Unknown accounting date.' })
    expect(db.updates).toEqual([])
  })

  it('malformed ids', async () => {
    const db = useDb()
    expect(await markIdofAccountingToday('x', IDOF, 'informed')).toEqual({ error: GONE })
    expect(await markIdofAccountingToday(DET, 'not-a-uuid', 'informed')).toEqual({ error: GONE })
    expect(db.updates).toEqual([])
  })

  it('report-owned row is refused', async () => {
    const db = useDb({ row: baseRow({ augmentation_report_id: 'r-1' }) })
    const res = await markIdofAccountingToday(DET, IDOF, 'informed')
    expect(res).toEqual({ error: expect.stringContaining('augmentation report') })
    expect(db.updates).toEqual([])
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('an id from another detachment is refused (reads are scoped by detachment_id)', async () => {
    const db = useDb({ row: baseRow({ detachment_id: '33333333-3333-4333-8333-333333333333' }) })
    expect(await markIdofAccountingToday(DET, IDOF, 'informed')).toEqual({ error: GONE })
    expect(db.updates).toEqual([])
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('fails closed on an ownership read error', async () => {
    const db = useDb({ ownershipReadError: true })
    expect(await markIdofAccountingToday(DET, IDOF, 'informed')).toEqual({ error: GONE })
    expect(db.updates).toEqual([])
  })
})

describe('markIdofAccountingToday - writes', () => {
  it('informed: stamps today (PHT), audits once, revalidates the detachment page', async () => {
    const db = useDb()
    const res = await markIdofAccountingToday(DET, IDOF, 'informed')
    expect(res).toEqual({ ok: true, changed: ['accounting_informed_at'], informed: TODAY, confirmed: null })
    expect(db.updates).toEqual([{ col: 'accounting_informed_at', value: TODAY, matched: true }])
    expect(logAuditEvent).toHaveBeenCalledTimes(1)
    expect(logAuditEvent).toHaveBeenCalledWith({
      action: 'idof.accounting_mark',
      resourceType: 'idof_entry',
      resourceId: IDOF,
      metadata: { detachment_id: DET, kind: 'informed', changed: ['accounting_informed_at'], dates: { accounting_informed_at: TODAY } },
    })
    expect(revalidatePath).toHaveBeenCalledWith(`/dashboard/admin/clients/detachments/${DET}`)
  })

  it('informed never overwrites an existing confirmed date', async () => {
    useDb({ row: baseRow({ accounting_confirmed_at: '2026-10-01' }) })
    const res = await markIdofAccountingToday(DET, IDOF, 'informed')
    expect(res).toEqual({ ok: true, changed: ['accounting_informed_at'], informed: TODAY, confirmed: '2026-10-01' })
  })

  it('confirmed with a blank informed fills both, confirmed first, one audit event', async () => {
    const db = useDb()
    const res = await markIdofAccountingToday(DET, IDOF, 'confirmed')
    expect(res).toEqual({ ok: true, changed: ['accounting_confirmed_at', 'accounting_informed_at'], informed: TODAY, confirmed: TODAY })
    expect(db.updates.map((u) => u.col)).toEqual(['accounting_confirmed_at', 'accounting_informed_at'])
    expect(logAuditEvent).toHaveBeenCalledTimes(1)
  })

  it('confirmed keeps an existing informed date (null-only)', async () => {
    const db = useDb({ row: baseRow({ accounting_informed_at: '2026-10-05' }) })
    const res = await markIdofAccountingToday(DET, IDOF, 'confirmed')
    expect(res).toEqual({ ok: true, changed: ['accounting_confirmed_at'], informed: '2026-10-05', confirmed: TODAY })
    expect(db.state.row?.accounting_informed_at).toBe('2026-10-05')
    expect(logAuditEvent).toHaveBeenCalledTimes(1)
    expect(logAuditEvent.mock.calls[0][0].metadata.changed).toEqual(['accounting_confirmed_at'])
  })

  it('already set: no-op success, nothing changed, no audit', async () => {
    useDb({ row: baseRow({ accounting_informed_at: '2026-10-05', accounting_confirmed_at: '2026-10-06' }) })
    const res = await markIdofAccountingToday(DET, IDOF, 'confirmed')
    expect(res).toEqual({ ok: true, changed: [], informed: '2026-10-05', confirmed: '2026-10-06' })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('PHT boundary: 23:30 UTC is already the next day in Manila', async () => {
    vi.setSystemTime(new Date('2026-10-30T23:30:00Z'))
    const db = useDb()
    const res = await markIdofAccountingToday(DET, IDOF, 'informed')
    expect(db.updates[0].value).toBe('2026-10-31')
    expect(res).toMatchObject({ ok: true, informed: '2026-10-31' })
  })
})

describe('markIdofAccountingToday - who sent it', () => {
  it('returns the stamped actor display name so the cell can paint it', async () => {
    useDb({ row: baseRow({ informed_by_profile: { full_name: 'Maria Santos' } }) })
    const res = await markIdofAccountingToday(DET, IDOF, 'informed')
    expect(res).toEqual({ ok: true, changed: ['accounting_informed_at'], informed: TODAY, confirmed: null, informedBy: 'Maria Santos' })
  })

  it('omits informedBy when the name is unknown (no profile)', async () => {
    useDb()
    const res = await markIdofAccountingToday(DET, IDOF, 'informed')
    expect(res).toMatchObject({ ok: true })
    expect(res).not.toHaveProperty('informedBy')
  })

  it('an already-set date still reports its stored actor (no-op success)', async () => {
    useDb({ row: baseRow({ accounting_informed_at: '2026-10-05', informed_by_profile: { full_name: 'Ron Tito' } }) })
    const res = await markIdofAccountingToday(DET, IDOF, 'informed')
    expect(res).toEqual({ ok: true, changed: [], informed: '2026-10-05', confirmed: null, informedBy: 'Ron Tito' })
  })

  it('the re-read selects the accounting dates plus the actor embed', async () => {
    const selects: string[] = []
    const db = makeDb({ row: baseRow() })
    const from = db.client.from
    createClient.mockResolvedValue({ from: () => { const q = from(); const sel = q.select; q.select = (c: string) => { selects.push(c); return sel() }; return q } })
    await markIdofAccountingToday(DET, IDOF, 'informed')
    expect(selects.at(-1)).toBe('accounting_informed_at, accounting_confirmed_at, accounting_confirmed_by_name, informed_by_profile:profiles!accounting_informed_by(full_name)')
  })
})

describe('markIdofAccountingToday - who at Accounting acknowledged it', () => {
  const NAME_TOO_LONG = '"Acknowledged by" is too long: use at most 120 characters.'

  it('confirmed with a name writes it in the SAME null-only UPDATE as the date and reports it back', async () => {
    const db = useDb()
    const res = await markIdofAccountingToday(DET, IDOF, 'confirmed', '  Ana Reyes ')
    expect(res).toEqual({ ok: true, changed: ['accounting_confirmed_at', 'accounting_informed_at'], informed: TODAY, confirmed: TODAY, confirmedByName: 'Ana Reyes' })
    expect(db.payloads[0]).toEqual({ accounting_confirmed_at: TODAY, accounting_confirmed_by_name: 'Ana Reyes' })
    expect(db.payloads[1]).toEqual({ accounting_informed_at: TODAY })
  })

  it('never logs the name itself, only that one was recorded', async () => {
    useDb()
    await markIdofAccountingToday(DET, IDOF, 'confirmed', 'Ana Reyes')
    const metadata = logAuditEvent.mock.calls[0][0].metadata
    expect(metadata.confirmedByNameSet).toBe(true)
    expect(JSON.stringify(logAuditEvent.mock.calls)).not.toContain('Ana Reyes')
  })

  it('no name (or blank) writes only the date and sets no flag', async () => {
    const db = useDb()
    const res = await markIdofAccountingToday(DET, IDOF, 'confirmed', '   ')
    expect(res).not.toHaveProperty('confirmedByName')
    expect(db.payloads[0]).toEqual({ accounting_confirmed_at: TODAY })
    expect(logAuditEvent.mock.calls[0][0].metadata).not.toHaveProperty('confirmedByNameSet')
  })

  it('over 120 characters is refused before any write or audit', async () => {
    const db = useDb()
    expect(await markIdofAccountingToday(DET, IDOF, 'confirmed', 'x'.repeat(121))).toEqual({ error: NAME_TOO_LONG })
    expect(db.updates).toEqual([])
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('exactly 120 characters is accepted', async () => {
    useDb()
    expect(await markIdofAccountingToday(DET, IDOF, 'confirmed', 'x'.repeat(120))).toMatchObject({ ok: true })
  })

  it('"informed" ignores a supplied name', async () => {
    const db = useDb()
    const res = await markIdofAccountingToday(DET, IDOF, 'informed', 'Ana Reyes')
    expect(res).not.toHaveProperty('confirmedByName')
    expect(db.payloads).toEqual([{ accounting_informed_at: TODAY }])
  })

  it('an already-acknowledged line keeps its name: the null-only UPDATE matches nothing and the stored name is reported', async () => {
    const db = useDb({ row: baseRow({ accounting_informed_at: '2026-10-05', accounting_confirmed_at: '2026-10-06', accounting_confirmed_by_name: 'Ron Tito' }) })
    const res = await markIdofAccountingToday(DET, IDOF, 'confirmed', 'Ana Reyes')
    expect(res).toEqual({ ok: true, changed: [], informed: '2026-10-05', confirmed: '2026-10-06', confirmedByName: 'Ron Tito' })
    expect(db.state.row?.accounting_confirmed_by_name).toBe('Ron Tito')
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
})

describe('markIdofAccountingToday - judged by the final re-read', () => {
  it('row deleted between the ownership read and the update: refresh message, no audit', async () => {
    useDb({ deleteAfterOwnershipRead: true })
    expect(await markIdofAccountingToday(DET, IDOF, 'informed')).toEqual({ error: GONE })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('re-read error: refresh message', async () => {
    useDb({ rereadError: true })
    expect(await markIdofAccountingToday(DET, IDOF, 'informed')).toEqual({ error: GONE })
  })

  it('write filtered (count 0) but the row is still readable: permission error with the real dates, no audit', async () => {
    useDb({ filterWrites: true, row: baseRow({ accounting_confirmed_at: '2026-10-06' }) })
    const res = await markIdofAccountingToday(DET, IDOF, 'informed')
    expect(res).toEqual({ error: NOT_SAVED, informed: null, confirmed: '2026-10-06' })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('another writer stamps informed first (accounting-notify): success, only our column is claimed and audited', async () => {
    useDb({ interleaveInformedStamp: '2026-10-30' })
    const res = await markIdofAccountingToday(DET, IDOF, 'confirmed')
    expect(res).toEqual({ ok: true, changed: ['accounting_confirmed_at'], informed: '2026-10-30', confirmed: TODAY })
    expect(logAuditEvent.mock.calls[0][0].metadata.changed).toEqual(['accounting_confirmed_at'])
  })

  it('partial failure: confirmed committed, informed errored -> audited once, error carries the real dates; a retry does not re-audit', async () => {
    const db = useDb({ failColumn: 'accounting_informed_at' })
    const first = await markIdofAccountingToday(DET, IDOF, 'confirmed')
    expect(first).toEqual({ error: NOT_SAVED, informed: null, confirmed: TODAY })
    expect(logAuditEvent).toHaveBeenCalledTimes(1)
    expect(logAuditEvent.mock.calls[0][0].metadata.changed).toEqual(['accounting_confirmed_at'])

    // Retry with informed healthy again: confirmed matches 0 rows (already set), informed lands.
    const retryDb = makeDb({ row: db.state.row })
    createClient.mockResolvedValue(retryDb.client)
    const retry = await markIdofAccountingToday(DET, IDOF, 'confirmed')
    expect(retry).toEqual({ ok: true, changed: ['accounting_informed_at'], informed: TODAY, confirmed: TODAY })
    expect(logAuditEvent).toHaveBeenCalledTimes(2)
    expect(logAuditEvent.mock.calls[1][0].metadata.changed).toEqual(['accounting_informed_at'])
  })

  it('a first-column error writes nothing, audits nothing, and does not return ok', async () => {
    useDb({ failColumn: 'accounting_confirmed_at' })
    const res = await markIdofAccountingToday(DET, IDOF, 'confirmed')
    expect(res).toEqual({ error: NOT_SAVED, informed: null, confirmed: null })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
})
