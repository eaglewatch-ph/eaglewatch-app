// The unit-test network guard (vitest.no-network.ts). It is reached ONLY through the setup file: this file never imports
// it (except once, to check the export), so deleting the setup import makes these tests fail — that is the wiring proof.
// Every blocked attempt is recorded; each test drains the list itself so the guard's afterEach does not fail it.
import dgram from 'node:dgram'
import dns, { resolveMx, reverse as reverseEsm } from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import tls from 'node:tls'
import { promisify } from 'node:util'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'

type Attempt = { kind: string; target: string; testName: string | undefined }
const guardState = () =>
  (globalThis as unknown as Record<symbol, { attempts: Attempt[] } | undefined>)[Symbol.for('eaglewatch.vitest.noNetworkGuard')]
const drain = (): Attempt[] => guardState()?.attempts.splice(0) ?? []

const BLOCKED = /\[no-network\] unit test tried a live network call: /

// Settles with the error a request ends in: Node reports a failed socket either by throwing or by an 'error' event.
function outcome(start: () => http.ClientRequest | net.Socket): Promise<Error> {
  return new Promise((resolve) => {
    try {
      const req = start()
      req.on('error', resolve)
      req.on('connect', () => resolve(new Error('connected')))
      req.on('response', () => resolve(new Error('got a response')))
      req.on('secureConnect', () => resolve(new Error('connected')))
    } catch (error) {
      resolve(error as Error)
    }
  })
}

async function listen(handler: http.RequestListener = (_req, res) => res.end('hello')) {
  const server = http.createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, port: (server.address() as AddressInfo).port }
}
const close = (server: http.Server) => new Promise<void>((resolve) => server.close(() => resolve()))

afterEach(() => {
  vi.unstubAllGlobals()
  // Ordering claim in vitest.no-network.ts: this hook runs BEFORE the guard's own afterEach.
  drain()
})

describe('fetch', () => {
  it('rejects a live https host with the [no-network] message and records it', async () => {
    await expect(fetch('https://example.com/robots.txt')).rejects.toThrow(BLOCKED)
    await expect(fetch('https://example.com/x', { method: 'post' })).rejects.toThrow(
      "fetch POST https://example.com/x — mock it (vi.mock the module, or vi.stubGlobal('fetch', …))",
    )
    const attempts = drain()
    expect(attempts.map((a) => [a.kind, a.target])).toEqual([
      ['fetch', 'GET https://example.com/robots.txt'],
      ['fetch', 'POST https://example.com/x'],
    ])
    expect(attempts[0].testName).toContain('rejects a live https host')
  })

  it('resolves the target from a URL object and a Request too', async () => {
    await expect(fetch(new URL('https://example.com/a'))).rejects.toThrow(BLOCKED)
    await expect(fetch(new Request('https://example.com/b', { method: 'PUT' }))).rejects.toThrow('fetch PUT https://example.com/b')
    expect(drain()).toHaveLength(2)
  })

  it('still records an attempt the code under test swallows (the 2026-10-08 pagasa case)', async () => {
    async function loadWithFallback(): Promise<string> {
      try {
        const res = await fetch('https://pagasa.dost.gov.ph/')
        return await res.text()
      } catch {
        return 'fallback'
      }
    }
    await expect(loadWithFallback()).resolves.toBe('fallback')
    expect(drain().map((a) => a.target)).toEqual(['GET https://pagasa.dost.gov.ph/'])
  })

  it('blocks loopback ports nobody in-process listens on (shared Supabase stack, dev server)', async () => {
    await expect(fetch('http://127.0.0.1:54321/rest/v1/')).rejects.toThrow(BLOCKED)
    await expect(fetch('http://localhost:4000/')).rejects.toThrow(BLOCKED)
    const { server, port } = await listen()
    await close(server)
    await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow(BLOCKED) // closed: no longer ours
    expect(drain()).toHaveLength(3)
  })

  it('lets data: URLs through', async () => {
    const res = await fetch('data:text/plain,hi')
    expect(await res.text()).toBe('hi')
    expect(drain()).toEqual([])
  })

  it('keeps working for tests that stub it', async () => {
    const stub = vi.fn(async () => new Response('stubbed'))
    vi.stubGlobal('fetch', stub)
    expect(await (await fetch('https://example.com')).text()).toBe('stubbed')
    expect(stub).toHaveBeenCalledOnce()
    expect(drain()).toEqual([])
  })

  it('a bare vi.spyOn(fetch) with no implementation falls through to the guard', async () => {
    const spy = vi.spyOn(globalThis, 'fetch')
    await expect(fetch('https://example.com')).rejects.toThrow(BLOCKED)
    spy.mockRestore()
    expect(drain()).toHaveLength(1)
  })
})

