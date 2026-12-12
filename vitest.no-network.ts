// Runtime guard: code running IN a Vitest test worker can never make a live network call. Imported for its side effects at the top of
// BOTH setup files (vitest.setup.ts, vitest.setup.node.ts).
//
// WHY: on 2026-10-08 lib/dashboard/anomalies/__tests__/load.test.ts made a live HTTPS fetch to pagasa.dost.gov.ph. The
// production code swallowed the failure, so the test just passed — slowly — and nobody noticed. A guard that only
// makes the call fail would miss that class, so every blocked attempt is also RECORDED and fails the test in
// afterEach even when the code under test caught the error.
//
// WHERE it hooks (the lowest layers, so every client is covered): globalThis.fetch (reads the URL, gives a readable
// message), net.Socket.prototype.connect (http/https/tls, Node's built-in undici fetch, npm undici, WebSocket, pg: all
// end up here, BEFORE any DNS or TCP happens), dns (lookup / resolve* / reverse, callback + promises + Resolver),
// which a library can call without ever opening a socket (an MX check, say), and node:dgram (UDP send / connect, which
// never touch net.Socket).
//
// LOOPBACK is allowed only to a port THIS worker is listening on (a test that starts an http.createServer). Any other
// loopback port — the shared Supabase stack on 54321/55321, a dev server on 4000 — belongs to other sessions, so it is
// blocked like the internet. UDP is allowed to loopback only. Unix-socket / named-pipe paths are not network and pass. There is deliberately no env
// escape hatch: mock at the seam (vi.mock the module, or vi.stubGlobal('fetch', …)).
//
// NOT COVERED (the limit of an in-process monkey patch; every hook above lives in this one process):
//  - CHILD PROCESSES. A test that spawns node or a CLI (child_process.spawn / exec / execFile / fork) starts a fresh process that never ran
//    this file, so its network calls are neither blocked nor recorded. Not closed on purpose: legitimate tests spawn node on purpose
//    (scripts/__tests__/smoke-hydration, the reseed-* tests, check-action-authz, sql-arms-frozen-completeness), and a NODE_OPTIONS=--import
//    preload would put the guard (and its afterEach hooks, which need vitest) into scripts that are not test workers. Those spawned scripts
//    must take their own seam (an injected fetch / a --dry-run) or be network-free by construction.
//  - WORKER THREADS. A `new Worker` gets its own module registry and its own patched-once builtins, so the patches above do not reach it.
//  - jsdom's SYNCHRONOUS XMLHttpRequest. jsdom runs it in a spawnSync'd child node process (a child process, as above). The ASYNC XHR and
//    fetch paths stay in-process and are covered.
// So the guarantee is "no live call from the test worker's own process", not "no live call from anything a test starts".
import dgram from 'node:dgram'
import type DnsModule from 'node:dns'
import net from 'node:net'
import { promisify } from 'node:util'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { afterAll, afterEach, expect } from 'vitest'

// dns is taken WITHOUT a static ESM import on purpose: a vm pool (vmForks) builds the context's 'node:dns' module namespace once, copying the
// builtin's named exports at that moment, so an `import dns from 'node:dns'` ahead of install() could leave a later
// `import { resolveMx } from 'node:dns'` in the first file of a worker pointing at the unpatched original.
const dns: typeof DnsModule = process.getBuiltinModule?.('node:dns') ?? createRequire(import.meta.url)('node:dns')

export type BlockedNetworkAttempt = { kind: 'fetch' | 'socket' | 'dns' | 'udp'; target: string; testName: string | undefined }

type GuardState = {
  installed: boolean
  attempts: BlockedNetworkAttempt[]
  listeningPorts: Set<number>
  /** Records an attempt and returns the Error to throw. Replaced by every evaluation of this module, so the Error class and
   *  expect.getState() always belong to the test file that is running now (see "Process-wide state" below). */
  block: (kind: BlockedNetworkAttempt['kind'], target: string) => Error
}

