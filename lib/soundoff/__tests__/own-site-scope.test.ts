import { describe, it, expect, vi } from 'vitest'
import {
  getOwnSiteDetachmentIds, isSoundoffPeriodClosedError, isSoundoffGuardChangeRefused,
} from '../own-site-scope'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sb = (res: { data?: unknown; error?: unknown } | (() => never)): any => ({
  rpc: vi.fn(async () => (typeof res === 'function' ? res() : res)),
})

describe('getOwnSiteDetachmentIds', () => {
  it('admin → null (all) and no rpc call', async () => {
    const s = sb({ data: ['d1'], error: null })
    expect(await getOwnSiteDetachmentIds(s, true)).toBeNull()
    expect(s.rpc).not.toHaveBeenCalled()
  })

  it('returns the rpc array verbatim (incl. a store-assignment-only detachment)', async () => {
    const s = sb({ data: ['d-own', 'd-store-assigned'], error: null })
    expect(await getOwnSiteDetachmentIds(s, false)).toEqual(['d-own', 'd-store-assigned'])
    expect(s.rpc).toHaveBeenCalledWith('viewer_scope_detachment_ids')
  })

  it('an rpc error fails closed to []', async () => {
    expect(await getOwnSiteDetachmentIds(sb({ data: null, error: { message: 'boom' } }), false)).toEqual([])
  })

  it('a non-array answer fails closed to []', async () => {
    expect(await getOwnSiteDetachmentIds(sb({ data: null, error: null }), false)).toEqual([])
    expect(await getOwnSiteDetachmentIds(sb({ data: 'd1', error: null }), false)).toEqual([])
  })

  it('a thrown rpc fails closed to []', async () => {
    expect(await getOwnSiteDetachmentIds(sb(() => { throw new Error('net') }), false)).toEqual([])
  })

  it('never logs the raw database text', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await getOwnSiteDetachmentIds(sb({ data: null, error: { message: 'secret-detail' } }), false)
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-detail')
    warn.mockRestore()
  })
})

describe('trigger-message predicates', () => {
  it('isSoundoffPeriodClosedError matches the fixed backstop message only', () => {
    expect(isSoundoffPeriodClosedError({ code: 'P0001', message: 'soundoff_period_closed' })).toBe(true)
    expect(isSoundoffPeriodClosedError({ message: 'something else' })).toBe(false)
    expect(isSoundoffPeriodClosedError(null)).toBe(false)
  })

  it('isSoundoffGuardChangeRefused needs 42501 AND the fixed message', () => {
    expect(isSoundoffGuardChangeRefused({ code: '42501', message: 'soundoff_guard_change_refused' })).toBe(true)
    expect(isSoundoffGuardChangeRefused({ code: '42501', message: 'new row violates row-level security policy' })).toBe(false)
    expect(isSoundoffGuardChangeRefused({ code: 'P0001', message: 'soundoff_guard_change_refused' })).toBe(false)
    expect(isSoundoffGuardChangeRefused(undefined)).toBe(false)
  })
})