describe('sockets', () => {
  it('blocks https.get, net.connect and tls.connect before any DNS or TCP', async () => {
    expect(await outcome(() => https.get('https://example.com/'))).toHaveProperty('message', expect.stringMatching(BLOCKED))
    expect(await outcome(() => net.connect(443, 'example.com'))).toHaveProperty('message', expect.stringMatching(BLOCKED))
    expect(await outcome(() => net.connect({ port: 80, host: 'example.org' }))).toHaveProperty('message', expect.stringMatching(BLOCKED))
    expect(await outcome(() => tls.connect(443, 'example.com'))).toHaveProperty('message', expect.stringMatching(BLOCKED))
    expect(await outcome(() => http.get('http://93.184.216.34/'))).toHaveProperty('message', expect.stringMatching(BLOCKED))
    const attempts = drain()
    expect(attempts.length).toBeGreaterThanOrEqual(5)
    // Blocked at the socket: no hostname ever reached a resolver, so no dns attempt exists.
    expect(attempts.every((a) => a.kind === 'socket')).toBe(true)
    expect(attempts.map((a) => a.target)).toContain('connect example.com:443')
  })

  it('blocks loopback to a port nobody in-process listens on', async () => {
    expect(await outcome(() => net.connect(54321, '127.0.0.1'))).toHaveProperty('message', expect.stringMatching(BLOCKED))
    expect(await outcome(() => net.connect({ port: 4000 }))).toHaveProperty('message', expect.stringMatching(BLOCKED))
    expect(await outcome(() => http.get('http://[::1]:55321/'))).toHaveProperty('message', expect.stringMatching(BLOCKED))
    expect(drain().map((a) => a.target)).toEqual(['connect 127.0.0.1:54321', 'connect localhost:4000', 'connect ::1:55321'])
  })

  it('does not treat unix-socket paths as network', async () => {
    // ENOENT, not [no-network]: the connect was allowed to proceed.
    const error = await outcome(() => net.connect('/nonexistent-no-network-guard.sock'))
    expect(error.message).not.toMatch(BLOCKED)
    const error2 = await outcome(() => net.connect({ path: '/nonexistent-no-network-guard.sock' }))
    expect(error2.message).not.toMatch(BLOCKED)
    expect(drain()).toEqual([])
  })

  it('treats an empty-string path as no path (Node only opens a pipe for a truthy path): host and port are still checked', async () => {
    expect(await outcome(() => net.connect({ path: '', host: 'example.com', port: 443 }))).toHaveProperty('message', expect.stringMatching(BLOCKED))
    expect(drain().map((a) => [a.kind, a.target])).toEqual([['socket', 'connect example.com:443']])
  })

  it('serves an in-process http server end to end (fetch + http.get)', async () => {
    const { server, port } = await listen()
    try {
      const viaFetch = await fetch(`http://127.0.0.1:${port}/`)
      expect(viaFetch.status).toBe(200)
      expect(await viaFetch.text()).toBe('hello')
      const viaLocalhost = await fetch(`http://localhost:${port}/`)
      expect(viaLocalhost.status).toBe(200)
      const status = await new Promise<number | undefined>((resolve, reject) => {
        http.get({ host: '127.0.0.1', port }, (res) => {
          res.resume()
          resolve(res.statusCode)
        }).on('error', reject)
      })
      expect(status).toBe(200)
      expect(drain()).toEqual([])
    } finally {
      await close(server)
    }
  })
})

