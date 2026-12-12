import { describe, it, expect, vi, beforeEach } from 'vitest'

// ---- shared recording state ------------------------------------------------------------------
type Call = { table: string; op: 'select' | 'insert' | 'update' | 'delete'; cols?: string; payload?: Record<string, unknown>; filters: [string, string, unknown][]; returning: boolean; single: boolean }
const S = vi.hoisted(() => ({
  order: [] as string[],
  calls: [] as { table: string; op: string; cols?: string; payload?: Record<string, unknown>; filters: [string, string, unknown][]; returning: boolean; single: boolean }[],
  respond: null as null | ((c: unknown) => { data: unknown; error: unknown } | undefined),
}))

const revalidatePath = vi.fn((..._a: unknown[]) => { S.order.push('revalidate') })
vi.mock('next/cache', () => ({ revalidatePath: (...a: unknown[]) => revalidatePath(...a) }))

const logAuditEvent = vi.fn(async (..._a: unknown[]) => { S.order.push('audit') })
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: (...a: unknown[]) => logAuditEvent(...a),
  AUDIT_ACTIONS: { sa_payroll: {
    correction_requested: 'sa_payroll.correction_requested', correction_applied: 'sa_payroll.correction_applied',
    correction_reverted: 'sa_payroll.correction_reverted', correction_cancelled: 'sa_payroll.correction_cancelled',
  } },
}))

const rateGate = vi.fn(async (..._a: unknown[]) => { S.order.push('rate'); return { allowed: true } as { allowed: boolean } })
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: (...a: unknown[]) => rateGate(...a),
  rateLimitError: (_r: unknown, name: string) => ({ error: 'rate_limit_exceeded', message: `slow down (${name})`, retryAfter: 9 }),
}))

const ACTOR = 'user-admin'
const SA = 'emp-sa'
const SO = '5a000000-0000-4000-8000-000000000001'
const CID = 'c0000000-0000-4000-8000-000000000001'
const requireCorrectorTier = vi.fn(async (..._a: unknown[]): Promise<unknown> => { S.order.push('tier'); return { ok: true, actorId: ACTOR, admin: ADMIN } })
const assertNotOwnRecord = vi.fn(async (..._a: unknown[]): Promise<unknown> => { S.order.push('own'); return { ok: true } })
vi.mock('@/lib/sa-payroll/corrections/gate', () => ({
  requireCorrectorTier: (...a: unknown[]) => requireCorrectorTier(...a),
  assertNotOwnRecord: (...a: unknown[]) => assertNotOwnRecord(...a),
}))

// the admin client the gate hands back: a recording PostgREST stand-in (never throws, like the real one)
const adminClient = () => ({
  from(table: string) {
    const c: Call = { table, op: 'select', filters: [], returning: false, single: false }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const b: any = new Proxy({}, {
      get(_t, prop: string) {
        if (prop === 'then') {
          return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => {
            S.calls.push(c)
            S.order.push(`db:${table}:${c.op}`)
            return Promise.resolve(S.respond?.(c) ?? defaultRespond(c)).then(res, rej)
          }
        }
        return (...a: unknown[]) => {
          if (prop === 'select') { if (c.op === 'select') c.cols = a[0] as string; else c.returning = true }
          else if (prop === 'insert' || prop === 'update' || prop === 'delete') { c.op = prop; c.payload = a[0] as Record<string, unknown> }
          else if (prop === 'single' || prop === 'maybeSingle') c.single = true
          else c.filters.push([prop, a[0] as string, a[1]])
          return b
        }
      },
    })
    return b
  },
})

// PR 4b fixture edit (a): a stored request now carries the target_snapshot the fake preview reports (applyStoredRequest compares them)
const SNAPSHOT = { id: SO, submitted_at: '2026-05-05T00:00:00.000Z', type: 'start', status: 'on_duty', shift: 'DS', deleted: false }
const STORED = { id: CID, sa_id: SA, soundoff_id: SO, kind: 'add_end', proposed_at: '2026-05-05T11:00:00+00:00', reason: 'forgot to end', status: 'requested', requested_by: ACTOR, target_snapshot: SNAPSHOT }
function defaultRespond(c: Call): { data: unknown; error: unknown } {
  if (c.table === 'sa_soundoffs') return { data: { id: SO, sa_id: SA, deleted_at: null }, error: null }
  if (c.table === 'employees') {
    if (c.cols?.includes('full_name')) return { data: { full_name: 'Maria Santos' }, error: null }
    // loadOwnEmployeeIds(admin, requester): the employees whose login the requester IS (the SA has logins user-sa + user-sa-alias; ACTOR is none)
    const requester = /^user_id\.eq\.([^,]+)/.exec(String(c.filters.find((f) => f[0] === 'or')?.[1] ?? ''))?.[1]
    return { data: requester === 'user-sa' || requester === 'user-sa-alias' ? [{ id: SA }] : [], error: null }
  }
  if (c.table === 'sa_soundoff_corrections') {
    if (c.op === 'insert') return { data: { id: CID }, error: null }
    if (c.op === 'update') return { data: [{ id: CID }], error: null }
    if (c.op === 'delete') return { data: [{ id: CID }], error: null }
    return { data: STORED, error: null }
  }
  return { data: null, error: null }
}
const ADMIN = adminClient()

// preview + commit
const previewCorrection = vi.fn(async (..._a: unknown[]): Promise<unknown> => { S.order.push('preview'); return PREVIEW_OK })
const previewRevertFingerprint = vi.fn(async (..._a: unknown[]): Promise<unknown> => { S.order.push('revertFp'); return { ok: true, fingerprint: 'rfp-1', windows: [], warnings: [] } })
vi.mock('@/lib/sa-payroll/corrections/preview', () => ({
  previewCorrection: (...a: unknown[]) => previewCorrection(...a),
  previewRevertFingerprint: (...a: unknown[]) => previewRevertFingerprint(...a),
}))
// The real status mapper stays in play: tests feed RAW rpc replies, so the copy the caller sees is the shipped copy.
let applyRaw: unknown = { status: 'applied', windows: [{ start: '2026-05-01', end: '2026-05-15' }], created_soundoff_id: 'new-so' }
let revertRaw: unknown = { status: 'reverted', windows: [{ start: '2026-05-01', end: '2026-05-15' }] }
const commitApply = vi.fn()
const commitRevert = vi.fn()
vi.mock('@/lib/sa-payroll/corrections/commit', async (orig) => {
  const real = await orig<typeof import('@/lib/sa-payroll/corrections/commit')>()
  return {
    ...real,
    commitApply: (...a: unknown[]) => { S.order.push('commitApply'); commitApply(...a); return Promise.resolve(real.mapRpcResult(applyRaw, 'applied')) },
    commitRevert: (...a: unknown[]) => { S.order.push('commitRevert'); commitRevert(...a); return Promise.resolve(real.mapRpcResult(revertRaw, 'reverted')) },
  }
})

const PREVIEW_OK = {
  ok: true, fingerprint: 'fp-1',
  targetSnapshot: SNAPSHOT,
  target: { id: SO, sa_id: SA, submitted_at: '2026-05-05T00:00:00.000Z', type: 'start', status: 'on_duty', shift: 'DS', deleted_at: null },
  windows: [{ startDate: '2026-05-01', endDate: '2026-05-15' }],
  cells: [{ periodStart: '2026-05-01', periodEnd: '2026-05-15', periodCode: '2026-05A', openBefore: 2, openAfter: 1, workedMinsBefore: 0, workedMinsAfter: 720 }],
  timestamps: [],
}

import { bindFingerprintToTime } from '@/lib/sa-payroll/corrections/adjusted-fingerprint'
import {
  previewSoundoffCorrection, applySoundoffCorrection, revertSoundoffCorrection,
  cancelWaitingCorrection, previewWaitingCorrection, applyWaitingCorrection, previewRevertCorrection,
} from '@/app/dashboard/reports/admin/sa-payroll/correction-actions'

