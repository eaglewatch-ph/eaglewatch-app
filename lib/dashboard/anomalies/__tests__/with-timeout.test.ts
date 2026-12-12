import { describe, it, expect, vi, afterEach } from 'vitest'
import { withTimeout, TimeoutError } from '../with-timeout'

afterEach(() => { vi.useRealTimers() })

describe('withTimeout', () => {
  it('resolves with the work when it finishes in time, and leaves no timer behind', async () => {
    vi.useFakeTimers()
    await expect(withTimeout(Promise.resolve(7), 1000)).resolves.toBe(7)
    expect(vi.getTimerCount()).toBe(0)
  })
  it('rejects with TimeoutError when the work is slower', async () => {
    vi.useFakeTimers()
    const p = withTimeout(new Promise<never>(() => {}), 1000)
    const assertion = expect(p).rejects.toBeInstanceOf(TimeoutError)
    await vi.advanceTimersByTimeAsync(1001)
    await assertion
  })
  it("propagates the work's own rejection", async () => {
    await expect(withTimeout(Promise.reject(new Error('boom')), 1000)).rejects.toThrow('boom')
  })
})
