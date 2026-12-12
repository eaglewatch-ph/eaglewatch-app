import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// FU-2: the admin's Trash of SA sound-offs goes through the guarded RPC. The REAL commitGuardedTrash / callRpc / status mapper run
// over a stubbed `admin.rpc`; the period + canonical reads are faked.
const readSaPeriods = vi.fn()
vi.mock('@/lib/sa-payroll/periods', async (orig) => ({ ...(await orig<typeof import('@/lib/sa-payroll/periods')>()), readSaPeriods: (...a: unknown[]) => readSaPeriods(...a) }))
const loadCanonicalRows = vi.fn()
vi.mock('@/lib/sa-payroll/corrections/canonical', () => ({ loadCanonicalRows: (...a: unknown[]) => loadCanonicalRows(...a) }))
const settledPeriodsForInstants = vi.fn()
vi.mock('@/lib/sa-payroll/corrections/settled-window', () => ({ settledPeriodsForInstants: (...a: unknown[]) => settledPeriodsForInstants(...a) }))
const trashedByActor = vi.fn()
vi.mock('@/lib/sa-payroll/corrections/guarded-trash', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/corrections/guarded-trash')>()),
  trashedByActor: (...a: unknown[]) => trashedByActor(...a),
}))

import { adminTrashSoundoffs, ADMIN_TRASH_READ_FAILED, ADMIN_TRASH_UNCONFIRMED } from '@/lib/sa-payroll/corrections/admin-trash'

const PERIODS = [{ id: 'p1', period_code: '0926', start_date: '2026-05-01', end_date: '2026-05-15', batch_number: 1 }]
const PERIODS_READ = PERIODS
const row = (id: string, sa = 'sa1', at = '2026-05-10T03:00:00Z') => ({ id, sa_id: sa, submitted_at: at })
const trashed = (n: number) => ({ data: { status: 'trashed', count: n, windows: [{ start: '2026-05-01', end: '2026-05-15' }] }, error: null })
const rpcOf = (...replies: unknown[]) => {
  const rpc = vi.fn()
  for (const r of replies) rpc.mockImplementationOnce(() => Promise.resolve(r))
  return { rpc, admin: { rpc } as never }
}

let errSpy: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  readSaPeriods.mockReset().mockResolvedValue({ ok: true, periods: PERIODS })
  loadCanonicalRows.mockReset().mockResolvedValue([])
  trashedByActor.mockReset()
  settledPeriodsForInstants.mockReset().mockResolvedValue({ ok: true, codes: [] })
})
afterEach(() => { errSpy.mockRestore() })