describe('dns', () => {
  it('blocks dns.promises.resolveMx', async () => {
    await expect(dns.promises.resolveMx('example.com')).rejects.toThrow(BLOCKED)
    expect(drain().map((a) => [a.kind, a.target])).toEqual([['dns', 'resolveMx example.com']])
  })

  it('blocks callback dns.lookup and a resolver instance', async () => {
    const lookupError = await new Promise<Error | null>((resolve) => dns.lookup('example.com', (err) => resolve(err)))
    expect(lookupError?.message).toMatch(BLOCKED)
    const promisesLookup = dns.promises.lookup('example.net')
    await expect(promisesLookup).rejects.toThrow(BLOCKED)
    const resolverError = await new Promise<Error | null>((resolve) => new dns.Resolver().resolve4('example.com', (err) => resolve(err)))
    expect(resolverError?.message).toMatch(BLOCKED)
    await expect(new dns.promises.Resolver().resolveTxt('example.com')).rejects.toThrow(BLOCKED)
    const reverseError = await new Promise<Error | null>((resolve) => dns.reverse('8.8.8.8', (err) => resolve(err)))
    expect(reverseError?.message).toMatch(BLOCKED)
    expect(drain()).toHaveLength(5)
  })

  it("blocks an ESM named import (import { resolveMx } from 'node:dns')", async () => {
    const error = await new Promise<Error | null>((resolve) => resolveMx('example.com', (err) => resolve(err)))
    expect(error?.message).toMatch(BLOCKED)
    expect(drain()).toHaveLength(1)
  })

  it('lets localhost and IP literals through (no resolver involved)', async () => {
    const localhost = await dns.promises.lookup('localhost')
    expect(['127.0.0.1', '::1']).toContain(localhost.address)
    const literal = await dns.promises.lookup('203.0.113.7')
    expect(literal.address).toBe('203.0.113.7')
    expect(drain()).toEqual([])
  })

  it('keeps the promisified dns.lookup shape ({ address, family }) on the calls the guard allows', async () => {
    expect(await promisify(dns.lookup)('127.0.0.1')).toEqual({ address: '127.0.0.1', family: 4 })
    expect(Object.getOwnPropertySymbols(dns.lookup).map(String)).toContain('Symbol(customPromisifyArgs)')
    await expect(promisify(dns.lookup)('example.com')).rejects.toThrow(BLOCKED)
    expect(drain().map((a) => [a.kind, a.target])).toEqual([['dns', 'lookup example.com']])
  })

  it('no wrapped dns function exposes util.promisify.custom (it would make promisify hand out the unguarded original)', () => {
    const holders = { dns, 'dns.promises': dns.promises, 'dns.Resolver.prototype': dns.Resolver.prototype, 'dns.promises.Resolver.prototype': dns.promises.Resolver.prototype }
    let checked = 0
    for (const [label, holder] of Object.entries(holders)) {
      for (const [name, fn] of Object.entries(holder as unknown as Record<string, unknown>)) {
        if (typeof fn !== 'function' || !/^(lookup|lookupService|reverse|resolve\w*)$/.test(name)) continue
        checked++
        expect(Object.getOwnPropertySymbols(fn), `${label}.${name}`).not.toContain(promisify.custom)
      }
    }
    expect(checked).toBeGreaterThan(30)   // the loop really visited the wrapped functions
  })

  it('promisify(dns.lookup) / promisify(dns.resolveMx) still go through the guard (no unguarded custom promisify)', async () => {
    expect(await promisify(dns.lookup)('127.0.0.1')).toEqual({ address: '127.0.0.1', family: 4 })
    await expect(promisify(dns.lookup)('example.org')).rejects.toThrow(BLOCKED)
    await expect(promisify(dns.resolveMx)('example.org')).rejects.toThrow(BLOCKED)
    expect(drain().map((a) => [a.kind, a.target])).toEqual([['dns', 'lookup example.org'], ['dns', 'resolveMx example.org']])
  })
})

