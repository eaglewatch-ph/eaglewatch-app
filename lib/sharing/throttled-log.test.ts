import { describe, it, expect, vi } from 'vitest'
import { createThrottledLogger } from './throttled-log'

describe('createThrottledLogger', () => {
  it('logs the first, suppresses repeats inside the window, reports the count on the next', () => {
    let t = 0
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const log = createThrottledLogger(1000, () => t)
    log('[x] failed', 'a')            // logs
    t = 500; log('[x] failed', 'b')   // suppressed
    t = 900; log('[x] failed', 'c')   // suppressed
    t = 1001; log('[x] failed', 'd')  // logs with suppressed: 2
    expect(spy.mock.calls).toEqual([
      ['[x] failed', 'a'],
      ['[x] failed', 'd', { suppressed: 2 }],
    ])
    spy.mockRestore()
  })
  it('throttles per tag independently', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const log = createThrottledLogger(1000, () => 0)
    log('[a] failed'); log('[b] failed'); log('[a] failed')
    expect(spy.mock.calls.map((c) => c[0])).toEqual(['[a] failed', '[b] failed'])
    spy.mockRestore()
  })
})
