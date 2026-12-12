import { describe, expect, it } from 'vitest'
import { createSerialSaver } from '../serial-save'

function deferred<R>() {
  let resolve!: (r: R) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<R>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

// A macrotask: every pending microtask (the pump loop, promise reactions) has run by then,
// however many hops it takes — no guessing at a number of ticks.
const flush = () => new Promise<void>((r) => setTimeout(r, 0))

function harness() {
  const sent: Array<string | null> = []
  const pending: Array<ReturnType<typeof deferred<string>>> = []
  const saver = createSerialSaver<string | null, string>((p) => {
    sent.push(p)
    const d = deferred<string>()
    pending.push(d)
    return d.promise
  })
  const settle = async (i: number, r = 'ok') => { pending[i].resolve(r); await flush() }
  return { saver, sent, pending, settle }
}

describe('createSerialSaver', () => {
  it('sends the first save at once and keeps one request in flight', () => {
    const { saver, sent } = harness()
    void saver.save('A')
    void saver.save('B')
    expect(sent).toEqual(['A'])
    expect(saver.busy()).toBe(true)
  })

  it('coalesces queued ordinary saves: latest snapshot wins, both callers get its result', async () => {
    const { saver, sent, settle } = harness()
    void saver.save('A')
    const b = saver.save('B')
    const c = saver.save('C')
    await settle(0)
    expect(sent).toEqual(['A', 'C'])
    await settle(1, 'saved-C')
    expect(await b).toBe('saved-C')
    expect(await c).toBe('saved-C')
    expect(saver.busy()).toBe(false)
  })

  it('a barrier is never replaced: A in flight → barrier → B gives A, NULL, B', async () => {
    const { saver, sent, settle } = harness()
    void saver.save('A')
    const reset = saver.barrier(null)
    void saver.save('B')
    await settle(0)
    expect(sent).toEqual(['A', null])
    await settle(1, 'reset-ok')
    expect(await reset).toBe('reset-ok')
    expect(sent).toEqual(['A', null, 'B'])
  })

  it('saves queued after a barrier coalesce among themselves, not into it', async () => {
    const { saver, sent, settle } = harness()
    void saver.save('A')
    void saver.barrier(null)
    void saver.save('B')
    void saver.save('C')
    await settle(0); await settle(1)
    expect(sent).toEqual(['A', null, 'C'])
  })

  it('a failed send rejects only its own callers and the queue keeps going', async () => {
    const { saver, sent, pending } = harness()
    const a = saver.save('A')
    const reset = saver.barrier(null)
    pending[0].reject(new Error('boom'))
    await expect(a).rejects.toThrow('boom')
    await flush()
    expect(sent).toEqual(['A', null])
    pending[1].resolve('reset-ok')
    expect(await reset).toBe('reset-ok')
  })

  it('coalesced siblings reject TOGETHER when their merged write fails', async () => {
    const { saver, sent, pending, settle } = harness()
    void saver.save('x')                 // in flight
    const outcome: Record<string, string> = {}
    const track = (name: string, p: Promise<string>) => p.then(() => { outcome[name] = 'resolved' }, (e) => { outcome[name] = 'rejected:' + (e as Error).message })
    void track('y', saver.save('y'))
    void track('z', saver.save('z'))    // y and z merge into one pending write (payload z)
    await settle(0)
    expect(sent).toEqual(['x', 'z'])
    pending[1].reject(new Error('boom'))
    await flush()
    expect(outcome).toEqual({ y: 'rejected:boom', z: 'rejected:boom' })
  })
})
