import { describe, it, expect, vi, beforeEach } from 'vitest'

// ── Mocks: the scan, the notice sender and the audit writer. The closures table, notices, audit rows,
//    app_settings and the RPC live in the fake client below, so the test sees what the job reads and stamps. ──
const { loadEndedStores, notifyAdmins, logAuditEventChecked } = vi.hoisted(() => ({
  loadEndedStores: vi.fn(),
  notifyAdmins: vi.fn(),
  logAuditEventChecked: vi.fn(),
}))
vi.mock('../auto-close', async (orig) => ({ ...(await orig<typeof import('../auto-close')>()), loadEndedStores }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins }))
vi.mock('@/lib/audit-log', async (orig) => ({ ...(await orig<typeof import('@/lib/audit-log')>()), logAuditEventChecked }))

import { runAutoClose, AUTO_CLOSE_RECONCILE_BATCH } from '../auto-close-run'
import { AUTO_CLOSE_RPC_ONLY_HOLD_TEXT } from '../auto-close'
import { SYSTEM_ACTOR_ID } from '@/lib/system-actor'

const TODAY = '2026-11-10'

type Row = Record<string, unknown>
type World = {
  closures: Row[]
  notices: Row[]
  audits: Row[]
  settings: Row[]
  detachments: Row[]
  /** per-table forced errors, e.g. { app_settings: { code: 'XX' } } */
  tableError: Record<string, { code?: string; message?: string }>
  /** closures UPDATE fails when set */
  stampError: boolean
  rpcCalls: Array<{ fn: string; args: Row }>
  /** what the RPC does for a detachment id; default: closes it */
  rpc: (args: { p_id: string; p_expected_last_end: string }) => { error?: unknown; data?: unknown }
  nextClosureId: number
  /** what detachment_auto_close_body_version() answers (the marker 20261122100100 installs); default: version 3 */
  marker: { data?: unknown; error?: unknown }
  markerCalls: number
}

function get(row: Row, col: string): unknown {
  if (col.includes('->>')) {
    const [c, k] = col.split('->>')
    return ((row[c] ?? {}) as Row)[k]
  }
  return row[col]
}

function fakeSb(w: World) {
  const tableRows = (t: string): Row[] =>
    ({ detachment_auto_closures: w.closures, admin_notifications: w.notices, audit_log: w.audits, app_settings: w.settings, detachments: w.detachments } as Record<string, Row[]>)[t] ?? []

  return {
    rpc: async (fn: string, args: Row) => {
      if (fn === 'detachment_auto_close_body_version') {
        w.markerCalls += 1
        return { data: w.marker.data ?? null, error: w.marker.error ?? null }
      }
      w.rpcCalls.push({ fn, args })
      const r = w.rpc(args as { p_id: string; p_expected_last_end: string })
      if (r.error) return { data: null, error: r.error }
      const rows = (r.data ?? []) as Row[]
      // a real close writes the closures row (notified_at / audit_logged_at NULL)
      for (const row of rows) {
        if (row.outcome === 'closed') {
          w.closures.push({
            id: w.nextClosureId++, detachment_id: args.p_id, batch_id: row.batch_id ?? null, previous_status: 'operational',
            last_end: args.p_expected_last_end, notified_at: null, audit_logged_at: null,
          })
        }
      }
      return { data: rows, error: null }
    },
    from: (table: string) => {
      const preds: Array<(r: Row) => boolean> = []
      let mode: 'select' | 'update' = 'select'
      let patch: Row = {}
      let limit = Infinity
      let orderDesc = false
      const run = () => {
        const forced = w.tableError[table]
        if (forced) return { data: null, error: forced }
        if (mode === 'update') {
          if (table === 'detachment_auto_closures' && w.stampError) return { data: null, error: { code: 'XX000' } }
          for (const r of tableRows(table)) if (preds.every((p) => p(r))) Object.assign(r, patch)
          return { data: null, error: null }
        }
        let rows = tableRows(table).filter((r) => preds.every((p) => p(r)))
        if (orderDesc) rows = [...rows].reverse()
        return { data: rows.slice(0, limit).map((r) => ({ ...r })), error: null }
      }
      const b: Record<string, unknown> = {}
      b.select = () => b
      b.update = (p: Row) => { mode = 'update'; patch = p; return b }
      b.eq = (c: string, v: unknown) => { preds.push((r) => get(r, c) === v); return b }
      b.is = (c: string, v: unknown) => { preds.push((r) => (get(r, c) ?? null) === v); return b }
      b.or = (expr: string) => {
        // only 'a.is.null,b.is.null'
        const cols = expr.split(',').map((p) => p.split('.')[0])
        preds.push((r) => cols.some((c) => (r[c] ?? null) === null))
        return b
      }
      b.order = (_c: string, o?: { ascending?: boolean }) => { orderDesc = o?.ascending === false; return b }
      b.limit = (n: number) => { limit = n; return b }
      b.maybeSingle = async () => {
        const r = run()
        return { data: r.error ? null : ((r.data as Row[])[0] ?? null), error: r.error }
      }
      b.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(run()).then(res, rej)
      return b
    },
  }
}

