import { describe, expect, it, vi } from 'vitest'
import { handshake, type HandshakeClient, type HandshakeDeps } from '../sw-handshake'
import { HANDSHAKE_TIMEOUT_MS, HELLO, OFFLINE_PROTOCOL } from '../protocol'

// The SW's activate logic, with fake clients: a client that answers the hello on the transferred
// port is left alone; a silent one is navigated (fire and forget: S2 showed an awaited navigate
// inside activate's waitUntil never settles).

type Port = { onmessage: ((e: { data: unknown }) => void) | null; close: () => void }

function makeDeps(opts: { answers?: (client: number) => unknown } = {}) {
  const waits: number[] = []
  const logs: string[] = []
  const ports: Port[] = []
  const deps: HandshakeDeps = {
    createChannel: () => {
      const port1: Port = { onmessage: null, close: vi.fn() }
      ports.push(port1)
      return { port1, port2: { fake: 'port2' } }
    },
    // never resolves unless told to: a silent client is decided by the timer winning the race
    wait: (ms) => {
      waits.push(ms)
      return new Promise<void>((resolve) => setTimeout(resolve, 0))
    },
    log: (m) => logs.push(m),
  }
  return { deps, waits, logs, ports }
}

function client(
  i: number,
  harness: ReturnType<typeof makeDeps>,
  answer: unknown | null,
  navigate: () => Promise<unknown> | null = () => Promise.resolve(null),
) {
  const nav = vi.fn(navigate)
  const c: HandshakeClient & { nav: typeof nav; posted: unknown[] } = {
    url: `https://example.test/page-${i}`,
    posted: [],
    nav,
    postMessage(msg) {
      c.posted.push(msg)
      // the page replies on port1 (asynchronously, as a real page would)
      if (answer !== null) queueMicrotask(() => harness.ports[harness.ports.length - 1].onmessage?.({ data: answer }))
    },
    navigate: nav,
  }
  return c
}

describe('handshake', () => {
  it('silent client navigated', async () => {
    const h = makeDeps()
    const c = client(1, h, null)
    await handshake([c], h.deps)
    expect(c.posted).toEqual([{ type: HELLO }])
    expect(c.nav).toHaveBeenCalledTimes(1)
    expect(c.nav).toHaveBeenCalledWith('https://example.test/page-1')
    expect(h.waits).toEqual([HANDSHAKE_TIMEOUT_MS])
  })

  it('answering client left alone', async () => {
    const h = makeDeps()
    const c = client(1, h, { protocol: OFFLINE_PROTOCOL })
    await handshake([c], h.deps)
    expect(c.nav).not.toHaveBeenCalled()
  })

  it('a client that answers with another protocol number is treated as old and navigated', async () => {
    const h = makeDeps()
    const c = client(1, h, { protocol: OFFLINE_PROTOCOL + 1 })
    await handshake([c], h.deps)
    expect(c.nav).toHaveBeenCalledTimes(1)
  })

  it('navigate rejection swallowed', async () => {
    const h = makeDeps()
    const c = client(1, h, null, () => Promise.reject(new Error('https://secret.test/with-url')))
    await expect(handshake([c], h.deps)).resolves.toBeUndefined()
    await new Promise((r) => setTimeout(r, 5))
    // constants only: no client url, no error message in the log
    expect(h.logs.length).toBeGreaterThan(0)
    for (const line of h.logs) {
      expect(line).not.toContain('secret.test')
      expect(line).not.toContain('example.test')
    }
  })

  it('a synchronous navigate throw is swallowed too', async () => {
    const h = makeDeps()
    const c = client(1, h, null, () => {
      throw new Error('boom')
    })
    await expect(handshake([c], h.deps)).resolves.toBeUndefined()
  })

  it('does not wait for navigate to settle (it only settles after activation ends)', async () => {
    const h = makeDeps()
    const c = client(1, h, null, () => new Promise(() => {})) // never settles
    await expect(handshake([c], h.deps)).resolves.toBeUndefined()
    expect(c.nav).toHaveBeenCalledTimes(1)
  })

  it('no clients is fine', async () => {
    const h = makeDeps()
    await expect(handshake([], h.deps)).resolves.toBeUndefined()
  })

  it('one client throwing on postMessage does not stop the others', async () => {
    const h = makeDeps()
    const bad = client(1, h, null)
    bad.postMessage = () => {
      throw new Error('gone')
    }
    const good = client(2, h, null)
    await handshake([bad, good], h.deps)
    expect(good.nav).toHaveBeenCalledTimes(1)
  })
})