describe('adminTrashSoundoffs', () => {
  it('sends one row to the guarded RPC with the actor, SA, instants, fingerprint and a reason', async () => {
    const { rpc, admin } = rpcOf(trashed(1))
    expect(await adminTrashSoundoffs(admin, 'admin-1', [row('a')])).toEqual({ ok: true, count: 1, movedIds: ['a'] })
    expect(rpc).toHaveBeenCalledTimes(1)
    const [fn, args] = rpc.mock.calls[0]
    expect(fn).toBe('trash_sa_soundoffs_guarded')
    expect(args).toMatchObject({ p_actor: 'admin-1', p_sa_id: 'sa1', p_ids: ['a'], p_ts: ['2026-05-10T03:00:00Z'], p_reason: 'admin trash' })
    expect(typeof args.p_expected_fingerprint).toBe('string')
    expect(args.p_expected_fingerprint.length).toBeGreaterThan(0)
  })

  it('a settled period is REFUSED with 4a\'s copy and the period codes; nothing else is sent', async () => {
    const { rpc, admin } = rpcOf({ data: { status: 'submitted_window', periods: ['0926'] }, error: null })
    const res = await adminTrashSoundoffs(admin, 'admin-1', [row('a')])
    expect(res).toEqual({ ok: false, code: 'payroll_submitted', error: 'Period 0926 is already submitted — send it back first.', periods: ['0926'], trashed: 0, movedIds: [] })
    expect(rpc).toHaveBeenCalledTimes(1)
  })

  it('PRE-PASS: a LATER SA group sitting in a settled period refuses the whole batch before ANY row moves', async () => {
    settledPeriodsForInstants.mockImplementation(async (_a: unknown, saId: string) => ({ ok: true, codes: saId === 'sa2' ? ['0926'] : [] }))
    const { rpc, admin } = rpcOf(trashed(1), trashed(1))
    const res = await adminTrashSoundoffs(admin, 'admin-1', [row('a'), row('b', 'sa2')])
    expect(res).toEqual({ ok: false, code: 'payroll_submitted', error: 'Period 0926 is already submitted — send it back first.', periods: ['0926'], trashed: 0, movedIds: [] })
    expect(rpc).not.toHaveBeenCalled()
    expect(settledPeriodsForInstants).toHaveBeenCalledWith(expect.anything(), 'sa1', ['2026-05-10T03:00:00Z'], PERIODS)
    expect(settledPeriodsForInstants).toHaveBeenCalledWith(expect.anything(), 'sa2', ['2026-05-10T03:00:00Z'], PERIODS)
  })

  it('PRE-PASS reads the period list ONCE for the whole batch and hands it to every SA\'s check (no N+1)', async () => {
    const { admin } = rpcOf(trashed(1), trashed(1), trashed(1))
    await adminTrashSoundoffs(admin, 'admin-1', [row('a'), row('b', 'sa2'), row('c', 'sa3')])
    expect(readSaPeriods).toHaveBeenCalledTimes(1)
    expect(settledPeriodsForInstants).toHaveBeenCalledTimes(3)
    for (const call of settledPeriodsForInstants.mock.calls) expect(call[3]).toBe(PERIODS_READ)
  })

  it('PRE-PASS: the period codes of every settled SA are merged and sorted', async () => {
    settledPeriodsForInstants.mockImplementation(async (_a: unknown, saId: string) => ({ ok: true, codes: saId === 'sa1' ? ['0927'] : ['0926'] }))
    const { rpc, admin } = rpcOf()
    expect(await adminTrashSoundoffs(admin, 'admin-1', [row('a'), row('b', 'sa2')])).toMatchObject({ periods: ['0926', '0927'] })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('PRE-PASS FAIL CLOSED: an unreadable settled check refuses before any RPC', async () => {
    settledPeriodsForInstants.mockResolvedValue({ ok: false })
    const { rpc, admin } = rpcOf()
    expect(await adminTrashSoundoffs(admin, 'admin-1', [row('a')])).toMatchObject({ ok: false, code: 'trash_failed', error: ADMIN_TRASH_READ_FAILED, trashed: 0 })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('groups per SA and chunks at the RPC limit of 10 ids', async () => {
    const { rpc, admin } = rpcOf(trashed(10), trashed(2), trashed(1))
    const rows = [...Array.from({ length: 12 }, (_, i) => row(`a${i}`)), row('b0', 'sa2')]
    expect(await adminTrashSoundoffs(admin, 'admin-1', rows)).toEqual({ ok: true, count: 13, movedIds: [...Array.from({ length: 12 }, (_, i) => `a${i}`), 'b0'] })
    expect(rpc.mock.calls.map(([, a]) => [a.p_sa_id, a.p_ids.length])).toEqual([['sa1', 10], ['sa1', 2], ['sa2', 1]])
  })

  it('reads the canonical set per call (the fingerprint covers the windows of THAT chunk)', async () => {
    const { admin } = rpcOf(trashed(1))
    await adminTrashSoundoffs(admin, 'admin-1', [row('a')])
    expect(loadCanonicalRows).toHaveBeenCalledWith(admin, 'sa1', [{ startDate: '2026-05-01', endDate: '2026-05-15' }])
  })

  it('a sound-off outside every seeded period still goes to the RPC (no window to read)', async () => {
    const { rpc, admin } = rpcOf(trashed(1))
    expect(await adminTrashSoundoffs(admin, 'admin-1', [row('a', 'sa1', '2020-01-01T00:00:00Z')])).toMatchObject({ ok: true, count: 1 })
    expect(loadCanonicalRows).not.toHaveBeenCalled()
    expect(rpc).toHaveBeenCalledTimes(1)
  })

  it('a refusal after earlier rows moved says how many already moved, and reports trashed > 0', async () => {
    const { admin } = rpcOf(trashed(1), { data: { status: 'submitted_window', periods: ['0926'] }, error: null })
    const res = await adminTrashSoundoffs(admin, 'admin-1', [row('a'), row('b', 'sa2')])
    expect(res).toMatchObject({ ok: false, code: 'payroll_submitted', trashed: 1, movedIds: ['a'] })
    expect((res as { error: string }).error).toBe('Period 0926 is already submitted — send it back first. 1 sound-off was already moved to Trash first.')
  })

  it('a conflict is a fixed trash_failed refusal (4a\'s copy), not a settled-period one', async () => {
    const { admin } = rpcOf({ data: { status: 'conflict', detail: 'sound-offs changed' }, error: null })
    expect(await adminTrashSoundoffs(admin, 'admin-1', [row('a')])).toMatchObject({ ok: false, code: 'trash_failed', error: 'Sound-offs changed — re-check and try again.' })
  })

  it('unavailable + the rows are verifiably trashed by this actor -> success', async () => {
    const { admin } = rpcOf({ data: null, error: { code: 'XX000', message: 'connection reset' } })
    trashedByActor.mockResolvedValue('done')
    expect(await adminTrashSoundoffs(admin, 'admin-1', [row('a')])).toMatchObject({ ok: true, count: 1, movedIds: ['a'] })
    expect(trashedByActor).toHaveBeenCalledWith(admin, ['a'], 'admin-1', expect.any(String))
  })

  it.each(['not_done', 'unknown'])('unavailable + reconcile %s -> a fixed "couldn\'t confirm" failure (never the raw error)', async (state) => {
    const { admin } = rpcOf({ data: null, error: { code: 'XX000', message: 'secret internals' } })
    trashedByActor.mockResolvedValue(state)
    const res = await adminTrashSoundoffs(admin, 'admin-1', [row('a')])
    expect(res).toMatchObject({ ok: false, code: 'trash_failed', error: ADMIN_TRASH_UNCONFIRMED })
    expect(JSON.stringify(res)).not.toContain('secret internals')
  })

  it('FAIL CLOSED: an unreadable period list refuses before any RPC', async () => {
    readSaPeriods.mockResolvedValue({ ok: false })
    const { rpc, admin } = rpcOf()
    expect(await adminTrashSoundoffs(admin, 'admin-1', [row('a')])).toMatchObject({ ok: false, code: 'trash_failed', error: ADMIN_TRASH_READ_FAILED })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('FAIL CLOSED: an unreadable canonical set refuses before the RPC', async () => {
    loadCanonicalRows.mockRejectedValue(new Error('boom'))
    const { rpc, admin } = rpcOf()
    expect(await adminTrashSoundoffs(admin, 'admin-1', [row('a')])).toMatchObject({ ok: false, code: 'trash_failed', error: ADMIN_TRASH_READ_FAILED })
    expect(rpc).not.toHaveBeenCalled()
  })
})