function newWorld(over: Partial<World> = {}): World {
  return {
    closures: [], notices: [], audits: [], settings: [],
    detachments: [{ id: 'd1', name: 'Store One' }, { id: 'd2', name: 'Store Two' }],
    tableError: {}, stampError: false, rpcCalls: [], nextClosureId: 1, marker: { data: 3 }, markerCalls: 0,
    rpc: () => ({ data: [{ outcome: 'closed', hold_key: null, batch_id: 'b1' }] }),
    ...over,
  }
}

const item = (id: string, name = `Store ${id}`, lastEnd = '2026-10-25') => ({ id, name, lastEnd, status: 'operational' })

const unfinished = (id: number, over: Row = {}): Row => ({
  id, detachment_id: 'd1', batch_id: 'b1', previous_status: 'operational', last_end: '2026-10-25',
  notified_at: null, audit_logged_at: null, ...over,
})

let world: World
beforeEach(() => {
  vi.clearAllMocks()
  world = newWorld()
  loadEndedStores.mockResolvedValue({ close: [], held: [] })
  // sender: inserts the notice row like the real helper (unique on closure_id), returns the row id
  notifyAdmins.mockImplementation(async (input: { type: string; payload: Row }) => {
    if (world.notices.some((n) => n.type === input.type && (n.payload as Row).closure_id === input.payload.closure_id)) {
      return { inAppExpected: true, inAppRowId: null } // 23505
    }
    const id = `n${world.notices.length + 1}`
    world.notices.push({ id, type: input.type, payload: input.payload })
    return { inAppExpected: true, inAppRowId: id }
  })
  logAuditEventChecked.mockImplementation(async (input: { action: string; resourceId: string }) => {
    world.audits.push({ id: `a${world.audits.length + 1}`, action: input.action, resource_id: input.resourceId })
    return true
  })
})

const run = () => runAutoClose(fakeSb(world), TODAY)

