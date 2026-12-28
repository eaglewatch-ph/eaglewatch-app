import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const rpc = vi.hoisted(() => vi.fn())
const create = vi.hoisted(() => vi.fn())
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: create }))

import { formatBacklog, dtrQueueStuck, readBacklog } from './backlog'

describe('formatBacklog', () => {
  it('plural: "· 3 scans pending sweep (1 due tonight)"', () => {
    expect(formatBacklog({ pending: 3, due_now: 1, oldest: null })).toBe('· 3 scans pending sweep (1 due tonight)')
  })
  it('singular: "· 1 scan pending sweep (1 due tonight)"', () => {
    expect(formatBacklog({ pending: 1, due_now: 1, oldest: null })).toBe('· 1 scan pending sweep (1 due tonight)')
  })
  it('none due: "(0 due tonight)"', () => {
    expect(formatBacklog({ pending: 4, due_now: 0, oldest: '2026-10-01T00:00:00Z' })).toBe('· 4 scans pending sweep (0 due tonight)')
  })
  it('nothing pending: "· none pending"', () => {
    expect(formatBacklog({ pending: 0, due_now: 0, oldest: null })).toBe('· none pending')
  })
  it('null (unavailable): "· backlog count unavailable"', () => {
    expect(formatBacklog(null)).toBe('· backlog count unavailable')
  })
})

describe('readBacklog (renewal scans)', () => {
  let warn: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    rpc.mockReset(); create.mockReset()
    create.mockReturnValue({ rpc })
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => warn.mockRestore())

  it('calls the service-role RPC with no arguments and formats the row', async () => {
    rpc.mockResolvedValue({ data: [{ pending: 3, due_now: 1, oldest: '2026-10-05T01:00:00Z' }], error: null })
    await expect(readBacklog('renewal-scans')).resolves.toEqual({ suffix: '· 3 scans pending sweep (1 due tonight)', stuck: null, unreadable: false })
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc).toHaveBeenCalledWith('renewal_sweep_backlog')
    expect(warn).not.toHaveBeenCalled()
  })
  it('none pending', async () => {
    rpc.mockResolvedValue({ data: [{ pending: 0, due_now: 0, oldest: null }], error: null })
    await expect(readBacklog('renewal-scans')).resolves.toEqual({ suffix: '· none pending', stuck: null, unreadable: false })
  })
  it('accepts numeric strings (a bigint-ish value PostgREST may send as text)', async () => {
    rpc.mockResolvedValue({ data: [{ pending: '3', due_now: '1', oldest: null }], error: null })
    await expect(readBacklog('renewal-scans')).resolves.toEqual({ suffix: '· 3 scans pending sweep (1 due tonight)', stuck: null, unreadable: false })
    expect(warn).not.toHaveBeenCalled()
  })
  it('accepts a single object as well as a one-row array', async () => {
    rpc.mockResolvedValue({ data: { pending: 2, due_now: 2, oldest: null }, error: null })
    await expect(readBacklog('renewal-scans')).resolves.toEqual({ suffix: '· 2 scans pending sweep (2 due tonight)', stuck: null, unreadable: false })
  })
  it.each([
    ['an {error} result', () => rpc.mockResolvedValue({ data: null, error: { message: 'function does not exist' } })],
    ['a rejected call', () => rpc.mockRejectedValue(new Error('network abort'))],
    ['an empty result', () => rpc.mockResolvedValue({ data: [], error: null })],
    ['a malformed row', () => rpc.mockResolvedValue({ data: [{ pending: 'x', due_now: null }], error: null })],
    ['a negative count', () => rpc.mockResolvedValue({ data: [{ pending: -1, due_now: 0 }], error: null })],
    ['a null due_now (Number(null) is 0)', () => rpc.mockResolvedValue({ data: [{ pending: 3, due_now: null }], error: null })],
    ['a null pending count reads as 0 — Number(null) is 0', () => rpc.mockResolvedValue({ data: [{ pending: null, due_now: 0 }], error: null })],
    ['a missing due_now', () => rpc.mockResolvedValue({ data: [{ pending: 3 }], error: null })],
    ['an empty-string pending', () => rpc.mockResolvedValue({ data: [{ pending: '', due_now: 0 }], error: null })],
  ])('%s → "· backlog count unavailable", never throws, warns', async (_n, arrange) => {
    arrange()
    await expect(readBacklog('renewal-scans')).resolves.toEqual({ suffix: '· backlog count unavailable', stuck: null, unreadable: true })
    expect(warn).toHaveBeenCalledTimes(1)
  })
  // Issue #82: a failed read must not look like "no queue". A rolled-back migration must not pin an open episode forever, so it is the one failed answer that is readable.
  it.each([['42883'], ['PGRST202']])('function missing (%s) → unavailable text but NOT unreadable: there is no queue, so recovery may clear', async (code) => {
    rpc.mockResolvedValue({ data: null, error: { code, message: 'x' } })
    await expect(readBacklog('renewal-scans')).resolves.toEqual({ suffix: '· backlog count unavailable', stuck: null, unreadable: false })
  })
  it('createAdminClient() throwing (no env) → unavailable, never throws', async () => {
    create.mockImplementation(() => { throw new Error('SUPABASE_SERVICE_ROLE_KEY is not set') })
    await expect(readBacklog('renewal-scans')).resolves.toEqual({ suffix: '· backlog count unavailable', stuck: null, unreadable: true })
    expect(warn).toHaveBeenCalledTimes(1)
  })
})