// Process-wide state: the Node builtins are patched once per process, and every later evaluation of this module (the next test file)
// must keep feeding the same attempt list and port set. Where that state lives depends on the pool:
//  - forks / threads with isolation: one fresh worker (or module registry) per file, so a plain module-scope object would do.
//  - vmForks (the dom project): every test file gets its OWN globalThis (a fresh vm context) but the worker's Node builtins (net, dns,
//    dgram) and process are shared by all of them. A flag kept on globalThis would be lost with each file's realm, and the next file would
//    patch the builtins again on top of the previous wrapper (one stacked wrapper per file, each keeping its file's whole realm alive).
// So the state is hung ON the patched builtin (a non-enumerable property of the installed net.Socket.prototype.connect wrapper), which
// every realm in the process can reach, and each evaluation re-publishes it on its own globalThis, where the guard tests drain it.
const STATE_KEY = Symbol.for('eaglewatch.vitest.noNetworkGuard')
const connectHolder = net.Socket.prototype.connect as unknown as Record<symbol, GuardState | undefined>
const state: GuardState = connectHolder[STATE_KEY] ?? { installed: false, attempts: [], listeningPorts: new Set(), block }
state.block = block
;(globalThis as unknown as Record<symbol, GuardState | undefined>)[STATE_KEY] = state

/** Drains and returns every blocked attempt recorded so far. For the guard's own tests: they assert on a swallowed
 *  attempt, then drain so the afterEach below does not fail them. */
export function takeBlockedNetworkAttempts(): BlockedNetworkAttempt[] {
  return state.attempts.splice(0)
}

const HINT = "mock it (vi.mock the module, or vi.stubGlobal('fetch', …))"

function currentTestName(): string | undefined {
  try {
    return expect.getState().currentTestName
  } catch {
    return undefined
  }
}

// A function declaration (hoisted): the state above stores it, and the shared builtin wrappers call it as state.block(...).
function block(kind: BlockedNetworkAttempt['kind'], target: string): Error {
  state.attempts.push({ kind, target, testName: currentTestName() })
  return new Error(`[no-network] unit test tried a live network call: ${kind} ${target} — ${HINT}`)
}

function bareHost(host: string): string {
  return host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
}

function isLoopbackHost(rawHost: string): boolean {
  const host = bareHost(rawHost)
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  if (host === '0.0.0.0' || host === '::' || host === '::1') return true // unspecified address connects to this machine
  if (/^127(\.\d{1,3}){3}$/.test(host)) return true
  if (/^::ffff:127(\.\d{1,3}){3}$/.test(host)) return true
  return /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(host) // the hex spelling of ::ffff:127.x.y.z
}

function isAllowedTcpTarget(host: string, port: number): boolean {
  return isLoopbackHost(host) && state.listeningPorts.has(port)
}