describe('runAutoClose — closing', () => {
  it('calls the RPC once per close item with lastEnd, then audits and notifies and stamps', async () => {
    loadEndedStores.mockResolvedValue({ close: [item('d1', 'Store One', '2026-10-25'), item('d2', 'Store Two', '2026-10-20')], held: [] })
    const r = await run()
    expect(world.rpcCalls).toEqual([
      { fn: 'auto_close_ended_detachment', args: { p_id: 'd1', p_expected_last_end: '2026-10-25' } },
      { fn: 'auto_close_ended_detachment', args: { p_id: 'd2', p_expected_last_end: '2026-10-20' } },
    ])
    expect(r).toMatchObject({ closed: 2, errors: 0, degraded: false, reconciled: 0, heldAtCommit: {}, heldAtScan: {} })
    expect(world.closures.every((c) => c.notified_at && c.audit_logged_at)).toBe(true)
    expect(world.notices).toHaveLength(2)
    expect(world.audits).toHaveLength(2)
    expect(logAuditEventChecked).toHaveBeenCalledWith(expect.objectContaining({
      action: 'detachment.auto_closed', resourceId: '1', actor: expect.objectContaining({ id: SYSTEM_ACTOR_ID, role: 'system' }),
    }))
  })

  it('sends the plain-English notice with the closure id in the payload', async () => {
    loadEndedStores.mockResolvedValue({ close: [item('d1', 'Store One')], held: [] })
    await run()
    expect(notifyAdmins).toHaveBeenCalledTimes(1)
    expect(notifyAdmins).toHaveBeenCalledWith(expect.objectContaining({
      type: 'detachment.auto_closed', detachmentId: 'd1', resourceType: 'detachment', title: 'Store closed automatically',
      body: "Store One's authorized manhours ended Oct 25, 2026 and no guards are posted there, so it was closed. If this is wrong, reopen it from the store page (Reactivate → it was a mistake).",
      payload: { closure_id: '1', detachment_id: 'd1', last_end: '2026-10-25' },
      // R1-F1: the next run re-sends the notice when the inbox row is missing; a stable key lets the provider dedupe it against a queued copy.
      idempotencyBase: 'detachment.auto_closed:1',
    }))
  })

  it('an RPC error is recorded and the loop continues with the next store', async () => {
    loadEndedStores.mockResolvedValue({ close: [item('d1'), item('d2')], held: [] })
    world.rpc = (a) => (a.p_id === 'd1'
      ? { error: { code: 'XX000', message: 'boom' } }
      : { data: [{ outcome: 'closed', hold_key: null, batch_id: 'b1' }] })
    const r = await run()
    expect(world.rpcCalls).toHaveLength(2)
    expect(r.closed).toBe(1)
    expect(r.errors).toBe(1)
    expect(r.degraded).toBe(true)
    expect(r.degradedDetail).toMatch(/errors/)
    expect(world.closures).toHaveLength(1)
    expect(world.closures[0].detachment_id).toBe('d2')
  })

  it('a busy answer (R7-B1: the store was being edited, nothing closed) counts under heldAtCommit.busy, is not an error, and writes nothing', async () => {
    loadEndedStores.mockResolvedValue({ close: [item('d1'), item('d2')], held: [] })
    world.rpc = () => ({ data: [{ outcome: 'held', hold_key: 'busy', batch_id: null }] })
    const r = await run()
    expect(r).toMatchObject({ closed: 0, errors: 0, degraded: false, heldAtCommit: { busy: 2 } })
    expect(logAuditEventChecked).not.toHaveBeenCalled()
    expect(notifyAdmins).not.toHaveBeenCalled()
    expect(world.closures).toHaveLength(0)
  })

  it('writer_guard_missing (R8-B1: #1803\'s guard is not installed) stops the run at the FIRST candidate, counts it once, is degraded with its own detail, and writes nothing', async () => {
    loadEndedStores.mockResolvedValue({ close: [item('d1'), item('d2'), item('d3')], held: [] })
    world.rpc = () => ({ data: [{ outcome: 'held', hold_key: 'writer_guard_missing', batch_id: null }] })
    const r = await run()
    expect(world.rpcCalls).toHaveLength(1)
    expect(r).toMatchObject({ closed: 0, errors: 1, degraded: true, heldAtCommit: { writer_guard_missing: 1 } })
    expect(r.degradedDetail).toBe(AUTO_CLOSE_RPC_ONLY_HOLD_TEXT.writer_guard_missing)
    expect(logAuditEventChecked).not.toHaveBeenCalled()
    expect(notifyAdmins).not.toHaveBeenCalled()
    expect(world.closures).toHaveLength(0)
  })

  it('a held outcome counts per hold key and writes no audit entry or notice', async () => {
    loadEndedStores.mockResolvedValue({
      close: [item('d1'), item('d2')],
      held: [{ id: 'd9', name: 'Held', lastEnd: '2026-11-08', reason: 'grace', detail: {} }],
    })
    world.rpc = (a) => ({ data: [{ outcome: 'held', hold_key: a.p_id === 'd1' ? 'guards_posted' : 'starts_after', batch_id: null }] })
    const r = await run()
    expect(r).toMatchObject({ closed: 0, errors: 0, degraded: false, heldAtCommit: { guards_posted: 1, starts_after: 1 }, heldAtScan: { grace: 1 } })
    expect(logAuditEventChecked).not.toHaveBeenCalled()
    expect(notifyAdmins).not.toHaveBeenCalled()
    expect(world.closures).toHaveLength(0)
  })

  it('a failed notice leaves notified_at NULL; the next run retries it exactly once and stamps it', async () => {
    loadEndedStores.mockResolvedValue({ close: [item('d1', 'Store One')], held: [] })
    notifyAdmins.mockResolvedValueOnce({ inAppExpected: true, inAppRowId: null }) // dropped insert, nothing landed
    const first = await run()
    expect(first.degraded).toBe(true)
    expect(world.closures[0].notified_at).toBeNull()
    expect(world.closures[0].audit_logged_at).not.toBeNull()

    loadEndedStores.mockResolvedValue({ close: [], held: [] })
    const second = await run()
    expect(second).toMatchObject({ reconciled: 1, errors: 0, degraded: false })
    expect(notifyAdmins).toHaveBeenCalledTimes(2) // first try + exactly one retry
    expect(world.notices).toHaveLength(1)
    expect(world.closures[0].notified_at).not.toBeNull()

    const third = await run()
    expect(third.reconciled).toBe(0)
    expect(notifyAdmins).toHaveBeenCalledTimes(2)
  })

  it('a failed stamp does not mark the step done (next run sees the existing notice and stamps it, no re-send)', async () => {
    loadEndedStores.mockResolvedValue({ close: [item('d1', 'Store One')], held: [] })
    world.stampError = true
    const first = await run()
    expect(first.degraded).toBe(true)
    expect(world.notices).toHaveLength(1)
    expect(world.closures[0].notified_at).toBeNull()

    world.stampError = false
    loadEndedStores.mockResolvedValue({ close: [], held: [] })
    const second = await run()
    expect(second.reconciled).toBe(1)
    expect(notifyAdmins).toHaveBeenCalledTimes(1) // not re-sent
    expect(logAuditEventChecked).toHaveBeenCalledTimes(1) // audit entry recognised too
    expect(world.closures[0].notified_at).not.toBeNull()
    expect(world.closures[0].audit_logged_at).not.toBeNull()
  })

  it('a failed audit write leaves audit_logged_at NULL and is retried next run', async () => {
    loadEndedStores.mockResolvedValue({ close: [item('d1', 'Store One')], held: [] })
    logAuditEventChecked.mockResolvedValueOnce(false)
    const first = await run()
    expect(first.degraded).toBe(true)
    expect(world.closures[0].audit_logged_at).toBeNull()
    expect(world.closures[0].notified_at).not.toBeNull()
    loadEndedStores.mockResolvedValue({ close: [], held: [] })
    const second = await run()
    expect(second.reconciled).toBe(1)
    expect(world.audits).toHaveLength(1)
    expect(world.closures[0].audit_logged_at).not.toBeNull()
  })

  it('a scan failure throws (after reconcile) so cron health records a failed run', async () => {
    world.closures.push(unfinished(1))
    loadEndedStores.mockRejectedValue(new Error('Auto-close read failed'))
    await expect(run()).rejects.toThrow('Auto-close read failed')
    expect(world.closures[0].notified_at).not.toBeNull() // reconcile ran first
    expect(world.rpcCalls).toHaveLength(0)
  })
})