const NOW = Date.parse('2026-12-13T12:00:00Z')
const ago = (ms: number) => new Date(NOW - ms).toISOString()
const H2 = 2 * 3600_000

describe('dtrQueueStuck', () => {
  it('a failing key is stuck, with its code (the queue key that fails every time, EW #70)', () => {
    expect(dtrQueueStuck({ pending: 1, oldest: ago(60_000), failing_keys: 2, first_sqlstate: 'P0001' }, NOW)).toEqual({ errors: 2, firstSqlstate: 'P0001' })
  })
  it('an old ticket with no failing key is stuck (errors 0): the job stopped or contention never ends', () => {
    expect(dtrQueueStuck({ pending: 3, oldest: ago(H2 + 1000), failing_keys: 0, first_sqlstate: null }, NOW)).toEqual({ errors: 0, firstSqlstate: null })
  })
  it('exactly 2 h old and a young queue are healthy', () => {
    expect(dtrQueueStuck({ pending: 3, oldest: ago(H2), failing_keys: 0, first_sqlstate: null }, NOW)).toBeNull()
    expect(dtrQueueStuck({ pending: 0, oldest: null, failing_keys: 0, first_sqlstate: null }, NOW)).toBeNull()
  })
})

describe('readBacklog (dtr-flags-queue)', () => {
  let warn: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    rpc.mockReset(); create.mockReset()
    create.mockReturnValue({ rpc })
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => warn.mockRestore())

  it('calls dtr_flags_queue_health with no arguments; a healthy queue is "· N queued" and not stuck', async () => {
    rpc.mockResolvedValue({ data: [{ pending: 4, oldest: ago(60_000), failing_keys: 0, first_sqlstate: null }], error: null })
    await expect(readBacklog('dtr-flags-queue', NOW)).resolves.toEqual({ suffix: '· 4 queued', stuck: null, unreadable: false })
    expect(rpc).toHaveBeenCalledWith('dtr_flags_queue_health')
  })
  it('an empty queue is "· none queued"', async () => {
    rpc.mockResolvedValue({ data: [{ pending: 0, oldest: null, failing_keys: 0, first_sqlstate: null }], error: null })
    await expect(readBacklog('dtr-flags-queue', NOW)).resolves.toEqual({ suffix: '· none queued', stuck: null, unreadable: false })
  })
  it('failing_keys (numeric strings accepted) make it stuck with the code', async () => {
    rpc.mockResolvedValue({ data: [{ pending: '2', oldest: ago(60_000), failing_keys: '1', first_sqlstate: 'P0001' }], error: null })
    await expect(readBacklog('dtr-flags-queue', NOW)).resolves.toEqual({ suffix: '· 2 queued', stuck: { errors: 1, firstSqlstate: 'P0001' }, unreadable: false })
  })
  it('a code that is not a SQLSTATE (text) is dropped, never shown', async () => {
    rpc.mockResolvedValue({ data: [{ pending: 1, oldest: ago(60_000), failing_keys: 1, first_sqlstate: 'relation x is broken' }], error: null })
    await expect(readBacklog('dtr-flags-queue', NOW)).resolves.toMatchObject({ stuck: { errors: 1, firstSqlstate: null } })
  })
  it.each([['42883'], ['PGRST202']])('function missing (%s) → NOT unreadable: no queue exists, so an open episode may clear', async (code) => {
    rpc.mockResolvedValue({ data: null, error: { code, message: 'x' } })
    await expect(readBacklog('dtr-flags-queue', NOW)).resolves.toEqual({ suffix: '· backlog count unavailable', stuck: null, unreadable: false })
  })
  it.each([
    ['an {error} result', () => rpc.mockResolvedValue({ data: null, error: { message: 'function does not exist' } })],
    ['a rejected call', () => rpc.mockRejectedValue(new Error('network abort'))],
    ['an empty result', () => rpc.mockResolvedValue({ data: [], error: null })],
    ['a null failing_keys (Number(null) is 0: would read as healthy)', () => rpc.mockResolvedValue({ data: [{ pending: 3, oldest: null, failing_keys: null }], error: null })],
    ['an unparsable oldest (would hide the 2 h rule)', () => rpc.mockResolvedValue({ data: [{ pending: 3, oldest: 'soon', failing_keys: 0 }], error: null })],
  ])('%s → "unavailable", NOT stuck (no false alert), unreadable (an open episode is held, not cleared), never throws, warns', async (_n, arrange) => {
    arrange()
    await expect(readBacklog('dtr-flags-queue', NOW)).resolves.toEqual({ suffix: '· backlog count unavailable', stuck: null, unreadable: true })
    expect(warn).toHaveBeenCalledTimes(1)
  })
})