function install() {
  if (state.installed) return
  state.installed = true

  // net.Server: remember the port this worker binds so loopback to it keeps working.
  const originalListen = net.Server.prototype.listen
  net.Server.prototype.listen = function (this: net.Server, ...args: unknown[]) {
    this.once('listening', () => {
      const address = this.address()
      if (!address || typeof address !== 'object') return
      const { port } = address
      state.listeningPorts.add(port)
      // A closed server no longer listens: a connect to its old port must not count as in-process.
      this.once('close', () => state.listeningPorts.delete(port))
    })
    return (originalListen as (...a: unknown[]) => net.Server).apply(this, args)
  } as typeof net.Server.prototype.listen

  // net.Socket.connect: mirror Node's own argument normalisation just enough to find the target.
  const originalConnect = net.Socket.prototype.connect
  net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
    // net.createConnection / tls.connect hand over Node's already-normalised [options, cb] array.
    const first = Array.isArray(args[0]) ? (args[0] as unknown[])[0] : args[0]
    let host: string | undefined
    let port: number | undefined
    if (first !== null && typeof first === 'object') {
      const options = first as { path?: unknown; port?: unknown; host?: unknown }
      // A (non-empty) path means a unix socket / named pipe: not network, so port stays undefined and the connect proceeds. Node only
      // opens a pipe for a TRUTHY path, so path: '' still connects to host:port and must be checked like any other target.
      if (!options.path) {
        if (options.port !== undefined) port = Number(options.port)
        host = typeof options.host === 'string' && options.host ? options.host : 'localhost'
      }
    } else if (typeof first === 'string' && Number.isNaN(Number(first))) {
      // a pipe / unix-socket path, as above
    } else if (first !== undefined) {
      port = Number(first)
      host = typeof args[1] === 'string' && args[1] ? args[1] : 'localhost'
    }
    if (port !== undefined && host !== undefined && !isAllowedTcpTarget(host, port)) {
      throw state.block('socket', `connect ${host}:${port}`)
    }
    return (originalConnect as (...a: unknown[]) => net.Socket).apply(this, args)
  } as typeof net.Socket.prototype.connect

  // dgram: UDP never goes through net.Socket.prototype.connect, so send / connect are checked here. Loopback only (no listening-port
  // bookkeeping: a unit test that talks UDP to itself binds its own socket); a numeric external address would also skip the dns guard below.
  const loopbackUdp = (address: string | undefined) => address === undefined || isLoopbackHost(address)
  const originalDgramConnect = dgram.Socket.prototype.connect
  dgram.Socket.prototype.connect = function (this: dgram.Socket, ...args: unknown[]) {
    const address = typeof args[1] === 'string' ? args[1] : undefined   // connect(port[, address][, callback])
    if (!loopbackUdp(address)) throw state.block('udp', `connect ${address}:${args[0]}`)
    return (originalDgramConnect as (...a: unknown[]) => void).apply(this, args)
  } as typeof dgram.Socket.prototype.connect
  const originalSend = dgram.Socket.prototype.send
  dgram.Socket.prototype.send = function (this: dgram.Socket, ...args: unknown[]) {
    // send(msg[, offset, length][, port][, address][, callback]): the only string that is not a bare number is the address, and an
    // unconnected socket with none sends to loopback. A connected socket's target was already checked by connect above.
    const rest = args.slice(1)
    const address = rest.find((a): a is string => typeof a === 'string' && !/^\d+$/.test(a))
    if (!loopbackUdp(address)) {
      const port = typeof rest[1] === 'number' && typeof rest[2] === 'number' ? rest[2] : rest[0]
      throw state.block('udp', `send ${address}:${port}`)
    }
    return (originalSend as (...a: unknown[]) => void).apply(this, args)
  } as typeof dgram.Socket.prototype.send

  // dns: fail BEFORE a lookup is sent. `allow` says which first arguments never reach a resolver.
  const lookupAllowed = (host: string) => !host || net.isIP(host) !== 0 || isLoopbackHost(host)
  const CALLBACK_AND_PROMISE_API = ['lookupService', 'reverse', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCaa',
    'resolveCname', 'resolveMx', 'resolveNaptr', 'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv', 'resolveTlsa',
    'resolveTxt']
  const guardDns = (target: object, names: string[], promises: boolean, allowed: (host: string) => boolean) => {
    const holder = target as Record<string, unknown>
    for (const name of names) {
      const original = holder[name]
      if (typeof original !== 'function') continue
      const wrapper = function (this: unknown, ...args: unknown[]) {
        const host = typeof args[0] === 'string' ? args[0] : String(args[0] ?? '')
        if (allowed(host)) return (original as (...a: unknown[]) => unknown).apply(this, args)
        const error = state.block('dns', `${name} ${host}`)
        if (promises) return Promise.reject(error)
        const callback = args[args.length - 1]
        if (typeof callback !== 'function') throw error
        process.nextTick(callback, error)
        return undefined
      }
      // Carry over the original's own symbol properties, EXCEPT util.promisify.custom: Node's promisify-args marker (customPromisifyArgs on
      // dns.lookup / lookupService) is how `util.promisify(dns.lookup)('127.0.0.1')` resolves { address, family } instead of a bare string. A
      // custom promisify would be returned by util.promisify as is, so copying it would hand out the ORIGINAL, unguarded implementation; without
      // it promisify wraps this guarded wrapper.
      for (const symbol of Object.getOwnPropertySymbols(original)) {
        if (symbol === promisify.custom) continue
        Object.defineProperty(wrapper, symbol, Object.getOwnPropertyDescriptor(original, symbol) as PropertyDescriptor)
      }
      holder[name] = wrapper
    }
  }
  // resolve* / reverse / lookupService ask the configured RESOLVER (a DNS server on the network, or this machine's resolver service),
  // whatever name or address is queried, so a loopback-looking argument proves nothing: blocked outright. Only lookup (getaddrinfo) is
  // allowed, and only for names that never leave the machine.
  const never = () => false
  guardDns(dns, ['lookup'], false, lookupAllowed)
  guardDns(dns, CALLBACK_AND_PROMISE_API, false, never)
  guardDns(dns.Resolver.prototype, CALLBACK_AND_PROMISE_API, false, never)
  guardDns(dns.promises, ['lookup'], true, lookupAllowed)
  guardDns(dns.promises, CALLBACK_AND_PROMISE_API, true, never)
  guardDns(dns.promises.Resolver.prototype, CALLBACK_AND_PROMISE_API, true, never)
  // Make `import { resolveMx } from 'node:dns'` see the patched functions, not the originals (dgram's prototype patch needs no refresh).
  syncBuiltinESMExports()

  // Last: the state becomes discoverable by later realms only once every patch above is in place.
  Object.defineProperty(net.Socket.prototype.connect, STATE_KEY, { value: state, enumerable: false })
}