describe('runAutoClose — reconcile', () => {
  it('picks up an interruption after the RPC (closure row exists, nothing stamped)', async () => {
    world.closures.push(unfinished(1))
    const r = await run()
    expect(r.reconciled).toBe(1)
    expect(world.notices).toHaveLength(1)
    expect(world.audits).toHaveLength(1)
    expect(world.closures[0].notified_at).not.toBeNull()
    expect(world.closures[0].audit_logged_at).not.toBeNull()
    expect(notifyAdmins).toHaveBeenCalledWith(expect.objectContaining({ body: expect.stringContaining("Store One's") }))
  })

  it('reconciles with the kill switch OFF, and reports skipped: disabled', async () => {
    world.settings.push({ key: 'detachment_auto_close_enabled', value: 'false' })
    world.closures.push(unfinished(1))
    loadEndedStores.mockResolvedValue({ close: [item('d2')], held: [] })
    const r = await run()
    expect(r).toMatchObject({ skipped: 'disabled', reconciled: 1, closed: 0, degraded: false })
    expect(world.rpcCalls).toHaveLength(0)
    expect(loadEndedStores).not.toHaveBeenCalled()
    expect(world.closures[0].notified_at).not.toBeNull()
  })

  it('reconciles when the kill-switch read FAILS, makes no new closures, and is degraded', async () => {
    world.tableError.app_settings = { code: 'XX000' }
    world.closures.push(unfinished(1))
    loadEndedStores.mockResolvedValue({ close: [item('d2')], held: [] })
    const r = await run()
    expect(r.degraded).toBe(true)
    expect(r.reconciled).toBe(1)
    expect(r.closed).toBe(0)
    expect(r.skipped).toBeUndefined()
    expect(world.rpcCalls).toHaveLength(0)
    expect(world.closures[0].notified_at).not.toBeNull()
  })

  it.each(['off', '0', 'no', 'disabled', 'flase', 'enabled'])('an unrecognised switch value %j: reconciles, makes no new closures, is degraded with the constant detail', async (value) => {
    world.settings.push({ key: 'detachment_auto_close_enabled', value })
    world.closures.push(unfinished(1))
    loadEndedStores.mockResolvedValue({ close: [item('d2')], held: [] })
    const r = await run()
    expect(r).toMatchObject({ degraded: true, reconciled: 1, closed: 0, errors: 1 })
    expect(r.skipped).toBeUndefined()
    expect(r.degradedDetail).toBe('The auto-close setting has an unrecognised value (use true or false); no new stores were closed.')
    expect(world.rpcCalls).toHaveLength(0)
    expect(loadEndedStores).not.toHaveBeenCalled()
    expect(world.closures[0].notified_at).not.toBeNull()
  })

  it('reconciles a row 20 days old (no age cutoff)', async () => {
    world.closures.push(unfinished(1, { closed_at: '2026-10-21T02:30:00Z' }))
    const r = await run()
    expect(r.reconciled).toBe(1)
    expect(world.notices).toHaveLength(1)
  })

  it('recognises an existing notice (insert landed, stamp failed) and does not send another', async () => {
    world.closures.push(unfinished(1, { audit_logged_at: '2026-11-09T18:31:00Z' }))
    world.notices.push({ id: 'n0', type: 'detachment.auto_closed', payload: { closure_id: '1' } })
    const r = await run()
    expect(notifyAdmins).not.toHaveBeenCalled()
    expect(r.reconciled).toBe(1)
    expect(world.notices).toHaveLength(1)
    expect(world.closures[0].notified_at).not.toBeNull()
  })

  it('a null row id because a concurrent run won the unique index: the re-check finds it, one notice, success', async () => {
    world.closures.push(unfinished(1, { audit_logged_at: '2026-11-09T18:31:00Z' }))
    notifyAdmins.mockImplementationOnce(async () => {
      world.notices.push({ id: 'n-winner', type: 'detachment.auto_closed', payload: { closure_id: '1' } }) // lands during our send
      return { inAppExpected: true, inAppRowId: null } // our insert hit 23505
    })
    const r = await run()
    expect(notifyAdmins).toHaveBeenCalledTimes(1)
    expect(world.notices).toHaveLength(1)
    expect(r).toMatchObject({ reconciled: 1, errors: 0, degraded: false })
    expect(world.closures[0].notified_at).not.toBeNull()
  })

  it('a notice kind that is switched off (nothing expected) counts as delivered', async () => {
    world.closures.push(unfinished(1, { audit_logged_at: '2026-11-09T18:31:00Z' }))
    notifyAdmins.mockResolvedValueOnce({ inAppExpected: false, inAppRowId: null })
    const r = await run()
    expect(r.reconciled).toBe(1)
    expect(world.closures[0].notified_at).not.toBeNull()
  })

  // #3168: a missing inbox row with the email already sent must not re-send the whole notice next run (a second email after the provider's 24 h window).
  it('inbox row missing but the email was handed off: the in-app leg alone is retried once; the row lands ⇒ done, no whole-notice re-send next run', async () => {
    world.closures.push(unfinished(1, { audit_logged_at: '2026-11-09T18:31:00Z' }))
    notifyAdmins.mockResolvedValueOnce({ inAppExpected: true, inAppRowId: null, emailSent: true })
    const r = await run()
    expect(r).toMatchObject({ reconciled: 1, errors: 0, degraded: false })
    expect(notifyAdmins).toHaveBeenCalledTimes(2)
    expect(notifyAdmins.mock.calls[1][0]).toMatchObject({ restrictChannels: ['in_app'] })
    expect(world.closures[0].notified_at).not.toBeNull()
    await run()
    expect(notifyAdmins).toHaveBeenCalledTimes(2)
  })

  it('inbox row missing, email handed off, and the in-app retry also fails: the notice stays owed (a queued email alone is not delivery)', async () => {
    world.closures.push(unfinished(1, { audit_logged_at: '2026-11-09T18:31:00Z' }))
    notifyAdmins.mockResolvedValueOnce({ inAppExpected: true, inAppRowId: null, emailSent: true })
    notifyAdmins.mockResolvedValueOnce({ inAppExpected: true, inAppRowId: null, emailSent: false })
    const r = await run()
    expect(r.degraded).toBe(true)
    expect(world.closures[0].notified_at).toBeNull()
  })

  it('inbox row missing and no email sent: no in-app-only retry, the notice is still owed', async () => {
    world.closures.push(unfinished(1, { audit_logged_at: '2026-11-09T18:31:00Z' }))
    notifyAdmins.mockResolvedValueOnce({ inAppExpected: true, inAppRowId: null, emailSent: false })
    const r = await run()
    expect(notifyAdmins).toHaveBeenCalledTimes(1)
    expect(r.degraded).toBe(true)
    expect(world.closures[0].notified_at).toBeNull()
  })

  it('handles at most 200 unfinished rows per run, oldest first; the rest next run', async () => {
    for (let i = 1; i <= 205; i++) world.closures.push(unfinished(i, { audit_logged_at: 'x' }))
    const first = await run()
    expect(AUTO_CLOSE_RECONCILE_BATCH).toBe(200)
    expect(first.reconciled).toBe(200)
    expect(world.closures.filter((c) => c.notified_at === null).map((c) => c.id)).toEqual([201, 202, 203, 204, 205])
    const second = await run()
    expect(second.reconciled).toBe(5)
    expect(world.closures.every((c) => c.notified_at !== null)).toBe(true)
    expect(world.notices).toHaveLength(205)
  })

  it('finished rows are left alone', async () => {
    world.closures.push(unfinished(1, { notified_at: 'x', audit_logged_at: 'y' }))
    const r = await run()
    expect(r.reconciled).toBe(0)
    expect(notifyAdmins).not.toHaveBeenCalled()
    expect(logAuditEventChecked).not.toHaveBeenCalled()
  })
})