const LIST = '/dashboard/reports/admin/sa-payroll'
const OPEN = `${LIST}/open-duties`
const CORR = `${LIST}/corrections`
const DETAIL = `/dashboard/reports/securityassistant/soundoff/${SO}`
const paths = () => revalidatePath.mock.calls.map((c) => c[0])
const inputOf = (over: Record<string, unknown> = {}) => ({ soundoffId: SO, kind: 'add_end' as const, proposedLocal: '2026-05-05T19:00', reason: '  forgot to end  ', ...over })
const applyInput = (over: Record<string, unknown> = {}) => ({ ...inputOf(), expectedFingerprint: 'fp-1', ...over })
const writes = () => S.calls.filter((c) => c.op !== 'select')
const auditsOf = (action: string) => logAuditEvent.mock.calls.filter((c) => (c[0] as { action: string }).action === action).map((c) => c[0] as { action: string; resourceId?: string; metadata: Record<string, unknown> })

beforeEach(() => {
  S.order.length = 0
  S.calls.length = 0
  S.respond = null
  for (const m of [revalidatePath, logAuditEvent, rateGate, requireCorrectorTier, assertNotOwnRecord, previewCorrection, previewRevertFingerprint, commitApply, commitRevert]) m.mockClear()
  rateGate.mockImplementation(async () => { S.order.push('rate'); return { allowed: true } })
  requireCorrectorTier.mockImplementation(async () => { S.order.push('tier'); return { ok: true, actorId: ACTOR, admin: ADMIN } })
  assertNotOwnRecord.mockImplementation(async () => { S.order.push('own'); return { ok: true } })
  previewCorrection.mockImplementation(async () => { S.order.push('preview'); return PREVIEW_OK })
  previewRevertFingerprint.mockImplementation(async () => { S.order.push('revertFp'); return { ok: true, fingerprint: 'rfp-1', windows: [], warnings: [] } })
  applyRaw = { status: 'applied', windows: [{ start: '2026-05-01', end: '2026-05-15' }], created_soundoff_id: 'new-so' }
  revertRaw = { status: 'reverted', windows: [{ start: '2026-05-01', end: '2026-05-15' }] }
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

const ACTIONS: [string, (over?: Record<string, unknown>) => Promise<unknown>][] = [
  ['previewSoundoffCorrection', (o) => previewSoundoffCorrection(inputOf(o))],
  ['applySoundoffCorrection', (o) => applySoundoffCorrection(applyInput(o))],
  ['revertSoundoffCorrection', (o) => revertSoundoffCorrection({ correctionId: CID, reason: 'wrong person', ...o })],
  ['previewRevertCorrection', (o) => previewRevertCorrection({ correctionId: CID, ...o })],
  ['cancelWaitingCorrection', (o) => cancelWaitingCorrection({ correctionId: CID, ...o })],
  ['previewWaitingCorrection', (o) => previewWaitingCorrection({ correctionId: CID, ...o })],
  ['applyWaitingCorrection', (o) => applyWaitingCorrection({ correctionId: CID, expectedFingerprint: 'fp-1', ...o })],
]

describe('gates (every action)', () => {
  it.each(ACTIONS)('%s: a denied tier gate returns the error and touches nothing', async (_n, run) => {
    requireCorrectorTier.mockImplementation(async () => { S.order.push('tier'); return { ok: false, error: 'Only admins can correct SA sound-offs.' } })
    expect(await run()).toEqual({ error: 'Only admins can correct SA sound-offs.' })
    expect(S.order).toEqual(['tier'])
    expect(previewCorrection).not.toHaveBeenCalled()
    expect(commitApply).not.toHaveBeenCalled()
    expect(commitRevert).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it.each(ACTIONS)('%s: gate order is tier, THEN the target read, THEN the own-record check on that row\'s sa_id, THEN the rate gate', async (_n, run) => {
    await run()
    const head = S.order.slice(0, 4)
    expect(head[0]).toBe('tier')
    expect(head[1]).toMatch(/^db:(sa_soundoffs|sa_soundoff_corrections):select$/)
    expect(head.slice(2)).toEqual(['own', 'rate'])
    // the saId given to the own-record check is the one READ from the row, never one the client supplied
    expect(assertNotOwnRecord).toHaveBeenCalledWith({ actorId: ACTOR, admin: ADMIN }, SA)
  })

  it.each(ACTIONS)('%s: the own-record check uses the TARGET row\'s sa_id even if the client sends another saId', async (_n, run) => {
    await run({ saId: 'emp-client-lie' })
    expect(assertNotOwnRecord).toHaveBeenCalledTimes(1)
    expect(assertNotOwnRecord.mock.calls[0][1]).toBe(SA)
  })

  it.each(ACTIONS)('%s: your own record is refused before the rate gate, with nothing written', async (_n, run) => {
    assertNotOwnRecord.mockImplementation(async () => { S.order.push('own'); return { ok: false, error: "You can't correct your own sound-offs — another admin has to." } })
    expect(await run()).toEqual({ error: "You can't correct your own sound-offs — another admin has to." })
    expect(rateGate).not.toHaveBeenCalled()
    expect(writes()).toEqual([])
    expect(previewCorrection).not.toHaveBeenCalled()
    expect(commitApply).not.toHaveBeenCalled()
    expect(commitRevert).not.toHaveBeenCalled()
  })

  it.each(ACTIONS)('%s: a missing target is refused FIRST (no own-record check, no rate gate, nothing written)', async (_n, run) => {
    S.respond = (c) => ((c as Call).op === 'select' && ((c as Call).table === 'sa_soundoffs' || (c as Call).table === 'sa_soundoff_corrections') ? { data: null, error: null } : undefined)
    const out = await run() as { error: string }
    expect(out.error).toMatch(/no longer exists/)
    expect(assertNotOwnRecord).not.toHaveBeenCalled()
    expect(rateGate).not.toHaveBeenCalled()
    expect(writes()).toEqual([])
  })

  it.each(ACTIONS)('%s: a FAILED target read is an error, never a pass-through (and never the raw message)', async (_n, run) => {
    S.respond = (c) => ((c as Call).op === 'select' && ((c as Call).table === 'sa_soundoffs' || (c as Call).table === 'sa_soundoff_corrections') ? { data: null, error: { message: 'relation exploded SECRET', code: 'XX000' } } : undefined)
    const out = await run() as { error: string }
    expect(out.error).toBeTruthy()
    expect(out.error).not.toMatch(/SECRET|exploded/)
    expect(assertNotOwnRecord).not.toHaveBeenCalled()
    expect(writes()).toEqual([])
  })

  it.each(ACTIONS)('%s: rate limited -> the limiter\'s message, nothing written or previewed', async (_n, run) => {
    rateGate.mockResolvedValue({ allowed: false, retryAfter: 9 } as never)
    expect(await run()).toEqual({ error: 'slow down (sa_payroll_correction)' })
    expect(rateGate).toHaveBeenCalledWith('sa_payroll_correction', `user:${ACTOR}`, expect.objectContaining({ userId: ACTOR }))
    expect(writes()).toEqual([])
    expect(previewCorrection).not.toHaveBeenCalled()
    expect(commitApply).not.toHaveBeenCalled()
    expect(commitRevert).not.toHaveBeenCalled()
  })
})

describe('previewSoundoffCorrection', () => {
  it('returns a client preview (fingerprint, saName, cells) without internals, and writes nothing', async () => {
    const out = await previewSoundoffCorrection(inputOf()) as { preview: Record<string, unknown> }
    expect(out.preview).toMatchObject({
      fingerprint: 'fp-1', saId: SA, saName: 'Maria Santos', kind: 'add_end', proposedAt: '2026-05-05T11:00:00.000Z',
      cells: PREVIEW_OK.cells,
    })
    expect(out.preview).not.toHaveProperty('targetSnapshot')
    expect(out.preview).not.toHaveProperty('timestamps')
    expect(out.preview).not.toHaveProperty('windows')
    expect(writes()).toEqual([])
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('passes the saId READ FROM THE ROW and the converted instant to previewCorrection', async () => {
    await previewSoundoffCorrection(inputOf({ saId: 'client-lie' }))
    expect(previewCorrection).toHaveBeenCalledWith(ADMIN, { saId: SA, soundoffId: SO, kind: 'add_end', proposedAt: '2026-05-05T11:00:00.000Z', reason: 'forgot to end' }, expect.any(Number))
  })

  it('a refused preview is {error: message}', async () => {
    previewCorrection.mockResolvedValue({ ok: false, code: 'would_worsen', message: 'That fix would leave more open duties in 2026-05A than there are now.' })
    expect(await previewSoundoffCorrection(inputOf())).toEqual({ error: 'That fix would leave more open duties in 2026-05A than there are now.' })
  })

  it('a missing saName read degrades to a generic label, it does not block the preview', async () => {
    S.respond = (c) => ((c as Call).table === 'employees' ? { data: null, error: { message: 'x' } } : undefined)
    const out = await previewSoundoffCorrection(inputOf()) as { preview: { saName: string } }
    expect(out.preview.saName).toBe('This SA')
  })
})

describe('input handling (test 11)', () => {
  it('Manila 19:00 becomes 11:00Z (8h behind)', async () => {
    await previewSoundoffCorrection(inputOf({ proposedLocal: '2026-05-05T19:00' }))
    expect((previewCorrection.mock.calls[0][1] as { proposedAt: string }).proposedAt).toBe('2026-05-05T11:00:00.000Z')
  })
  it.each(['2026-05-05', 'tomorrow', '2026-13-45T99:99', ''])('an invalid local string %j -> error, no preview', async (bad) => {
    const out = await previewSoundoffCorrection(inputOf({ proposedLocal: bad })) as { error: string }
    expect(out.error).toMatch(/valid date and time|Enter the time/)
    expect(previewCorrection).not.toHaveBeenCalled()
  })
  it.each(['add_end', 'add_start', 'correct_time'] as const)('time kind %s with null -> error, no preview', async (kind) => {
    expect(await previewSoundoffCorrection(inputOf({ kind, proposedLocal: null }))).toEqual({ error: 'Enter the time.' })
    expect(previewCorrection).not.toHaveBeenCalled()
  })
  it('a non-time kind takes proposedAt null', async () => {
    await previewSoundoffCorrection(inputOf({ kind: 'trash', proposedLocal: null }))
    expect((previewCorrection.mock.calls[0][1] as { proposedAt: unknown }).proposedAt).toBeNull()
  })
  it('an unknown kind is refused', async () => {
    expect(await previewSoundoffCorrection(inputOf({ kind: 'delete_everything' }))).toEqual({ error: 'That fix is not available.' })
    expect(previewCorrection).not.toHaveBeenCalled()
  })
  it.each(['', '   ', '\t\n', '   '])('a reason that is empty after FULL whitespace trimming (%j) is refused before any read of the sound-offs', async (reason) => {
    expect(await applySoundoffCorrection(applyInput({ reason }))).toEqual({ error: 'Give a reason for the correction.' })
    expect(previewCorrection).not.toHaveBeenCalled()
    expect(writes()).toEqual([])
  })
  it('a reason over 500 characters is refused', async () => {
    const out = await applySoundoffCorrection(applyInput({ reason: 'x'.repeat(501) })) as { error: string }
    expect(out.error).toMatch(/500/)
    expect(writes()).toEqual([])
  })
})

describe('applySoundoffCorrection (direct fix)', () => {
  it('happy path: preview -> insert requested -> commitApply with the preview fingerprint -> audits -> revalidate', async () => {
    const out = await applySoundoffCorrection(applyInput())
    expect(out).toEqual({ ok: true, windows: [{ start: '2026-05-01', end: '2026-05-15' }] })

    const order = S.order.filter((x) => ['preview', 'db:sa_soundoff_corrections:insert', 'commitApply', 'audit', 'revalidate'].includes(x))
    expect(order.slice(0, 3)).toEqual(['preview', 'db:sa_soundoff_corrections:insert', 'commitApply'])
    expect(order.slice(3)).toEqual(['audit', 'audit', 'revalidate', 'revalidate', 'revalidate', 'revalidate'])

    const ins = S.calls.find((c) => c.op === 'insert')!
    expect(ins.table).toBe('sa_soundoff_corrections')
    expect(ins.payload).toEqual({
      sa_id: SA, soundoff_id: SO, kind: 'add_end', proposed_at: '2026-05-05T11:00:00.000Z', reason: 'forgot to end',
      status: 'requested', requested_by: ACTOR, target_snapshot: PREVIEW_OK.targetSnapshot,
    })
    expect(commitApply).toHaveBeenCalledWith(ADMIN, expect.objectContaining({ correctionId: CID, actorId: ACTOR, expectedFingerprint: 'fp-1' }))

    const req = auditsOf('sa_payroll.correction_requested')
    expect(req).toHaveLength(1)
    expect(req[0].metadata).toMatchObject({ direct: true, kind: 'add_end', soundoffId: SO, correctionId: CID })
    expect(req[0].metadata).not.toHaveProperty('cleanup')
    const app = auditsOf('sa_payroll.correction_applied')
    expect(app).toHaveLength(1)
    expect(app[0].metadata).toMatchObject({ correctionId: CID, kind: 'add_end', windows: [{ start: '2026-05-01', end: '2026-05-15' }], openBefore: 2, openAfter: 1 })
    expect(paths()).toEqual([LIST, OPEN, CORR, DETAIL])
    expect(writes().filter((c) => c.op === 'delete')).toEqual([])
  })

  it('a TRASH fix never revalidates the sound-off detail route (it would 404 and the action response would re-render it)', async () => {
    previewCorrection.mockResolvedValue({ ...PREVIEW_OK })
    await applySoundoffCorrection(applyInput({ kind: 'trash', proposedLocal: null }))
    expect(paths()).toEqual([LIST, OPEN, CORR])
    expect(paths()).not.toContain(DETAIL)
  })

  it.each(['correct_time', 'add_start', 'mark_day_off'] as const)('%s revalidates the detail route too', async (kind) => {
    await applySoundoffCorrection(applyInput({ kind, proposedLocal: kind === 'mark_day_off' ? null : '2026-05-05T19:00' }))
    expect(paths()).toContain(DETAIL)
  })

  it('a client fingerprint that differs from the server preview -> error, NO insert, no RPC', async () => {
    const out = await applySoundoffCorrection(applyInput({ expectedFingerprint: 'stale' })) as { error: string }
    expect(out.error).toMatch(/^Sound-offs changed — re-check/)
    expect(writes()).toEqual([])
    expect(commitApply).not.toHaveBeenCalled()
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('a refused preview -> {error: message}, no insert', async () => {
    previewCorrection.mockResolvedValue({ ok: false, code: 'settled_window', message: 'Period 2026-05A is already submitted — send it back first.' })
    expect(await applySoundoffCorrection(applyInput())).toEqual({ error: 'Period 2026-05A is already submitted — send it back first.' })
    expect(writes()).toEqual([])
    expect(commitApply).not.toHaveBeenCalled()
  })

  it('conflict -> the inserted row is deleted (id + status requested), the text returned, NO correction_applied audit', async () => {
    applyRaw = { status: 'conflict', detail: 'sound-offs changed' }
    const out = await applySoundoffCorrection(applyInput())
    expect(out).toEqual({ error: 'Sound-offs changed — re-check and try again.' })
    const del = S.calls.filter((c) => c.op === 'delete')
    expect(del).toHaveLength(1)
    expect(del[0].table).toBe('sa_soundoff_corrections')
    expect(del[0].filters).toEqual([['eq', 'id', CID], ['eq', 'status', 'requested']])
    expect(auditsOf('sa_payroll.correction_applied')).toEqual([])
    expect(auditsOf('sa_payroll.correction_requested')).toEqual([])
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it.each([
    ['submitted_window', { status: 'submitted_window', periods: ['2026-05A', '2026-05B'] }, /Period 2026-05A, 2026-05B is already submitted/],
    ['day_off_conflict', { status: 'day_off_conflict' }, /day-off/i],
    ['time_clash', { status: 'time_clash' }, /already has a sound-off at exactly that time/],
    ['invalid/time_in_future', { status: 'invalid', detail: 'time_in_future' }, /cannot be in the future/],
    ['forbidden', { status: 'forbidden' }, /Only an active admin/],
    ['own_record', { status: 'own_record' }, /your own sound-offs/],
    ['conflict/target changed', { status: 'conflict', detail: 'target changed' }, /sound-off changed/],
    ['conflict/target_missing', { status: 'conflict', detail: 'target_missing' }, /no longer exists/],
    ['conflict/correction moved', { status: 'conflict', detail: 'correction moved' }, /moved to another SA/],
  ])('%s: cleanup delete happens and the copy reaches the caller', async (_n, raw, re) => {
    applyRaw = raw
    const out = await applySoundoffCorrection(applyInput()) as { error: string }
    expect(out.error).toMatch(re)
    expect(S.calls.filter((c) => c.op === 'delete')).toHaveLength(1)
    expect(auditsOf('sa_payroll.correction_applied')).toEqual([])
  })

  it('insert fails with 23505 -> already-waiting error WITH the waiting request id, and no RPC', async () => {
    S.respond = (c) => {
      const k = c as Call
      if (k.table === 'sa_soundoff_corrections' && k.op === 'insert') return { data: null, error: { code: '23505', message: 'duplicate key' } }
      if (k.table === 'sa_soundoff_corrections' && k.op === 'select') return { data: { id: 'waiting-9' }, error: null }
      return undefined
    }
    expect(await applySoundoffCorrection(applyInput())).toEqual({ error: 'A correction request is already waiting for this sound-off.', waitingCorrectionId: 'waiting-9' })
    expect(commitApply).not.toHaveBeenCalled()
    const lookup = S.calls.find((c) => c.table === 'sa_soundoff_corrections' && c.op === 'select')!
    expect(lookup.filters).toEqual([['eq', 'soundoff_id', SO], ['eq', 'status', 'requested']])
  })

  it('23505 where the waiting row cannot be read back still says "already waiting" (no id)', async () => {
    S.respond = (c) => {
      const k = c as Call
      if (k.table === 'sa_soundoff_corrections' && k.op === 'insert') return { data: null, error: { code: '23505' } }
      if (k.table === 'sa_soundoff_corrections' && k.op === 'select') return { data: null, error: { message: 'boom' } }
      return undefined
    }
    expect(await applySoundoffCorrection(applyInput())).toEqual({ error: 'A correction request is already waiting for this sound-off.' })
  })

  it('any other insert error is a fixed message (never the raw text) and no RPC', async () => {
    S.respond = (c) => ((c as Call).op === 'insert' ? { data: null, error: { code: '42501', message: 'permission denied SECRET' } } : undefined)
    const out = await applySoundoffCorrection(applyInput()) as { error: string }
    expect(out.error).toMatch(/Couldn't save/)
    expect(out.error).not.toMatch(/SECRET|permission/)
    expect(commitApply).not.toHaveBeenCalled()
  })

  it('unavailable after the insert: the row is deleted too', async () => {
    applyRaw = { status: 'brand_new' }
    const out = await applySoundoffCorrection(applyInput()) as { error: string }
    expect(out.error).toMatch(/Couldn't confirm the result/)
    expect(S.calls.filter((c) => c.op === 'delete')).toHaveLength(1)
    expect(auditsOf('sa_payroll.correction_applied')).toEqual([])
  })

  it('a commitApply that THROWS still cleans up (no stranded request)', async () => {
    commitApply.mockImplementationOnce(() => { throw new Error('socket hang up SECRET') })
    const out = await applySoundoffCorrection(applyInput()) as { error: string }
    expect(out.error).not.toMatch(/SECRET/)
    expect(S.calls.filter((c) => c.op === 'delete')).toHaveLength(1)
  })

  it('F22: when the cleanup delete fails, a correction_requested audit row carries metadata.cleanup = "failed" and the error says a request may remain', async () => {
    applyRaw = { status: 'conflict', detail: 'target changed' }
    S.respond = (c) => ((c as Call).op === 'delete' ? { data: null, error: { message: 'delete blew up', code: 'XX000' } } : undefined)
    const out = await applySoundoffCorrection(applyInput()) as { error: string; waitingCorrectionId?: string }
    expect(out.error).toMatch(/waiting request may remain/i)
    expect(out.error).toMatch(/That sound-off changed/)
    expect(out.waitingCorrectionId).toBe(CID)
    const req = auditsOf('sa_payroll.correction_requested')
    expect(req).toHaveLength(1)
    expect(req[0].metadata).toMatchObject({ direct: true, cleanup: 'failed', correctionId: CID })
    expect(auditsOf('sa_payroll.correction_applied')).toEqual([])
  })

  it('race: a cancel that wins before the apply commits -> not_requested reads "That request was cancelled."', async () => {
    applyRaw = { status: 'not_requested' }
    expect(await applySoundoffCorrection(applyInput())).toEqual({ error: 'That request was cancelled.' })
    expect(auditsOf('sa_payroll.correction_applied')).toEqual([])
  })

  it('audit metadata carries no reason text and no email-like value (test 12)', async () => {
    await applySoundoffCorrection(applyInput({ reason: 'secret reason maria@example.com' }))
    for (const call of logAuditEvent.mock.calls) {
      const json = JSON.stringify(call[0])
      expect(json).not.toMatch(/secret reason|maria@example\.com|@/)
      expect(Object.keys((call[0] as { metadata: object }).metadata).sort()).not.toContain('reason')
    }
    expect(Object.keys(auditsOf('sa_payroll.correction_requested')[0].metadata).sort()).toEqual(['correctionId', 'direct', 'kind', 'saId', 'soundoffId'])
    expect(Object.keys(auditsOf('sa_payroll.correction_applied')[0].metadata).sort()).toEqual(['correctionId', 'kind', 'openAfter', 'openBefore', 'saId', 'soundoffId', 'windows'])
  })
})

describe('revertSoundoffCorrection', () => {
  const APPLIED_ROW = { id: CID, sa_id: SA, soundoff_id: SO, kind: 'add_end', status: 'applied', before: [], after: [{ id: 'new-so', submitted_at: '2026-05-05T11:00:00.000Z' }], target_snapshot: { id: SO, submitted_at: '2026-05-05T00:00:00.000Z' } }
  beforeEach(() => {
    S.respond = (c) => ((c as Call).table === 'sa_soundoff_corrections' && (c as Call).op === 'select' ? { data: APPLIED_ROW, error: null } : undefined)
  })

  it('recomputes the fingerprint SERVER-side from the stored correction, then commits, audits and revalidates', async () => {
    const out = await revertSoundoffCorrection({ correctionId: CID, reason: '  wrong person  ' })
    expect(out).toEqual({ ok: true })
    expect(previewRevertFingerprint).toHaveBeenCalledWith(ADMIN, { sa_id: SA, kind: 'add_end', before: [], after: APPLIED_ROW.after, target_snapshot: APPLIED_ROW.target_snapshot })
    expect(commitRevert).toHaveBeenCalledWith(ADMIN, { correctionId: CID, actorId: ACTOR, expectedFingerprint: 'rfp-1', reason: 'wrong person' })
    expect(S.order.indexOf('revertFp')).toBeLessThan(S.order.indexOf('commitRevert'))
    const a = auditsOf('sa_payroll.correction_reverted')
    expect(a).toHaveLength(1)
    expect(a[0].metadata).toEqual({ correctionId: CID, kind: 'add_end', soundoffId: SO, saId: SA })
    expect(JSON.stringify(a[0])).not.toMatch(/wrong person/)
    expect(paths()).toEqual([LIST, OPEN, CORR, DETAIL])
  })

  it('a client-supplied fingerprint is ignored (the type has none; extra keys never reach the RPC)', async () => {
    await revertSoundoffCorrection({ correctionId: CID, reason: 'r', expectedFingerprint: 'client' } as never)
    expect(commitRevert.mock.calls[0][1].expectedFingerprint).toBe('rfp-1')
  })

  it('a Trash correction\'s revert DOES revalidate the detail path (the page exists again)', async () => {
    S.respond = (c) => ((c as Call).table === 'sa_soundoff_corrections' && (c as Call).op === 'select' ? { data: { ...APPLIED_ROW, kind: 'trash' }, error: null } : undefined)
    await revertSoundoffCorrection({ correctionId: CID, reason: 'oops' })
    expect(paths()).toContain(DETAIL)
  })

  it.each(['', '   ', '  \t'])('a reason that is blank after full trimming (%j) is refused with no fingerprint read and no RPC', async (reason) => {
    expect(await revertSoundoffCorrection({ correctionId: CID, reason })).toEqual({ error: 'Give a reason for the revert.' })
    expect(previewRevertFingerprint).not.toHaveBeenCalled()
    expect(commitRevert).not.toHaveBeenCalled()
  })

  it('a reason over 500 characters is refused', async () => {
    const out = await revertSoundoffCorrection({ correctionId: CID, reason: 'y'.repeat(501) }) as { error: string }
    expect(out.error).toMatch(/500/)
    expect(commitRevert).not.toHaveBeenCalled()
  })

  it('a correction that is not applied is refused before any fingerprint read', async () => {
    S.respond = (c) => ((c as Call).table === 'sa_soundoff_corrections' && (c as Call).op === 'select' ? { data: { ...APPLIED_ROW, status: 'reverted' }, error: null } : undefined)
    const out = await revertSoundoffCorrection({ correctionId: CID, reason: 'r' }) as { error: string }
    expect(out.error).toMatch(/isn't in an applied state/)
    expect(previewRevertFingerprint).not.toHaveBeenCalled()
  })

  it('an unreadable fingerprint fails closed with the fixed unavailable copy, no RPC', async () => {
    previewRevertFingerprint.mockResolvedValue({ ok: false })
    const out = await revertSoundoffCorrection({ correctionId: CID, reason: 'r' }) as { error: string }
    expect(out.error).toMatch(/Couldn't check the sound-offs/)
    expect(commitRevert).not.toHaveBeenCalled()
  })

  it.each([
    ['later_correction', { status: 'later_correction' }, /later correction depends on this one/],
    ['conflict', { status: 'conflict', detail: 'sound-offs changed' }, /Sound-offs changed/],
    ['not_applied', { status: 'not_applied' }, /isn't in an applied state/],
    ['not_found', { status: 'not_found' }, /no longer exists/],
    ['forbidden', { status: 'forbidden' }, /Only an active admin/],
    ['own_record', { status: 'own_record' }, /your own sound-offs/],
    ['submitted_window', { status: 'submitted_window', periods: ['2026-05A'] }, /Period 2026-05A is already submitted/],
    ['unavailable', { status: 'who_knows' }, /Couldn't confirm the result/],
  ])('%s reaches the caller as short copy and nothing is audited or revalidated', async (_n, raw, re) => {
    revertRaw = raw
    const out = await revertSoundoffCorrection({ correctionId: CID, reason: 'r' }) as { error: string }
    expect(out.error).toMatch(re)
    expect(auditsOf('sa_payroll.correction_reverted')).toEqual([])
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('rows_changed names how many rows moved, never the ids', async () => {
    revertRaw = { status: 'rows_changed', ids: ['aaaaaaaa-1', 'bbbbbbbb-2'] }
    const out = await revertSoundoffCorrection({ correctionId: CID, reason: 'r' }) as { error: string }
    expect(out.error).toMatch(/Something changed these sound-offs after the fix/)
    expect(out.error).toMatch(/\b2 sound-offs\b/)
    expect(out.error).not.toMatch(/aaaaaaaa|bbbbbbbb/)
  })
})

describe('cancelWaitingCorrection (test 13)', () => {
  it('conditional requested -> cancelled update, audited, revalidates the Corrections page only', async () => {
    expect(await cancelWaitingCorrection({ correctionId: CID, reason: 'ignored' } as never)).toEqual({ ok: true })
    const upd = S.calls.find((c) => c.op === 'update')!
    expect(upd.table).toBe('sa_soundoff_corrections')
    expect(upd.payload).toMatchObject({ status: 'cancelled', decided_by: ACTOR })
    expect(upd.payload).toHaveProperty('decided_at')
    expect(upd.payload).toHaveProperty('decision_note')
    expect(upd.filters).toEqual([['eq', 'id', CID], ['eq', 'status', 'requested']])
    expect(upd.returning).toBe(true)
    const a = auditsOf('sa_payroll.correction_cancelled')
    expect(a).toHaveLength(1)
    expect(a[0].metadata).toEqual({ correctionId: CID, kind: 'add_end', soundoffId: SO, saId: SA })
    expect(paths()).toEqual([CORR])
  })

  it('0 rows affected -> "already handled", no audit, no revalidate', async () => {
    S.respond = (c) => ((c as Call).op === 'update' ? { data: [], error: null } : undefined)
    expect(await cancelWaitingCorrection({ correctionId: CID })).toEqual({ error: 'That request was already handled.' })
    expect(logAuditEvent).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('a row that is no longer requested is refused without an update attempt', async () => {
    S.respond = (c) => ((c as Call).table === 'sa_soundoff_corrections' && (c as Call).op === 'select' ? { data: { ...STORED, status: 'applied' }, error: null } : undefined)
    expect(await cancelWaitingCorrection({ correctionId: CID })).toEqual({ error: 'That request was already handled.' })
    expect(S.calls.filter((c) => c.op === 'update')).toEqual([])
  })

  it('an update error is a fixed message, never the raw text', async () => {
    S.respond = (c) => ((c as Call).op === 'update' ? { data: null, error: { message: 'kaboom SECRET' } } : undefined)
    const out = await cancelWaitingCorrection({ correctionId: CID }) as { error: string }
    expect(out.error).not.toMatch(/SECRET|kaboom/)
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it.each([['the SA\'s primary login', 'user-sa'], ['the SA\'s alias login', 'user-sa-alias']])('a request made by %s (a 4b request) is refused', async (_n, requester) => {
    S.respond = (c) => ((c as Call).table === 'sa_soundoff_corrections' && (c as Call).op === 'select' ? { data: { ...STORED, requested_by: requester }, error: null } : undefined)
    expect(await cancelWaitingCorrection({ correctionId: CID })).toEqual({ error: "Only the request flow can cancel an SA's own request." })
    expect(S.calls.filter((c) => c.op === 'update')).toEqual([])
  })

  it('fails CLOSED when the SA\'s logins cannot be read', async () => {
    S.respond = (c) => ((c as Call).table === 'employees' ? { data: null, error: { message: 'x' } } : undefined)
    const out = await cancelWaitingCorrection({ correctionId: CID }) as { error: string }
    expect(out.error).toMatch(/Could not confirm who made this request/)
    expect(S.calls.filter((c) => c.op === 'update')).toEqual([])
  })
})

describe('retry = previewWaitingCorrection + applyWaitingCorrection (test 14)', () => {
  it('preview rebuilds from the STORED fields (client sends only the id) and returns the stored values for display', async () => {
    const out = await previewWaitingCorrection({ correctionId: CID, kind: 'trash', reason: 'client' } as never) as { preview: { fingerprint: string }; stored: unknown }
    expect(previewCorrection).toHaveBeenCalledWith(ADMIN, { saId: SA, soundoffId: SO, kind: 'add_end', proposedAt: '2026-05-05T11:00:00.000Z', reason: 'forgot to end' }, expect.any(Number))
    expect(out.preview.fingerprint).toBe('fp-1')
    expect(out.stored).toEqual({ kind: 'add_end', proposedLocal: '2026-05-05T19:00', reason: 'forgot to end' })
    expect(writes()).toEqual([])
  })

  it('a stored non-time request displays proposedLocal null', async () => {
    S.respond = (c) => ((c as Call).table === 'sa_soundoff_corrections' && (c as Call).op === 'select' ? { data: { ...STORED, kind: 'trash', proposed_at: null }, error: null } : undefined)
    const out = await previewWaitingCorrection({ correctionId: CID }) as { stored: { proposedLocal: unknown } }
    expect(out.stored.proposedLocal).toBeNull()
  })

  it('a request that is no longer waiting cannot be previewed or applied', async () => {
    S.respond = (c) => ((c as Call).table === 'sa_soundoff_corrections' && (c as Call).op === 'select' ? { data: { ...STORED, status: 'applied' }, error: null } : undefined)
    expect(await previewWaitingCorrection({ correctionId: CID })).toEqual({ error: 'That request was already handled.' })
    expect(await applyWaitingCorrection({ correctionId: CID, expectedFingerprint: 'fp-1' })).toEqual({ error: 'That request was already handled.' })
    expect(commitApply).not.toHaveBeenCalled()
  })

  it('a refused preview (e.g. would_worsen) is {error} and the request row is KEPT', async () => {
    previewCorrection.mockResolvedValue({ ok: false, code: 'would_worsen', message: 'That fix would leave more open duties in 2026-05A than there are now.' })
    expect(await previewWaitingCorrection({ correctionId: CID })).toEqual({
      error: 'That fix would leave more open duties in 2026-05A than there are now.',
      code: 'would_worsen',
      stored: { kind: 'add_end', proposedLocal: '2026-05-05T19:00', reason: 'forgot to end' },
    })
    expect(await applyWaitingCorrection({ correctionId: CID, expectedFingerprint: 'fp-1' })).toEqual({ error: 'That fix would leave more open duties in 2026-05A than there are now.' })
    expect(writes()).toEqual([])
  })

  it('apply with the fingerprint the reviewer saw: commits with it, audits applied with retried = true, revalidates', async () => {
    const out = await applyWaitingCorrection({ correctionId: CID, expectedFingerprint: 'fp-1' })
    expect(out).toEqual({ ok: true, windows: [{ start: '2026-05-01', end: '2026-05-15' }] })
    expect(commitApply).toHaveBeenCalledWith(ADMIN, expect.objectContaining({ correctionId: CID, actorId: ACTOR, expectedFingerprint: 'fp-1' }))
    expect(auditsOf('sa_payroll.correction_applied')[0].metadata).toMatchObject({ retried: true, correctionId: CID, kind: 'add_end' })
    expect(auditsOf('sa_payroll.correction_requested')).toEqual([])
    expect(S.calls.filter((c) => c.op === 'insert')).toEqual([])
    expect(paths()).toEqual([LIST, OPEN, CORR, DETAIL])
  })

  it('commit failure KEEPS the row (a retry never deletes) and returns the message', async () => {
    applyRaw = { status: 'conflict', detail: 'target changed' }
    expect(await applyWaitingCorrection({ correctionId: CID, expectedFingerprint: 'fp-1' })).toEqual({ error: 'That sound-off changed — re-check and try again.' })
    expect(S.calls.filter((c) => c.op === 'delete')).toEqual([])
    expect(auditsOf('sa_payroll.correction_applied')).toEqual([])
  })

  it('a retried apply that finds the request already handled says so (not "cancelled")', async () => {
    applyRaw = { status: 'not_requested' }
    expect(await applyWaitingCorrection({ correctionId: CID, expectedFingerprint: 'fp-1' })).toEqual({ error: 'This request was already handled.' })
  })

  it('REPLAYED EARLIER START: a fingerprint captured before the replay does NOT commit; the fresh one does', async () => {
    // the preview the reviewer looked at: +720 min, fingerprint F-OLD
    const seen = { ...PREVIEW_OK, fingerprint: 'F-OLD' }
    previewCorrection.mockResolvedValueOnce(seen)
    const first = await previewWaitingCorrection({ correctionId: CID }) as { preview: { fingerprint: string; cells: { workedMinsAfter: number }[] } }
    expect(first.preview.fingerprint).toBe('F-OLD')
    expect(first.preview.cells[0].workedMinsAfter).toBe(720)

    // an earlier 06:00 Start is replayed: the same End now pairs 06:00 -> 20:00 (14 h) and the canonical row set changed
    const replayed = { ...PREVIEW_OK, fingerprint: 'F-NEW', cells: [{ ...PREVIEW_OK.cells[0], workedMinsAfter: 840 }] }
    previewCorrection.mockResolvedValue(replayed)
    const second = await previewWaitingCorrection({ correctionId: CID }) as { preview: { fingerprint: string; cells: { workedMinsAfter: number }[] } }
    expect(second.preview.fingerprint).not.toBe(first.preview.fingerprint)
    expect(second.preview.cells[0].workedMinsAfter).toBe(840)

    commitApply.mockClear()
    const stale = await applyWaitingCorrection({ correctionId: CID, expectedFingerprint: first.preview.fingerprint }) as { error: string }
    expect(stale.error).toBe('Sound-offs changed since you looked — open the preview again.')
    expect(commitApply).not.toHaveBeenCalled()

    const fresh = await applyWaitingCorrection({ correctionId: CID, expectedFingerprint: second.preview.fingerprint })
    expect(fresh).toMatchObject({ ok: true })
    expect(commitApply).toHaveBeenCalledTimes(1)
    expect(commitApply.mock.calls[0][1].expectedFingerprint).toBe('F-NEW')
  })

  it('recovery is allowed for any authorized corrector, including one who is not the requester', async () => {
    S.respond = (c) => ((c as Call).table === 'sa_soundoff_corrections' && (c as Call).op === 'select' ? { data: { ...STORED, requested_by: 'someone-else' }, error: null } : undefined)
    expect(await applyWaitingCorrection({ correctionId: CID, expectedFingerprint: 'fp-1' })).toMatchObject({ ok: true })
  })
})

describe('previewWaitingCorrection with a reviewer time (approve with a different time)', () => {
  it('previews the REVIEWER time (Manila local -> ISO), returns the time-bound token as the fingerprint and the edited proposedAt', async () => {
    const out = await previewWaitingCorrection({ correctionId: CID, reviewerProposedLocal: '2026-05-05T19:30' }) as { preview: { fingerprint: string; proposedAt: string } }
    expect(previewCorrection).toHaveBeenCalledWith(ADMIN, { saId: SA, soundoffId: SO, kind: 'add_end', proposedAt: '2026-05-05T11:30:00.000Z', reason: 'forgot to end' }, expect.any(Number))
    expect(out.preview.fingerprint).toBe(bindFingerprintToTime('fp-1', '2026-05-05T11:30:00.000Z'))
    expect(out.preview.proposedAt).toBe('2026-05-05T11:30:00.000Z')
    expect(writes()).toEqual([])
  })
  it('the SA own minute (19:00) is not a change: the plain fingerprint and the stored time come back', async () => {
    const out = await previewWaitingCorrection({ correctionId: CID, reviewerProposedLocal: '2026-05-05T19:00' }) as { preview: { fingerprint: string; proposedAt: string } }
    expect(out.preview.fingerprint).toBe('fp-1')
    expect(out.preview.proposedAt).toBe('2026-05-05T11:00:00.000Z')
  })
  it('garbage is timeInvalid and nothing is previewed; the stored proposal still comes back for display', async () => {
    expect(await previewWaitingCorrection({ correctionId: CID, reviewerProposedLocal: 'soon' })).toEqual({
      error: 'That date and time is not valid.', stored: { kind: 'add_end', proposedLocal: '2026-05-05T19:00', reason: 'forgot to end' },
    })
    expect(previewCorrection).not.toHaveBeenCalled()
  })
  it('a request with no time (trash) refuses a time', async () => {
    S.respond = (c) => ((c as Call).table === 'sa_soundoff_corrections' && (c as Call).op === 'select' ? { data: { ...STORED, kind: 'trash', proposed_at: null }, error: null } : undefined)
    expect(await previewWaitingCorrection({ correctionId: CID, reviewerProposedLocal: '2026-05-05T19:30' })).toMatchObject({ error: 'This fix does not take a time.' })
    expect(previewCorrection).not.toHaveBeenCalled()
  })
  it('the time is read AFTER the gates: a denied tier never reaches the parser', async () => {
    requireCorrectorTier.mockImplementation(async () => ({ ok: false, error: 'Only admins can correct SA sound-offs.' }))
    expect(await previewWaitingCorrection({ correctionId: CID, reviewerProposedLocal: '2026-05-05T19:30' })).toEqual({ error: 'Only admins can correct SA sound-offs.' })
    expect(previewCorrection).not.toHaveBeenCalled()
  })
})

describe('race: cancel vs the original attempt (test 15)', () => {
  it('cancel after the apply committed matches 0 rows', async () => {
    S.respond = (c) => ((c as Call).op === 'update' ? { data: [], error: null } : undefined)
    expect(await cancelWaitingCorrection({ correctionId: CID })).toEqual({ error: 'That request was already handled.' })
  })
})

// ---- fix round 1 ---------------------------------------------------------------------------------------------------

const corrSelect = (c: unknown) => (c as Call).table === 'sa_soundoff_corrections' && (c as Call).op === 'select'
/** First corrections read = the action's own row read; every later one = the reconcile read. */
const rowThenStatus = (first: unknown, later: { data: unknown; error: unknown }) => {
  let n = 0
  S.respond = (c) => (corrSelect(c) ? (++n === 1 ? { data: first, error: null } : later) : undefined)
}
const APPLIED_ROW_R1 = { id: CID, sa_id: SA, soundoff_id: SO, kind: 'add_end', status: 'applied', before: [], after: [], target_snapshot: { id: SO, submitted_at: '2026-05-05T00:00:00.000Z' } }
const UNKNOWN = "We couldn't confirm whether the fix was saved — check the Corrections page."

describe('reconcile an ambiguous (unavailable) commit', () => {
  beforeEach(() => { applyRaw = { status: 'brand_new' }; revertRaw = { status: 'brand_new' } })

  it('direct: unavailable but the row reads applied -> both audits, revalidation, success, and NO cleanup delete', async () => {
    S.respond = (c) => (corrSelect(c) ? { data: { status: 'applied', decided_by: ACTOR }, error: null } : undefined)
    expect(await applySoundoffCorrection(applyInput())).toEqual({ ok: true, windows: [{ start: '2026-05-01', end: '2026-05-15' }] })
    expect(auditsOf('sa_payroll.correction_requested')).toHaveLength(1)
    expect(auditsOf('sa_payroll.correction_requested')[0].metadata).toMatchObject({ direct: true })
    expect(auditsOf('sa_payroll.correction_applied')).toHaveLength(1)
    expect(paths()).toEqual([LIST, OPEN, CORR, DETAIL])
    expect(S.calls.filter((c) => c.op === 'delete')).toEqual([])
  })

  it('direct: the re-read itself fails -> revalidate, fixed message, no audit, no delete', async () => {
    S.respond = (c) => (corrSelect(c) ? { data: null, error: { message: 'down SECRET' } } : undefined)
    expect(await applySoundoffCorrection(applyInput())).toEqual({ error: UNKNOWN })
    expect(paths()).toEqual([LIST, OPEN, CORR, DETAIL])
    expect(logAuditEvent).not.toHaveBeenCalled()
    expect(S.calls.filter((c) => c.op === 'delete')).toEqual([])
  })

  it.each(['requested', 'cancelled'])('direct: unavailable and the row reads %s -> the existing failure path (cleanup, no applied audit)', async (status) => {
    S.respond = (c) => (corrSelect(c) ? { data: { status }, error: null } : undefined)
    const out = await applySoundoffCorrection(applyInput()) as { error: string }
    expect(out.error).toMatch(/Couldn't confirm the result — reopen the sound-off/)
    expect(S.calls.filter((c) => c.op === 'delete')).toHaveLength(1)
    expect(auditsOf('sa_payroll.correction_applied')).toEqual([])
  })

  it('the cleanup counts as done only when EXACTLY one row came back', async () => {
    applyRaw = { status: 'conflict', detail: 'target changed' }
    S.respond = (c) => ((c as Call).op === 'delete' ? { data: [], error: null } : undefined)
    const out = await applySoundoffCorrection(applyInput()) as { error: string }
    expect(out.error).toMatch(/waiting request may remain/)
    expect(auditsOf('sa_payroll.correction_requested')[0].metadata).toMatchObject({ cleanup: 'failed' })
    expect(S.calls.find((c) => c.op === 'delete')!.returning).toBe(true)
  })

  it('direct: a TRASH fix that ends unavailable points at the Corrections page, not the sound-off', async () => {
    S.respond = (c) => (corrSelect(c) ? { data: { status: 'requested' }, error: null } : undefined)
    const out = await applySoundoffCorrection(applyInput({ kind: 'trash', proposedLocal: null })) as { error: string }
    expect(out.error).toBe("Couldn't confirm the result — check the Corrections page before trying again.")
  })

  it('retry: unavailable but the row reads applied -> applied audit with retried, revalidation, success', async () => {
    rowThenStatus(STORED, { data: { status: 'applied', decided_by: ACTOR, reviewer_proposed_at: null, decision_note: null }, error: null })
    expect(await applyWaitingCorrection({ correctionId: CID, expectedFingerprint: 'fp-1' })).toEqual({ ok: true, windows: [{ start: '2026-05-01', end: '2026-05-15' }] })
    expect(auditsOf('sa_payroll.correction_applied')[0].metadata).toMatchObject({ retried: true })
    expect(paths()).toEqual([LIST, OPEN, CORR, DETAIL])
  })

  it('retry: re-read fails -> revalidate + fixed message, no audit', async () => {
    rowThenStatus(STORED, { data: null, error: { message: 'x' } })
    expect(await applyWaitingCorrection({ correctionId: CID, expectedFingerprint: 'fp-1' })).toEqual({ error: UNKNOWN })
    expect(paths()).toEqual([LIST, OPEN, CORR, DETAIL])
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('retry: unavailable and still requested -> kept, and the copy says Corrections page (the admin is not on the sound-off)', async () => {
    rowThenStatus(STORED, { data: { status: 'requested' }, error: null })
    expect(await applyWaitingCorrection({ correctionId: CID, expectedFingerprint: 'fp-1' })).toEqual({ error: "Couldn't confirm the result — check the Corrections page before trying again." })
    expect(S.calls.filter((c) => c.op === 'delete')).toEqual([])
  })

  it('revert: unavailable but the row reads reverted -> audit, revalidation (detail included), success', async () => {
    rowThenStatus(APPLIED_ROW_R1, { data: { status: 'reverted', reverted_by: ACTOR }, error: null })
    expect(await revertSoundoffCorrection({ correctionId: CID, reason: 'r' })).toEqual({ ok: true })
    expect(auditsOf('sa_payroll.correction_reverted')).toHaveLength(1)
    expect(paths()).toEqual([LIST, OPEN, CORR, DETAIL])
  })

  it('revert: re-read fails -> revalidate + fixed message, no audit', async () => {
    rowThenStatus(APPLIED_ROW_R1, { data: null, error: { message: 'x' } })
    expect(await revertSoundoffCorrection({ correctionId: CID, reason: 'r' })).toEqual({ error: UNKNOWN })
    expect(paths()).toEqual([LIST, OPEN, CORR, DETAIL])
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('revert: unavailable and still applied -> failure copy pointing at the Corrections page, nothing audited', async () => {
    rowThenStatus(APPLIED_ROW_R1, { data: { status: 'applied' }, error: null })
    expect(await revertSoundoffCorrection({ correctionId: CID, reason: 'r' })).toEqual({ error: "Couldn't confirm the result — check the Corrections page before trying again." })
    expect(logAuditEvent).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('a definite failure (conflict) is NOT reconciled: no extra status read', async () => {
    applyRaw = { status: 'conflict', detail: 'target changed' }
    await applySoundoffCorrection(applyInput())
    expect(S.calls.filter((c) => c.table === 'sa_soundoff_corrections' && c.op === 'select')).toEqual([])
  })
})

describe('non-time kinds ignore proposedLocal (item 2)', () => {
  it.each(['trash', 'mark_day_off'] as const)('%s with a non-empty proposedLocal inserts proposed_at null and previews with null', async (kind) => {
    await applySoundoffCorrection(applyInput({ kind, proposedLocal: '2026-05-05T19:00' }))
    expect(S.calls.find((c) => c.op === 'insert')!.payload).toMatchObject({ kind, proposed_at: null })
    expect((previewCorrection.mock.calls[0][1] as { proposedAt: unknown }).proposedAt).toBeNull()
  })
  it('even an unparseable proposedLocal on a non-time kind is ignored, not an error', async () => {
    const out = await previewSoundoffCorrection(inputOf({ kind: 'trash', proposedLocal: 'garbage' }))
    expect(out).toHaveProperty('preview')
  })
})

describe('previewRevertCorrection (item 3)', () => {
  const ROW = { id: CID, sa_id: SA, soundoff_id: SO, kind: 'correct_time', status: 'applied', before: [{ id: SO, submitted_at: '2026-05-05T00:00:00.000Z' }], after: [], target_snapshot: { id: SO } }
  beforeEach(() => { S.respond = (c) => (corrSelect(c) ? { data: ROW, error: null } : undefined) })

  it('passes the warnings through and never returns the fingerprint', async () => {
    previewRevertFingerprint.mockResolvedValue({ ok: true, fingerprint: 'rfp-secret', windows: [], warnings: ['Another sound-off now sits at that time.'] })
    const out = await previewRevertCorrection({ correctionId: CID })
    expect(out).toEqual({ warnings: ['Another sound-off now sits at that time.'] })
    expect(JSON.stringify(out)).not.toMatch(/rfp-secret/)
    expect(previewRevertFingerprint).toHaveBeenCalledWith(ADMIN, { sa_id: SA, kind: 'correct_time', before: ROW.before, after: [], target_snapshot: ROW.target_snapshot })
    expect(writes()).toEqual([])
    expect(commitRevert).not.toHaveBeenCalled()
  })
  it('gate denied -> nothing read', async () => {
    requireCorrectorTier.mockImplementation(async () => ({ ok: false, error: 'Only admins can correct SA sound-offs.' }))
    expect(await previewRevertCorrection({ correctionId: CID })).toEqual({ error: 'Only admins can correct SA sound-offs.' })
    expect(S.calls).toEqual([])
    expect(previewRevertFingerprint).not.toHaveBeenCalled()
  })
  it('a correction that is not applied -> the not-applied copy, no fingerprint read', async () => {
    S.respond = (c) => (corrSelect(c) ? { data: { ...ROW, status: 'reverted' }, error: null } : undefined)
    expect(await previewRevertCorrection({ correctionId: CID })).toEqual({ error: "This correction isn't in an applied state, so it can't be reverted." })
    expect(previewRevertFingerprint).not.toHaveBeenCalled()
  })
  it('an unreadable fingerprint fails closed', async () => {
    previewRevertFingerprint.mockResolvedValue({ ok: false })
    expect(await previewRevertCorrection({ correctionId: CID })).toEqual({ error: "Couldn't check the sound-offs right now — try again." })
  })
})

describe('input hardening (item 7)', () => {
  const RAW: [string, (a: unknown) => Promise<unknown>][] = [
    ['previewSoundoffCorrection', (a) => previewSoundoffCorrection(a as never)],
    ['applySoundoffCorrection', (a) => applySoundoffCorrection(a as never)],
    ['revertSoundoffCorrection', (a) => revertSoundoffCorrection(a as never)],
    ['previewRevertCorrection', (a) => previewRevertCorrection(a as never)],
    ['cancelWaitingCorrection', (a) => cancelWaitingCorrection(a as never)],
    ['previewWaitingCorrection', (a) => previewWaitingCorrection(a as never)],
    ['applyWaitingCorrection', (a) => applyWaitingCorrection(a as never)],
  ]
  const BAD: [string, unknown][] = [
    ['null', null], ['undefined', undefined], ['a string', 'x'], ['an empty object', {}],
    ['a non-uuid id', { soundoffId: 'not-a-uuid', correctionId: 'not-a-uuid' }],
    ['an array id', { soundoffId: [SO], correctionId: [CID] }],
    ['an id with a path tail', { soundoffId: SO + ',id.neq.x', correctionId: CID + ',id.neq.x' }],
  ]
  for (const [name, run] of RAW) {
    it.each(BAD)(name + ': %s -> the gone copy after the tier gate, with no DB round trip, no own-record check, no rate gate', async (_n, arg) => {
      const out = await run(arg) as { error: string }
      expect(out.error).toMatch(/no longer exists/)
      expect(S.order).toEqual(['tier'])
      expect(S.calls).toEqual([])
      expect(assertNotOwnRecord).not.toHaveBeenCalled()
      expect(rateGate).not.toHaveBeenCalled()
    })
  }
  it('the tier gate still runs FIRST for a malformed input', async () => {
    requireCorrectorTier.mockImplementation(async () => { S.order.push('tier'); return { ok: false, error: 'Only admins can correct SA sound-offs.' } })
    expect(await previewSoundoffCorrection(null as never)).toEqual({ error: 'Only admins can correct SA sound-offs.' })
  })
})

describe('ClientPreview carries saId; a refused stored preview still returns the stored proposal (item 4)', () => {
  it('previewSoundoffCorrection and previewWaitingCorrection both return saId', async () => {
    const a = await previewSoundoffCorrection(inputOf()) as { preview: { saId: string } }
    const b = await previewWaitingCorrection({ correctionId: CID }) as { preview: { saId: string } }
    expect(a.preview.saId).toBe(SA)
    expect(b.preview.saId).toBe(SA)
  })
})

// ---- follow-up: cleanup re-read + reconcile attribution -------------------------------------------------------------

describe('a 0-row cleanup delete re-reads the row before calling it stranded', () => {
  const zeroRowDelete = (reread: { data: unknown; error: unknown }) => {
    S.respond = (c) => ((c as Call).op === 'delete' ? { data: [], error: null } : corrSelect(c) ? reread : undefined)
  }
  it.each([
    ['cancelled meanwhile', { data: { status: 'cancelled' }, error: null }],
    ['applied by someone else', { data: { status: 'applied' }, error: null }],
    ['missing', { data: null, error: null }],
  ])('%s: nothing stranded -> plain failure copy, NO cleanup-failed audit, no "waiting request" text', async (_n, reread) => {
    applyRaw = { status: 'conflict', detail: 'target changed' }
    zeroRowDelete(reread)
    expect(await applySoundoffCorrection(applyInput())).toEqual({ error: 'That sound-off changed — re-check and try again.' })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
  it('a cancel that won keeps "That request was cancelled." (not_requested) and no stranded copy', async () => {
    applyRaw = { status: 'not_requested' }
    zeroRowDelete({ data: { status: 'cancelled' }, error: null })
    expect(await applySoundoffCorrection(applyInput())).toEqual({ error: 'That request was cancelled.' })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
  it('still requested -> stranded (cleanup-failed audit + waiting-request copy + id)', async () => {
    applyRaw = { status: 'conflict', detail: 'target changed' }
    zeroRowDelete({ data: { status: 'requested' }, error: null })
    const out = await applySoundoffCorrection(applyInput()) as { error: string; waitingCorrectionId?: string }
    expect(out.error).toMatch(/waiting request may remain/)
    expect(out.waitingCorrectionId).toBe(CID)
    expect(auditsOf('sa_payroll.correction_requested')[0].metadata).toMatchObject({ cleanup: 'failed' })
  })
  it('the re-read failing -> stranded', async () => {
    applyRaw = { status: 'conflict', detail: 'target changed' }
    zeroRowDelete({ data: null, error: { message: 'down' } })
    expect((await applySoundoffCorrection(applyInput()) as { error: string }).error).toMatch(/waiting request may remain/)
    expect(auditsOf('sa_payroll.correction_requested')[0].metadata).toMatchObject({ cleanup: 'failed' })
  })
})

describe('reconcile counts as THIS attempt only when decided_by / reverted_by is the actor', () => {
  beforeEach(() => { applyRaw = { status: 'brand_new' }; revertRaw = { status: 'brand_new' } })
  const HANDLED_COPY = 'That request was already handled.'

  it.each([['another admin', 'someone-else'], ['nobody recorded', null]])('direct: applied by %s -> handled copy, no audit, no delete, revalidated', async (_n, by) => {
    S.respond = (c) => (corrSelect(c) ? { data: { status: 'applied', decided_by: by }, error: null } : undefined)
    expect(await applySoundoffCorrection(applyInput())).toEqual({ error: HANDLED_COPY })
    expect(logAuditEvent).not.toHaveBeenCalled()
    expect(S.calls.filter((c) => c.op === 'delete')).toEqual([])
    expect(paths()).toEqual([LIST, OPEN, CORR, DETAIL])
  })
  it('retry: applied by another admin -> handled copy, no audit, revalidated', async () => {
    rowThenStatus(STORED, { data: { status: 'applied', decided_by: 'someone-else' }, error: null })
    expect(await applyWaitingCorrection({ correctionId: CID, expectedFingerprint: 'fp-1' })).toEqual({ error: HANDLED_COPY })
    expect(logAuditEvent).not.toHaveBeenCalled()
    expect(paths()).toEqual([LIST, OPEN, CORR, DETAIL])
  })
  it.each([['another admin', 'someone-else'], ['nobody recorded', null]])('revert: reverted by %s -> handled copy, no audit, revalidated', async (_n, by) => {
    rowThenStatus(APPLIED_ROW_R1, { data: { status: 'reverted', reverted_by: by }, error: null })
    expect(await revertSoundoffCorrection({ correctionId: CID, reason: 'r' })).toEqual({ error: HANDLED_COPY })
    expect(logAuditEvent).not.toHaveBeenCalled()
    expect(paths()).toEqual([LIST, OPEN, CORR, DETAIL])
  })
  it('revert: an applied row with decided_by = actor is NOT a revert (the status must be reverted)', async () => {
    rowThenStatus(APPLIED_ROW_R1, { data: { status: 'applied', decided_by: ACTOR, reverted_by: ACTOR }, error: null })
    expect(await revertSoundoffCorrection({ correctionId: CID, reason: 'r' })).toMatchObject({ error: expect.stringMatching(/check the Corrections page/) })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
})
