import { describe, it, expect, vi, afterEach } from 'vitest'
import { AUTO_CLOSE_SETTING_KEY, parseAutoCloseEnabled, readAutoCloseEnabled } from '../auto-close-settings'

afterEach(() => vi.restoreAllMocks())

describe('parseAutoCloseEnabled — the kill switch fails to the safe side', () => {
  it.each([[null], [undefined], [''], ['   '], ['true'], [' True '], ['TRUE']])('%j is ON', (v) => {
    expect(parseAutoCloseEnabled(v)).toEqual({ ok: true, enabled: true })
  })

  it.each([['false'], [' FALSE '], ['False']])('%j is OFF', (v) => {
    expect(parseAutoCloseEnabled(v)).toEqual({ ok: true, enabled: false })
  })

  it.each([['off'], ['0'], ['1'], ['no'], ['yes'], ['disabled'], ['flase'], ['tru'], ['false!']])('%j is NOT recognised (no new closures)', (v) => {
    expect(parseAutoCloseEnabled(v)).toEqual({ ok: false, reason: 'invalid' })
  })
})

describe('readAutoCloseEnabled', () => {
  const sbReturning = (res: unknown) => ({
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => res }) }) }),
  })

  it('reads the key from app_settings', async () => {
    const eq = vi.fn(() => ({ maybeSingle: async () => ({ data: null, error: null }) }))
    const sb = { from: vi.fn(() => ({ select: () => ({ eq }) })) }
    await readAutoCloseEnabled(sb)
    expect(sb.from).toHaveBeenCalledWith('app_settings')
    expect(eq).toHaveBeenCalledWith('key', AUTO_CLOSE_SETTING_KEY)
  })

  it('a missing row is ON; a stored false is OFF; a stored typo is invalid', async () => {
    expect(await readAutoCloseEnabled(sbReturning({ data: null, error: null }))).toEqual({ ok: true, enabled: true })
    expect(await readAutoCloseEnabled(sbReturning({ data: { value: 'false' }, error: null }))).toEqual({ ok: true, enabled: false })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await readAutoCloseEnabled(sbReturning({ data: { value: 'flase' }, error: null }))).toEqual({ ok: false, reason: 'invalid' })
  })

  it('a failed read (error or throw) is unreadable, and the log carries no stored value', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await readAutoCloseEnabled(sbReturning({ data: null, error: { code: 'XX000' } }))).toEqual({ ok: false, reason: 'unreadable' })
    const throwing = { from: () => { throw new Error('boom') } }
    expect(await readAutoCloseEnabled(throwing)).toEqual({ ok: false, reason: 'unreadable' })
    await readAutoCloseEnabled(sbReturning({ data: { value: 'secret-typo' }, error: null }))
    expect(JSON.stringify(spy.mock.calls)).not.toContain('secret-typo')
  })
})
