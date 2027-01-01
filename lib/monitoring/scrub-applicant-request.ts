// Sentry `beforeSend` and `beforeSendTransaction` for the server and edge SDKs.
// Both run with `sendDefaultPii: true`, which sends headers, cookies, query
// strings and request bodies, and copies the headers and cookies into span
// attributes. On the applicant pages those hold names, cell numbers, the room
// code, the screen key and the phone's token.
import type { Event } from '@sentry/nextjs'
import { APPLY_COOKIE, SCREEN_COOKIE } from '@/lib/applicants/cookie-names'

const COVERED_PATHS = [
  '/apply',
  '/api/public/apply',
  '/api/public/applicant-status',
  '/dashboard/admin/human-resources/applicants',
]

// The contexts the SDK writes itself. Any other one is something code attached.
const SDK_CONTEXTS = new Set([
  'trace', 'runtime', 'os', 'device', 'app', 'culture', 'cloud_resource', 'nextjs', 'response', 'otel', 'react',
])

const OUR_COOKIES = new Set<string>([APPLY_COOKIE, SCREEN_COOKIE])
// `http.request.header.cookie.<name>` is how the SDK spells one cookie on a span.
const OUR_COOKIE_ATTRIBUTE = new RegExp(
  `^http\\.(?:request|response)\\.header\\.(?:set_)?cookie\\.(?:${[...OUR_COOKIES].join('|')})$`,
)
const COOKIE_HEADER_ATTRIBUTE = /^http\.(?:request|response)\.header\.(?:set_)?cookie$/
// On a covered path: query parts, every header but the user agent, bodies, action arguments.
const COVERED_DROP_ATTRIBUTE =
  /^(?:http|url)\.(?:query|fragment)$|^http\.(?:request|response)\.(?:body\.|header\.(?!user_agent$))|server_action|form_data/

type Bag = Record<string, unknown>

function isBag(value: unknown): value is Bag {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The route path in a URL, a "POST /path" name or a "/app/(group)/path/route" name. */
function pathOf(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const absolute = /https?:\/\/[^/?#\s]+(\/[^?#\s]*)?/.exec(value)
  const path = absolute ? (absolute[1] ?? '/') : /(?:^|\s)(\/[^?#\s]*)/.exec(value)?.[1]
  return path?.replace(/\/\([^/]*\)/g, '').replace(/^\/app(?=\/)/, '') ?? null
}

function isCovered(event: Event): boolean {
  const nextjs: unknown = event.contexts?.nextjs
  // A server action or render error may carry no URL: Next's path and the route name stand in.
  const names = [
    event.request?.url,
    event.transaction,
    ...(isBag(nextjs) ? [nextjs.request_path, nextjs.router_path] : []),
  ]
  return names.some((name) => {
    const path = pathOf(name)
    return path !== null && COVERED_PATHS.some((covered) => path === covered || path.startsWith(`${covered}/`))
  })
}

function withoutQuery(value: string): string {
  return value.replace(/[?#][\s\S]*$/, '')
}

/** Removes the two applicant cookies from a raw `cookie` header held at `bag[key]`. */
function stripCookieString(bag: Bag, key: string): void {
  const header = bag[key]
  if (typeof header !== 'string') {
    delete bag[key]
    return
  }
  const parts = header.split(';')
  const kept = parts.filter((part) => !OUR_COOKIES.has(part.split('=')[0].trim()))
  if (kept.length === parts.length) return
  if (kept.length === 0) delete bag[key]
  else bag[key] = kept.join(';').trim()
}

/** `event.request.cookies` and the raw header: the only change on an unrelated event. */
function stripRequestCookies(request: Bag): void {
  if (isBag(request.cookies)) {
    for (const name of OUR_COOKIES) delete request.cookies[name]
  } else if (request.cookies !== undefined) {
    stripCookieString(request, 'cookies')
  }
  const headers = request.headers
  if (isBag(headers)) {
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === 'cookie') stripCookieString(headers, key)
    }
  } else if (headers !== undefined) {
    delete request.headers
  }
}

/** Span attributes, `contexts.trace.data` and breadcrumb data. */
function scrubAttributes(data: unknown, covered: boolean): void {
  if (!isBag(data)) return
  for (const [key, value] of Object.entries(data)) {
    if (OUR_COOKIE_ATTRIBUTE.test(key) || (covered && COVERED_DROP_ATTRIBUTE.test(key))) delete data[key]
    else if (COOKIE_HEADER_ATTRIBUTE.test(key)) stripCookieString(data, key)
    else if (covered && typeof value === 'string') data[key] = withoutQuery(value)
  }
}

/** On a covered path the request keeps its method, its address without the query and the user agent. */
function reduceRequest(event: Event): void {
  const request: unknown = event.request
  if (!isBag(request)) {
    delete event.request
    return
  }
  const headers = isBag(request.headers) ? request.headers : {}
  const userAgent = Object.entries(headers).find(([key]) => key.toLowerCase() === 'user-agent')?.[1]
  event.request = {
    ...(typeof request.method === 'string' ? { method: request.method } : {}),
    ...(typeof request.url === 'string' ? { url: withoutQuery(request.url) } : {}),
    ...(typeof userAgent === 'string' ? { headers: { 'user-agent': userAgent } } : {}),
  }
}

function scrub(event: Event): void {
  const covered = isCovered(event)

  if (covered) reduceRequest(event)
  else if (event.request) stripRequestCookies(event.request as Bag)

  scrubAttributes(event.contexts?.trace?.data, covered)
  event.spans?.forEach((span) => {
    scrubAttributes(span.data, covered)
    if (covered && span.description) span.description = withoutQuery(span.description)
  })

  if (!covered) return

  // Server action arguments and results land in `extra`, under names we do not control.
  delete event.extra
  const contexts = event.contexts as Bag | undefined
  if (contexts) {
    for (const key of Object.keys(contexts)) {
      if (!SDK_CONTEXTS.has(key)) delete contexts[key]
    }
    const { nextjs, otel } = contexts
    if (isBag(nextjs) && typeof nextjs.request_path === 'string') nextjs.request_path = withoutQuery(nextjs.request_path)
    if (isBag(otel)) scrubAttributes(otel.attributes, covered)
  }
  if (event.transaction) event.transaction = withoutQuery(event.transaction)
  // An outgoing address keeps its path only: today's status lookup filters by last name.
  event.breadcrumbs?.forEach((breadcrumb) => scrubAttributes(breadcrumb.data, covered))
  event.exception?.values?.forEach((exception) => {
    exception.stacktrace?.frames?.forEach((frame) => delete frame.vars)
  })
}

export function scrubApplicantRequest<T extends Event>(event: T): T {
  try {
    scrub(event)
  } catch {
    // A throw here would lose the report: send it without the parts that can hold personal data.
    delete event.request
    delete event.breadcrumbs
    delete event.spans
    delete event.extra
    delete event.contexts
  }
  return event
}