describe('readBacklog (seven-day-no-sa)', () => {
  let warn: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    create.mockReset()
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => warn.mockRestore())

  // an app_settings table that applies the key filter it is given
  const settings = (rows: { key: string; value: string | null }[], error: unknown = null) => {
    create.mockReturnValue({
      from: (table: string) => ({
        select: () => ({
          eq: (col: 'key', v: string) => ({
            maybeSingle: async () => (error ? { data: null, error } : { data: (table === 'app_settings' ? rows.find((r) => r[col] === v) : undefined) ?? null, error: null }),
          }),
        }),
      }),
    })
  }
  const stored = (value: string | null) => [{ key: 'cron.health.seven-day-deliver.last_duration_ms', value: '900' }, { key: 'cron.health.seven-day-deliver.upcoming_no_sa', value }]

  // failure caught: the row saying nothing while guards on day 6 have no SA to tell, or showing a suffix (or the wrong number or noun) when there is nothing to show
  it.each([
    ['0', ''],
    ['1', '· 1 guard on day 6 at a site with no SA login'],
    ['2', '· 2 guards on day 6 at sites with no SA login'],
  ])('a stored count of %s reads as "%s"', async (value, suffix) => {
    settings(stored(value))
    await expect(readBacklog('seven-day-no-sa')).resolves.toEqual({ suffix, stuck: null, unreadable: false })
    expect(warn).not.toHaveBeenCalled()
  })

  // failure caught: a job that has not stored a count yet (a fresh deploy) showing as unavailable
  it('no stored key yet adds nothing', async () => {
    settings([])
    await expect(readBacklog('seven-day-no-sa')).resolves.toEqual({ suffix: '', stuck: null, unreadable: false })
    expect(warn).not.toHaveBeenCalled()
  })

  // failure caught: a count that cannot be read holding an open alert episode of the job (it says nothing about the job's health), or reading as "nobody"
  it.each([
    ['the read errors', () => settings(stored('2'), { code: 'XX000' })],
    ['the value is not a count', () => settings(stored('two'))],
    ['the value is empty', () => settings(stored(''))],
    ['there is no service-role client', () => create.mockImplementation(() => { throw new Error('no env') })],
  ])('%s → unavailable text, not stuck and NOT unreadable', async (_n, arrange) => {
    arrange()
    await expect(readBacklog('seven-day-no-sa')).resolves.toEqual({ suffix: '· backlog count unavailable', stuck: null, unreadable: false })
    expect(warn).toHaveBeenCalledTimes(1)
  })
})