// R1-B5: a DNS record query goes to the configured resolver, whatever name it asks about, and reverse lookups ask the resolver for a
// name of an address, so none of them is "loopback" just because the QUERY looks local. lookup (getaddrinfo) stays loopback / IP only.
describe('dns resolver and reverse lookups (blocked outright)', () => {
  const settle = (start: (cb: (err: Error | null) => void) => void) => new Promise<Error | null>((resolve) => start(resolve))

  it('blocks resolver queries about loopback-looking names and instances with custom servers', async () => {
    expect((await settle((cb) => dns.resolve4('localhost', (err) => cb(err))))?.message).toMatch(BLOCKED)
    expect((await settle((cb) => dns.resolve('127.0.0.1', (err) => cb(err))))?.message).toMatch(BLOCKED)
    const resolver = new dns.Resolver()
    resolver.setServers(['127.0.0.1'])
    expect((await settle((cb) => resolver.resolveTxt('localhost', (err) => cb(err))))?.message).toMatch(BLOCKED)
    await expect(dns.promises.resolveAny('localhost')).rejects.toThrow(BLOCKED)
    await expect(new dns.promises.Resolver().resolve6('127.0.0.1')).rejects.toThrow(BLOCKED)
    expect(drain().map((a) => [a.kind, a.target])).toEqual([
      ['dns', 'resolve4 localhost'], ['dns', 'resolve 127.0.0.1'], ['dns', 'resolveTxt localhost'], ['dns', 'resolveAny localhost'], ['dns', 'resolve6 127.0.0.1'],
    ])
  })

  it('blocks reverse and lookupService even for loopback addresses (callback, promises, ESM import)', async () => {
    expect((await settle((cb) => dns.reverse('127.0.0.1', (err) => cb(err))))?.message).toMatch(BLOCKED)
    expect((await settle((cb) => reverseEsm('::1', (err) => cb(err))))?.message).toMatch(BLOCKED)
    expect((await settle((cb) => dns.lookupService('127.0.0.1', 80, (err) => cb(err))))?.message).toMatch(BLOCKED)
    await expect(dns.promises.reverse('127.0.0.1')).rejects.toThrow(BLOCKED)
    await expect(dns.promises.lookupService('127.0.0.1', 80)).rejects.toThrow(BLOCKED)
    expect(drain().map((a) => [a.kind, a.target])).toEqual([
      ['dns', 'reverse 127.0.0.1'], ['dns', 'reverse ::1'], ['dns', 'lookupService 127.0.0.1'], ['dns', 'reverse 127.0.0.1'], ['dns', 'lookupService 127.0.0.1'],
    ])
  })
})

describe('udp (node:dgram)', () => {
  const open: dgram.Socket[] = []
  const udp = (type: dgram.SocketType = 'udp4') => { const sock = dgram.createSocket(type); sock.on('error', () => {}); open.push(sock); return sock }
  afterEach(() => { for (const sock of open.splice(0)) { try { sock.close() } catch { /* already closed */ } } })

  it('blocks send to an external address, a hostname and a numeric address, and records each', () => {
    const sock = udp()
    expect(() => sock.send(Buffer.from('q'), 53, '8.8.8.8')).toThrow(BLOCKED)
    expect(() => sock.send(Buffer.from('q'), 53, 'example.com', () => {})).toThrow(BLOCKED)
    expect(() => sock.send(Buffer.from('q'), 0, 1, 53, '93.184.216.34')).toThrow(BLOCKED)
    expect(() => sock.send([Buffer.from('q')], 53, '1.1.1.1')).toThrow(BLOCKED)
    expect(drain().map((a) => [a.kind, a.target])).toEqual([
      ['udp', 'send 8.8.8.8:53'], ['udp', 'send example.com:53'], ['udp', 'send 93.184.216.34:53'], ['udp', 'send 1.1.1.1:53'],
    ])
  })

  it('blocks connect to an external address and refuses to let a connected socket send there', () => {
    const sock = udp()
    expect(() => sock.connect(53, '8.8.8.8')).toThrow(BLOCKED)
    expect(drain().map((a) => [a.kind, a.target])).toEqual([['udp', 'connect 8.8.8.8:53']])
  })

  it('allows loopback udp end to end (send with and without an address, and connect + send)', async () => {
    const server = udp()
    const received: string[] = []
    server.on('message', (msg) => received.push(msg.toString()))
    await new Promise<void>((resolve) => server.bind(0, '127.0.0.1', resolve))
    const { port } = server.address()
    const client = udp()
    await new Promise<void>((resolve) => client.send(Buffer.from('one'), port, '127.0.0.1', () => resolve()))
    await new Promise<void>((resolve) => client.send(Buffer.from('two'), port, 'localhost', () => resolve()))
    const connected = udp()
    await new Promise<void>((resolve) => connected.connect(port, '127.0.0.1', resolve))
    await new Promise<void>((resolve) => connected.send(Buffer.from('three'), () => resolve()))
    await vi.waitFor(() => expect(received.sort()).toEqual(['one', 'three', 'two']))
    expect(drain()).toEqual([])
  })
})