install()

// fetch is per realm, not per process: under vmForks each test file has its own globalThis.fetch to wrap. The marker on the wrapper
// stops a second evaluation in the same realm from wrapping it twice. The wrapper reaches the shared state and state.block, so it
// records into the same list and names the running test.
const FETCH_MARK = Symbol.for('eaglewatch.vitest.noNetworkGuard.fetch')
function installFetchGuard() {
  const originalFetch = globalThis.fetch
  if (typeof originalFetch !== 'function' || (originalFetch as unknown as Record<symbol, unknown>)[FETCH_MARK]) return
  const guardedFetch = function guardedFetch(input: RequestInfo | URL, init?: RequestInit) {
    let url: URL | undefined
    try {
      url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url)
    } catch {
      // Relative / invalid URL: fetch itself rejects it, nothing goes on the wire.
    }
    if (url && url.protocol !== 'data:' && url.protocol !== 'blob:') {
      const port = Number(url.port) || (url.protocol === 'https:' || url.protocol === 'wss:' ? 443 : 80)
      if (!isAllowedTcpTarget(url.hostname, port)) {
        const method = (init?.method ?? (input instanceof Request ? input.method : undefined) ?? 'GET').toUpperCase()
        return Promise.reject(state.block('fetch', `${method} ${url.href}`))
      }
    }
    return originalFetch.call(globalThis, input, init)
  } as typeof fetch
  Object.defineProperty(guardedFetch, FETCH_MARK, { value: true, enumerable: false })
  globalThis.fetch = guardedFetch
}
// fetch: read the URL for a readable message; the socket patch in install() remains the backstop.
installFetchGuard()

/** Throws one Error listing (and draining) every blocked attempt. The afterEach / afterAll hooks below call it. */
export function assertNoBlockedNetworkAttempts(where: string) {
  const attempts = takeBlockedNetworkAttempts()
  if (attempts.length === 0) return
  const lines = attempts.map((a) => `  - ${a.kind} ${a.target}${a.testName ? ` (during "${a.testName}")` : ' (outside any test)'}`)
  throw new Error(
    `[no-network] ${attempts.length} live network call(s) were attempted ${where}, even if the code under test swallowed the error:\n${lines.join('\n')}\n${HINT}`,
  )
}

// Stack order: this runs after the test file's own afterEach hooks, so a guard test that drains first stays green.
afterEach(() => assertNoBlockedNetworkAttempts('during this test'))
// Anything recorded after the last test (a stray timer, teardown).
afterAll(() => assertNoBlockedNetworkAttempts('outside a test (import time or after teardown)'))
