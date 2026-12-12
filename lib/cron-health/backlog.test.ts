import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const rpc = vi.hoisted(() => vi.fn())
const create = vi.hoisted(() => vi.fn())
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: create }))

import { formatBacklog, readBacklogSuffix } from './backlog'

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

describe('readBacklogSuffix', () => {
  let warn: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    rpc.mockReset(); create.mockReset()
    create.mockReturnValue({ rpc })
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => warn.mockRestore())

  it('calls the service-role RPC with no arguments and formats the row', async () => {
    rpc.mockResolvedValue({ data: [{ pending: 3, due_now: 1, oldest: '2026-10-05T01:00:00Z' }], error: null })
    await expect(readBacklogSuffix('renewal-scans')).resolves.toBe('· 3 scans pending sweep (1 due tonight)')
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc).toHaveBeenCalledWith('renewal_sweep_backlog')
    expect(warn).not.toHaveBeenCalled()
  })
  it('none pending', async () => {
    rpc.mockResolvedValue({ data: [{ pending: 0, due_now: 0, oldest: null }], error: null })
    await expect(readBacklogSuffix('renewal-scans')).resolves.toBe('· none pending')
  })
  it('accepts numeric strings (a bigint-ish value PostgREST may send as text)', async () => {
    rpc.mockResolvedValue({ data: [{ pending: '3', due_now: '1', oldest: null }], error: null })
    await expect(readBacklogSuffix('renewal-scans')).resolves.toBe('· 3 scans pending sweep (1 due tonight)')
    expect(warn).not.toHaveBeenCalled()
  })
  it('accepts a single object as well as a one-row array', async () => {
    rpc.mockResolvedValue({ data: { pending: 2, due_now: 2, oldest: null }, error: null })
    await expect(readBacklogSuffix('renewal-scans')).resolves.toBe('· 2 scans pending sweep (2 due tonight)')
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
    await expect(readBacklogSuffix('renewal-scans')).resolves.toBe('· backlog count unavailable')
    expect(warn).toHaveBeenCalledTimes(1)
  })
  it('createAdminClient() throwing (no env) → unavailable, never throws', async () => {
    create.mockImplementation(() => { throw new Error('SUPABASE_SERVICE_ROLE_KEY is not set') })
    await expect(readBacklogSuffix('renewal-scans')).resolves.toBe('· backlog count unavailable')
    expect(warn).toHaveBeenCalledTimes(1)
  })
})
