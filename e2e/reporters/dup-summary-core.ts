// Pure logic shared by the dup-probe fixture (e2e/fixtures/test.ts) and the dup-summary reporter
// (e2e/reporters/dup-summary.ts). No Playwright and no DOM imports on purpose: it is unit-tested by
// scripts/__tests__/e2e-dup-summary.test.ts under Vitest (which excludes e2e/** itself).

/** A console line from the in-page probe starts with this; the rest is `<kind> <json>`. */
export const PROBE_PREFIX = '[dup-probe] '

/** The annotation every probed attempt carries; the reporter fails the run for an attempt without it. */
export const PROBE_ANNOTATION = 'dup-probe'

/** Name of the JSON attachment holding an attempt's events. */
export const PROBE_ATTACHMENT = 'dup-probe'

/** Name of the per-page request timeline attachment; written only for an attempt that recorded a dup window. */
export const NETWORK_ATTACHMENT = 'dup-probe-network'

/** Entries kept per page in the request timeline, and the longest `path` kept per entry. */
export const NETWORK_CAP = 200
export const NETWORK_PATH_MAX = 160

/** Hydration / streaming-script errors worth recording (React #418/#421/#423, $RC/$RS/$RV/$RX, parentNode). */
export const HYDRATION_RE = /hydrat|#418|#421|#423|\$R[CSVX]|parentNode|did not match/i

export type DupProbeEvent = {
  /** dup-window | stuck-segment | hydration | window-error | page-error | end-state */
  kind: string
  at: number
  url?: string
  /** dup-window: the streamed segment (`S:N`) and the element id that exists both inside and outside it. */
  seg?: string
  id?: string
  text?: string
  [extra: string]: unknown
}

/** One attempt of one test, as the reporter sees it. */
export type Attempt = {
  title: string
  retry: number
  status: string
  hasMarker: boolean
  events: DupProbeEvent[]
}

export type Summary = {
  dupWindows: number
  dupTests: number
  stuckSegments: number
  hydrationErrors: number
  /** Report-only end-of-test states (duplicate ids / still-parked segments). */
  endStates: number
  offenders: Offender[]
}

export type Offender = { kind: string; test: string; url: string; id: string }

/** Parse a `[dup-probe] <kind> <json>` console line from the in-page probe; null for anything else. */
export function parseProbeConsole(text: string): { kind: string; data: Record<string, unknown> } | null {
  if (!text.startsWith(PROBE_PREFIX)) return null
  const rest = text.slice(PROBE_PREFIX.length)
  const space = rest.indexOf(' ')
  if (space <= 0) return null
  const kind = rest.slice(0, space)
  try {
    const data = JSON.parse(rest.slice(space + 1))
    return { kind, data: data && typeof data === 'object' ? (data as Record<string, unknown>) : {} }
  } catch {
    return { kind, data: { raw: rest.slice(space + 1, space + 400) } }
  }
}

export const isHydrationText = (text: string): boolean => HYDRATION_RE.test(text)

/** The failure message for an attempt that saw dup windows; null when it saw none. Names url, segment and id. */
export function dupWindowFailureMessage(events: readonly DupProbeEvent[]): string | null {
  const dups = events.filter((e) => e.kind === 'dup-window')
  if (dups.length === 0) return null
  const lines = dups.slice(0, 10).map((e) => `  - url=${e.url ?? '?'} segment=${e.seg ?? '?'} id=${e.id ?? '?'} (+${e.atMs ?? '?'}ms)`)
  const more = dups.length > 10 ? `\n  … and ${dups.length - 10} more` : ''
  return (
    `dup-probe: ${dups.length} dup window${dups.length === 1 ? '' : 's'} — an id inside a parked streamed segment ` +
    `(<div hidden id="S:N">) also exists outside it, i.e. a Suspense boundary was client-rendered before its server ` +
    `copy was revealed (the "element resolved to 2 elements" flake). Full event list: the "dup-probe" attachment.\n` +
    lines.join('\n') +
    more
  )
}

const eventUrl = (e: DupProbeEvent): string => (typeof e.url === 'string' ? e.url : '')

