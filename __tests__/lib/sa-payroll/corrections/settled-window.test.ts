import { describe, it, expect, vi, beforeEach } from 'vitest'

// Codex C1 (4b final review): a lost response ({ data: null, error: null, status: 0 }) is UNKNOWN, never "no settled DMC" —
// otherwise the admin Edit / tagAsStartEnd would UPDATE into a submitted or approved period.
const readSaPeriods = vi.hoisted(() => vi.fn())
vi.mock('@/lib/sa-payroll/periods', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/periods')>()),
  readSaPeriods,
}))

import { settledCodesForWindows, settledPeriodsForInstants, settledRefusal } from '@/lib/sa-payroll/corrections/settled-window'

const PERIOD = { id: 'p1', period_code: '0926', start_date: '2026-05-01', end_date: '2026-05-15', batch_number: 1 }
const WINDOW = { startDate: '2026-05-01', endDate: '2026-05-15' }
const AT = '2026-05-10T03:00:00Z'

function adminReplying(reply: Record<string, unknown>) {
  const chain: Record<string, unknown> = {}
  chain.select = () => chain
  chain.eq = () => chain
  chain.then = (res: (v: unknown) => unknown) => Promise.resolve(reply).then(res)
  return { from: () => chain } as never
}

type Dmc = { submitted_at: string | null; review_status: string }
/** An admin whose sa_payroll_dmcs query records its filters and answers `dmcs` (or an error) with a real status. */
function adminWith(dmcs: Dmc[], error: unknown = null) {
  const eq = vi.fn()
  const chain: Record<string, unknown> = {}
  chain.select = () => chain
  chain.eq = (...a: unknown[]) => { eq(...a); return chain }
  chain.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: error ? null : dmcs, error, status: error ? 500 : 200 }).then(res)
  return { admin: { from: vi.fn(() => chain) } as never, eq }
}

const LOST = { data: null, error: null, status: 0 }

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  readSaPeriods.mockReset().mockResolvedValue({ ok: true, periods: [PERIOD] })
})

describe('settledCodesForWindows', () => {
  it('throws on a lost response instead of reading it as "nothing settled"', async () => {
    await expect(settledCodesForWindows(adminReplying(LOST), 'sa1', [WINDOW], [PERIOD])).rejects.toThrow()
  })
  it('throws on a query error', async () => {
    await expect(settledCodesForWindows(adminReplying({ data: null, error: { message: 'boom' }, status: 500 }), 'sa1', [WINDOW], [PERIOD])).rejects.toBeTruthy()
  })
  it('a genuine empty read (status 200) is "not settled"', async () => {
    expect(await settledCodesForWindows(adminReplying({ data: [], error: null, status: 200 }), 'sa1', [WINDOW], [PERIOD])).toEqual([])
  })
  it('a submitted DMC marks its window settled', async () => {
    const reply = { data: [{ submitted_at: '2026-05-16T00:00:00Z', review_status: 'pending' }], error: null, status: 200 }
    expect(await settledCodesForWindows(adminReplying(reply), 'sa1', [WINDOW], [PERIOD])).toEqual(['0926'])
  })
})

describe('settledPeriodsForInstants', () => {
  it('a submitted DMC in the window -> its period code', async () => {
    const { admin, eq } = adminWith([{ submitted_at: '2026-05-16T00:00:00Z', review_status: 'pending' }])
    expect(await settledPeriodsForInstants(admin, 'sa1', [AT])).toEqual({ ok: true, codes: ['0926'] })
    expect(eq).toHaveBeenCalledWith('sa_id', 'sa1')
  })
  it('a DECIDED DMC counts even with no submitted_at (the twin predicate)', async () => {
    const { admin } = adminWith([{ submitted_at: null, review_status: 'approved' }])
    expect(await settledPeriodsForInstants(admin, 'sa1', [AT])).toEqual({ ok: true, codes: ['0926'] })
  })
  it('an unsubmitted pending DMC is NOT settled', async () => {
    const { admin } = adminWith([{ submitted_at: null, review_status: 'pending' }])
    expect(await settledPeriodsForInstants(admin, 'sa1', [AT])).toEqual({ ok: true, codes: [] })
  })
  it('no DMC at all is open', async () => {
    const { admin } = adminWith([])
    expect(await settledPeriodsForInstants(admin, 'sa1', [AT])).toEqual({ ok: true, codes: [] })
  })
  it('an instant outside every period window reads no DMC and is open', async () => {
    const { admin } = adminWith([{ submitted_at: '2026-05-16T00:00:00Z', review_status: 'approved' }])
    expect(await settledPeriodsForInstants(admin, 'sa1', ['2020-01-01T00:00:00Z'])).toEqual({ ok: true, codes: [] })
    expect((admin as unknown as { from: ReturnType<typeof vi.fn> }).from).not.toHaveBeenCalled()
  })
  it('the PADDED window counts: the day after the period end is still inside it', async () => {
    const { admin } = adminWith([{ submitted_at: '2026-05-16T00:00:00Z', review_status: 'pending' }])
    expect(await settledPeriodsForInstants(admin, 'sa1', ['2026-05-16T20:00:00Z'])).toEqual({ ok: true, codes: ['0926'] })
  })
  it('FAIL CLOSED: an unreadable DMC list is unknown, never open', async () => {
    const { admin } = adminWith([], { message: 'boom' })
    expect(await settledPeriodsForInstants(admin, 'sa1', [AT])).toEqual({ ok: false })
  })
  it('FAIL CLOSED: a lost response is { ok:false } (callers refuse), not { ok:true, codes: [] }', async () => {
    expect(await settledPeriodsForInstants(adminReplying(LOST), 'sa1', [AT])).toEqual({ ok: false })
  })
  it('FAIL CLOSED: an unreadable period list is unknown', async () => {
    readSaPeriods.mockResolvedValue({ ok: false })
    const { admin } = adminWith([])
    expect(await settledPeriodsForInstants(admin, 'sa1', [AT])).toEqual({ ok: false })
  })
  it('with the periods already read it does not read them again (no N+1 across SAs)', async () => {
    const a = adminReplying({ data: [], error: null, status: 200 })
    expect(await settledPeriodsForInstants(a, 'sa1', [AT], [PERIOD])).toEqual({ ok: true, codes: [] })
    expect(readSaPeriods).not.toHaveBeenCalled()
  })
  it('without them it reads the list once', async () => {
    await settledPeriodsForInstants(adminReplying({ data: [], error: null, status: 200 }), 'sa1', [AT])
    expect(readSaPeriods).toHaveBeenCalledTimes(1)
  })
})

describe('settledRefusal', () => {
  it('open -> null; settled -> 4a\'s copy; unknown -> the caller\'s message', () => {
    expect(settledRefusal({ ok: true, codes: [] }, 'unknown')).toBeNull()
    expect(settledRefusal({ ok: true, codes: ['0926', '0927'] }, 'unknown')).toBe('Period 0926, 0927 is already submitted — send it back first.')
    expect(settledRefusal({ ok: false }, 'unknown')).toBe('unknown')
  })
})