describe('recording', () => {
  it('exports takeBlockedNetworkAttempts, draining the same list the patches fill', async () => {
    const { takeBlockedNetworkAttempts } = await import('@/vitest.no-network')
    await fetch('https://example.com').catch(() => {})
    const taken = takeBlockedNetworkAttempts()
    expect(taken).toHaveLength(1)
    expect(taken[0].kind).toBe('fetch')
    expect(takeBlockedNetworkAttempts()).toEqual([])
  })

  it('assertNoBlockedNetworkAttempts (the afterEach body) fails a swallowed attempt and drains the list', async () => {
    const { assertNoBlockedNetworkAttempts } = await import('@/vitest.no-network')
    expect(() => assertNoBlockedNetworkAttempts('during this test')).not.toThrow() // nothing recorded yet
    await fetch('https://example.com/swallowed').catch(() => {})
    await expect(dns.promises.resolveMx('example.net')).rejects.toThrow()
    expect(() => assertNoBlockedNetworkAttempts('during this test')).toThrow(
      /2 live network call\(s\) were attempted during this test, even if the code under test swallowed the error:\n  - fetch GET https:\/\/example\.com\/swallowed \(during "[^"]*assertNoBlockedNetworkAttempts[^"]*"\)\n  - dns resolveMx example\.net/,
    )
    expect(drain()).toEqual([])
  })
})

// vmForks gives every test file its OWN globalThis (so the guard module is evaluated again, with a fresh alias) while the Node
// builtins stay shared by the worker. Simulated here: forget the alias, reset the module registry, evaluate the guard again. The
// re-evaluation runs while the file is being collected because importing the guard registers afterEach / afterAll hooks.
// Production failure caught: a new file's realm re-patching net / dns / dgram on top of the previous file's wrappers, stacking one
// wrapper (and keeping one dead realm alive) per dom test file in a worker.
describe('a second realm evaluating the guard in the same process', async () => {
  const STATE_KEY = Symbol.for('eaglewatch.vitest.noNetworkGuard')
  const holder = globalThis as unknown as Record<symbol, unknown>
  const before = {
    connect: net.Socket.prototype.connect,
    lookup: dns.lookup,
    promisesLookup: dns.promises.lookup,
    fetch: globalThis.fetch,
    state: holder[STATE_KEY],
  }
  delete holder[STATE_KEY]
  vi.resetModules()
  const reevaluated = await import('@/vitest.no-network')

  it('patches the Node builtins once per process, not once per realm', () => {
    expect(net.Socket.prototype.connect).toBe(before.connect)
    expect(dns.lookup).toBe(before.lookup)
    expect(dns.promises.lookup).toBe(before.promisesLookup)
  })

  it('does not wrap fetch a second time in the same realm', () => {
    expect(globalThis.fetch).toBe(before.fetch)
  })

  it('re-creates the global alias pointing at the same process-wide state', () => {
    expect(holder[STATE_KEY]).toBe(before.state)
  })

  it('still records and drains a blocked attempt made after the re-evaluation', async () => {
    await expect(fetch('https://example.com/second-realm')).rejects.toThrow(BLOCKED)
    await expect(dns.promises.resolveMx('example.net')).rejects.toThrow(BLOCKED)
    expect(guardState()?.attempts.map((a) => a.kind)).toEqual(['fetch', 'dns'])
    expect(reevaluated.takeBlockedNetworkAttempts().map((a) => a.kind)).toEqual(['fetch', 'dns'])
    expect(drain()).toEqual([])
  })
})