/** Count every attempt (retries included). */
export function summarize(attempts: readonly Attempt[]): Summary {
  const dupTitles = new Set<string>()
  const s: Summary = { dupWindows: 0, dupTests: 0, stuckSegments: 0, hydrationErrors: 0, endStates: 0, offenders: [] }
  for (const a of attempts) {
    for (const e of a.events) {
      if (e.kind === 'dup-window') {
        s.dupWindows++
        dupTitles.add(a.title)
        s.offenders.push({ kind: 'dup-window', test: a.title, url: eventUrl(e), id: String(e.id ?? '') })
      } else if (e.kind === 'stuck-segment') {
        s.stuckSegments++
        s.offenders.push({ kind: 'stuck-segment', test: a.title, url: eventUrl(e), id: String(e.id ?? '') })
      } else if (e.kind === 'hydration') {
        s.hydrationErrors++
        s.offenders.push({ kind: 'hydration', test: a.title, url: eventUrl(e), id: String(e.text ?? '').slice(0, 80) })
      } else if (e.kind === 'end-state') {
        s.endStates++
        const dupIds = Array.isArray(e.dupIds) ? (e.dupIds as unknown[]).join(',') : ''
        s.offenders.push({ kind: 'end-state', test: a.title, url: eventUrl(e), id: dupIds || `${e.hiddenSegments ?? 0} parked segment(s)` })
      }
    }
  }
  s.dupTests = dupTitles.size
  // dup windows first: they are the kind under investigation
  const order = ['dup-window', 'stuck-segment', 'hydration', 'end-state']
  s.offenders.sort((x, y) => order.indexOf(x.kind) - order.indexOf(y.kind))
  return s
}

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`

/** The job-summary line. A dup window FAILS its test (the fixture's dupProbeFail, default true); stuck segments and hydration errors are only counted. */
export function formatSummaryLine(s: Summary): string {
  return (
    `Dup-window probe: ${plural(s.dupWindows, 'dup window')} in ${plural(s.dupTests, 'test')} (each fails its test) · ` +
    `${plural(s.stuckSegments, 'stuck segment')} · ${plural(s.hydrationErrors, 'hydration error')} (stuck segments and hydration errors are report-only)`
  )
}

export const OFFENDER_CAP = 20

const cell = (v: string): string => v.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim()

/** Markdown table of offenders, capped; '' when there are none. */
export function formatOffendersTable(s: Summary, cap: number = OFFENDER_CAP): string {
  if (s.offenders.length === 0) return ''
  const rows = s.offenders.slice(0, cap).map((o) => `| ${o.kind} | ${cell(o.test)} | ${cell(o.url)} | ${cell(o.id)} |`)
  const more = s.offenders.length > cap ? `\n\n_… and ${s.offenders.length - cap} more (see the dup-probe attachments in the report)_` : ''
  return `| kind | test | url | id |\n|---|---|---|---|\n${rows.join('\n')}${more}`
}

/** Statuses of an attempt that actually ran the test body's fixtures (not a declaration-time skip). */
const RAN = new Set(['passed', 'failed', 'timedOut', 'interrupted'])

/** Titles of attempts that ran without the adoption marker (deduplicated, in first-seen order). */
export function unmarkedTests(attempts: readonly Attempt[]): string[] {
  const out: string[] = []
  for (const a of attempts) if (RAN.has(a.status) && !a.hasMarker && !out.includes(a.title)) out.push(a.title)
  return out
}

/**
 * Whether the reporter fails the run. Only the adoption check does: a test that ran without the fixture's annotation.
 * Dup windows (and every other probe event) never fail the run here; the fixture fails the attempt for a dup window
 * itself (`dupProbeFail`, default true).
 */
export const runShouldFail = (attempts: readonly Attempt[]): boolean => unmarkedTests(attempts).length > 0

/** One request in a page's timeline. Never carries header values or bodies. */
export type NetworkEntry = {
  /** ms since the page's first request */
  at: number
  method: string
  /** pathname + search, truncated to NETWORK_PATH_MAX */
  path: string
  /** a Next server-action POST (`next-action` header present) */
  action: boolean
  /** an RSC payload fetch (`_rsc=` in the URL) */
  rsc: boolean
}

/** Pure shape of a request for the timeline (the fixture maps a Playwright Request onto it). */
export type NetworkRequestInfo = { url: string; method: string; hasActionHeader: boolean }

export function toNetworkEntry(req: NetworkRequestInfo, at: number): NetworkEntry {
  let path = req.url
  let rsc = /[?&]_rsc=/.test(req.url)
  try {
    const u = new URL(req.url)
    path = u.pathname + u.search
    rsc = u.searchParams.has('_rsc')
  } catch {
    // not an absolute URL (data:, blob:…): keep the raw text, truncated below
  }
  return { at: Math.max(0, Math.round(at)), method: req.method, path: path.slice(0, NETWORK_PATH_MAX), action: req.hasActionHeader, rsc }
}

/** A per-page request timeline: `at` counts from that page's first request; capped, never throws. */
export function createNetworkTimeline(cap: number = NETWORK_CAP) {
  const entries: NetworkEntry[] = []
  let first: number | null = null
  return {
    entries,
    record(req: NetworkRequestInfo, nowMs: number): void {
      if (first === null) first = nowMs
      if (entries.length < cap) entries.push(toNetworkEntry(req, nowMs - first))
    },
  }
}
