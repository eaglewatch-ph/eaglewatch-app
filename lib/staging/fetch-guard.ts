// Fail-closed outbound guard for server-side fetch (Node + Edge), installed first thing in instrumentation.ts.
//
// Denied requests never reach the network: they get a 451. Allowed requests are sent with redirect handling taken
// over by the guard: only SAME-ORIGIN redirects are followed (max 5), each hop is re-judged with its own method, and
// a cross-origin redirect is a 451 even to another allowed host, so credentials in headers (Authorization, apikey,
// cookies) can never be forwarded to a second origin. No-op off staging.
import { isOutboundAllowed } from './outbound-policy'
import { isStaging, type StagingEnv } from './flag'

const MAX_HOPS = 5
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const INSTALLED = Symbol.for('eaglewatch.staging.fetchGuard')

function blocked(host: string): Response {
  console.warn('[staging] outbound blocked', { host })
  return new Response(null, { status: 451, headers: { 'x-staging-blocked': '1' } })
}

function hostForLog(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase()
  } catch {
    return 'invalid'
  }
}

export function guardFetch(inner: typeof fetch, env: StagingEnv = process.env): typeof fetch {
  return async function guardedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    if (!isStaging(env)) return inner(input, init)

    const fromRequest = typeof Request !== 'undefined' && input instanceof Request ? input : null
    let url = fromRequest ? fromRequest.url : String(input)
    let method = (init?.method ?? fromRequest?.method ?? 'GET').toUpperCase()

    // Checked BEFORE anything is read or sent.
    if (!isOutboundAllowed(url, { method }, env)) return blocked(hostForLog(url))

    // The caller chose to see redirects (or to fail on them): honoured as is, nothing is followed.
    const callerRedirect = init?.redirect ?? fromRequest?.redirect
    if (callerRedirect === 'manual' || callerRedirect === 'error') {
      return inner(fromRequest && !init ? fromRequest : input, init)
    }

    let headers = new Headers(init?.headers ?? fromRequest?.headers)
    let body: BodyInit | null | undefined = init?.body
    if (body === undefined && fromRequest && method !== 'GET' && method !== 'HEAD') {
      body = await fromRequest.clone().arrayBuffer()
    }
    const rest: RequestInit = { ...init }
    if (!rest.signal && fromRequest) rest.signal = fromRequest.signal

    for (let hop = 0; ; hop++) {
      const hopInit: RequestInit = { ...rest, method, headers, redirect: 'manual' }
      if (body !== undefined && body !== null) hopInit.body = body
      else delete hopInit.body
      const res = await inner(url, hopInit)
      if (!REDIRECT_STATUSES.has(res.status)) return res
      const location = res.headers.get('location')
      if (!location) return res

      if (hop >= MAX_HOPS) return blocked(hostForLog(url))
      let next: URL
      try {
        next = new URL(location, url)
      } catch {
        return blocked(hostForLog(url))
      }
      if (next.origin !== new URL(url).origin) return blocked(next.hostname.toLowerCase())

      // Fetch semantics: 303 (and 301/302 after a POST) becomes a bodiless GET; 307/308 keep method and body.
      const toGet = res.status === 303 ? method !== 'HEAD' : (res.status === 301 || res.status === 302) && method === 'POST'
      if (toGet) {
        method = 'GET'
        body = undefined
        headers = new Headers(headers)
        for (const h of ['content-type', 'content-length', 'content-encoding', 'content-language', 'content-location']) headers.delete(h)
      } else if (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream) {
        // A one-shot stream cannot be replayed to the next hop.
        return blocked(hostForLog(url))
      }
      if (!isOutboundAllowed(next, { method }, env)) return blocked(next.hostname.toLowerCase())
      url = next.toString()
    }
  } as typeof fetch
}

/** Wrap globalThis.fetch once (symbol-marked), only under staging. */
export function installStagingFetchGuard(env: StagingEnv = process.env): void {
  if (!isStaging(env)) return
  const current = globalThis.fetch as typeof fetch & { [INSTALLED]?: true }
  if (current[INSTALLED]) return
  const guarded = guardFetch(current.bind(globalThis), env) as typeof fetch & { [INSTALLED]?: true }
  guarded[INSTALLED] = true
  globalThis.fetch = guarded
}