describe('runAutoClose — installation probe and kill switch', () => {
  it('table not installed: skipped not_installed, no scan, no RPC, not degraded', async () => {
    world.tableError.detachment_auto_closures = { code: 'PGRST205', message: "Could not find the table 'public.detachment_auto_closures' in the schema cache" }
    loadEndedStores.mockResolvedValue({ close: [item('d1')], held: [] })
    const r = await run()
    expect(r.skipped).toBe('not_installed')
    expect(r.degraded).toBe(false)
    expect(r.closed).toBe(0)
    expect(world.rpcCalls).toHaveLength(0)
    expect(loadEndedStores).not.toHaveBeenCalled()
  })

  it('"relation does not exist" (42P01) is also not installed', async () => {
    world.tableError.detachment_auto_closures = { code: '42P01', message: 'relation "public.detachment_auto_closures" does not exist' }
    expect((await run()).skipped).toBe('not_installed')
  })

  it.each([
    ['PGRST202 (PostgREST schema cache)', { code: 'PGRST202', message: 'Could not find the function public.detachment_auto_close_body_version without parameters in the schema cache' }],
    ['42883 (undefined_function)', { code: '42883', message: 'function public.detachment_auto_close_body_version() does not exist' }],
  ])('R9-F1: the body-version marker is missing (%s) - the OLD function body is installed: skipped, degraded with its own detail, no scan, ZERO close RPC calls', async (_label, error) => {
    world.marker = { error }
    loadEndedStores.mockResolvedValue({ close: [item('d1'), item('d2')], held: [] })
    const r = await run()
    expect(r.skipped).toBe('not_installed')
    expect(r.degraded).toBe(true)
    expect(r.errors).toBe(1)
    expect(r.closed).toBe(0)
    expect(r.degradedDetail).toMatch(/20261122100100/)
    expect(world.rpcCalls).toHaveLength(0)
    expect(loadEndedStores).not.toHaveBeenCalled()
  })

  it.each([[2], [1], [0], [null], ['2'], [[]]])('R9-F1: a marker answering %j (not an integer >= 3) fails closed like a missing one', async (answer) => {
    world.marker = { data: answer }
    loadEndedStores.mockResolvedValue({ close: [item('d1')], held: [] })
    const r = await run()
    expect(r.skipped).toBe('not_installed')
    expect(r.degraded).toBe(true)
    expect(world.rpcCalls).toHaveLength(0)
  })

  it('R9-F1: any other marker error is degraded and closes nothing (no RPC loop)', async () => {
    world.marker = { error: { code: 'XX000', message: 'connection reset' } }
    loadEndedStores.mockResolvedValue({ close: [item('d1')], held: [] })
    const r = await run()
    expect(r.skipped).toBeUndefined()
    expect(r.degraded).toBe(true)
    expect(r.errors).toBeGreaterThan(0)
    expect(world.rpcCalls).toHaveLength(0)
  })

  it('R9-F1: the marker is checked once per run, a version >= 3 proceeds to the loop, and a later version also proceeds', async () => {
    loadEndedStores.mockResolvedValue({ close: [item('d1')], held: [] })
    expect((await run()).closed).toBe(1)
    expect(world.markerCalls).toBe(1)
    world = newWorld({ marker: { data: 4 } })
    expect((await run()).closed).toBe(1)
  })

  it('R9-F1: reconcile still finishes closures already committed (it never closes anything), THEN the marker stops the run before the kill switch and the scan', async () => {
    world.marker = { error: { code: 'PGRST202', message: 'missing' } }
    world.closures.push(unfinished(1))
    const r = await run()
    expect(r.reconciled).toBe(1)
    expect(r.skipped).toBe('not_installed')
    expect(world.rpcCalls).toHaveLength(0)
    expect(loadEndedStores).not.toHaveBeenCalled()
  })

  it('any other probe error is degraded and closes nothing', async () => {
    world.tableError.detachment_auto_closures = { code: 'XX000', message: 'connection reset' }
    const r = await run()
    expect(r.skipped).toBeUndefined()
    expect(r.degraded).toBe(true)
    expect(world.rpcCalls).toHaveLength(0)
  })

  it.each([['no row', []], ['"true"', ['true']], ['" TRUE "', [' TRUE ']], ['an empty value (the column default)', ['']]])('switch ON (%s) closes', async (_label, values) => {
    loadEndedStores.mockResolvedValue({ close: [item('d1')], held: [] })
    world = newWorld({ settings: (values as string[]).map((value) => ({ key: 'detachment_auto_close_enabled', value })) })
    const r = await run()
    expect(r.closed).toBe(1)
    expect(r.degraded).toBe(false)
  })
})
