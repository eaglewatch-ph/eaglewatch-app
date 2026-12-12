import { describe, it, expect, vi } from 'vitest'
import { rpcRetryOnDeadlock, DEADLOCK } from './rpc-deadlock-retry'

// Failure caught: a retry that is too eager (reruns a lock timeout or a unique violation, doubling a write that may have partly landed in the
// operator's mind) or too shy (a deadlock victim is shown an error although a rerun would pass).
const dead = { data: null, error: { code: DEADLOCK } }
const okRes = { data: { status: 'ok' }, error: null }

describe('rpcRetryOnDeadlock', () => {
  it('calls once more on 40P01 and returns the second answer', async () => {
    const call = vi.fn().mockResolvedValueOnce(dead).mockResolvedValueOnce(okRes)
    expect(await rpcRetryOnDeadlock(call)).toBe(okRes)
    expect(call).toHaveBeenCalledTimes(2)
  })

  it('stops after two calls when the second is a deadlock too, and returns that last result', async () => {
    const call = vi.fn().mockResolvedValue(dead)
    expect(await rpcRetryOnDeadlock(call)).toBe(dead)
    expect(call).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['a lock timeout (55P03)', { data: null, error: { code: '55P03' } }],
    ['a unique violation (23505)', { data: null, error: { code: '23505' } }],
    ['no error', okRes],
  ])('never reruns %s', async (_n, res) => {
    const call = vi.fn().mockResolvedValue(res)
    expect(await rpcRetryOnDeadlock(call)).toBe(res)
    expect(call).toHaveBeenCalledTimes(1)
  })
})
