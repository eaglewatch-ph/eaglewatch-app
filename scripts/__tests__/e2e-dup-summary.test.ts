// Unit tests for the pure half of the dup-window probe: e2e/reporters/dup-summary-core.ts (counting, the summary
// line, the offenders table, the adoption marker, and the failure message the fixture throws). The Playwright
// fixture/reporter wrappers around it (e2e/fixtures/test.ts, e2e/reporters/dup-summary.ts) need a browser and are
// exercised by the e2e run itself; Vitest excludes e2e/**, so these live here.
import { describe, it, expect } from 'vitest'
import {
  NETWORK_CAP,
  NETWORK_PATH_MAX,
  OFFENDER_CAP,
  createNetworkTimeline,
  dupWindowFailureMessage,
  formatOffendersTable,
  formatSummaryLine,
  isHydrationText,
  parseProbeConsole,
  runShouldFail,
  summarize,
  toNetworkEntry,
  unmarkedTests,
  type Attempt,
  type DupProbeEvent,
} from '../../e2e/reporters/dup-summary-core'

const attempt = (over: Partial<Attempt> = {}): Attempt => ({
  title: 'a › b',
  retry: 0,
  status: 'passed',
  hasMarker: true,
  events: [],
  ...over,
})
const dup = (id: string, url = '/p'): DupProbeEvent => ({ kind: 'dup-window', at: 1, seg: 'S:3', id, url, atMs: 120 })

describe('parseProbeConsole', () => {
  it('parses kind + JSON payload', () => {
    expect(parseProbeConsole('[dup-probe] dup-window {"seg":"S:1","id":"x","url":"/p"}')).toEqual({
      kind: 'dup-window',
      data: { seg: 'S:1', id: 'x', url: '/p' },
    })
  })
  it('ignores a console line that is not from the probe', () => {
    expect(parseProbeConsole('hello')).toBeNull()
    expect(parseProbeConsole('[dup-probe]')).toBeNull()
  })
  it('keeps the kind when the payload is not JSON', () => {
    const r = parseProbeConsole('[dup-probe] stuck-segment {oops')
    expect(r?.kind).toBe('stuck-segment')
  })
})

describe('parseProbeConsole — dup-window evidence fields', () => {
  it('keeps rb, rt and docMs on the event', () => {
    const line =
      '[dup-probe] dup-window {"seg":"S:1","id":"x","rb":2,"rt":7,"docMs":{"responseEnd":310,"domContentLoadedEventEnd":402}}'
    expect(parseProbeConsole(line)?.data).toMatchObject({ rb: 2, rt: 7, docMs: { responseEnd: 310, domContentLoadedEventEnd: 402 } })
  })
})

describe('request timeline (dup-probe-network)', () => {
  const req = (url: string, over: Partial<{ method: string; hasActionHeader: boolean }> = {}) => ({
    url,
    method: 'GET',
    hasActionHeader: false,
    ...over,
  })
  it('keeps pathname + search, flags RSC fetches and server actions', () => {
    expect(toNetworkEntry(req('http://localhost:4000/dashboard/x?_rsc=abc&tab=1'), 12.6)).toEqual({
      at: 13,
      method: 'GET',
      path: '/dashboard/x?_rsc=abc&tab=1',
      action: false,
      rsc: true,
    })
    expect(toNetworkEntry(req('http://localhost:4000/dashboard/x', { method: 'POST', hasActionHeader: true }), 0)).toMatchObject({
      method: 'POST',
      action: true,
      rsc: false,
    })
  })
  it('drops the origin and fragment, and truncates a long path', () => {
    const e = toNetworkEntry(req(`http://h/${'a'.repeat(400)}`), 0)
    expect(e.path).toHaveLength(NETWORK_PATH_MAX)
    expect(e.path.startsWith('/aaa')).toBe(true)
  })
  it('survives a non-absolute url', () => {
    expect(toNetworkEntry(req('not a url?_rsc=1'), 0)).toMatchObject({ path: 'not a url?_rsc=1', rsc: true })
  })
  it('counts at from the first request and caps the entries', () => {
    const t = createNetworkTimeline(3)
    for (let i = 0; i < 5; i++) t.record(req(`http://h/p${i}`), 1000 + i * 10)
    expect(t.entries.map((e) => e.at)).toEqual([0, 10, 20])
    expect(createNetworkTimeline().entries).toEqual([])
    expect(NETWORK_CAP).toBe(200)
  })
  it('carries nothing but the documented keys (no headers, no bodies)', () => {
    expect(Object.keys(toNetworkEntry(req('http://h/p'), 0)).sort()).toEqual(['action', 'at', 'method', 'path', 'rsc'])
  })
})

describe('isHydrationText', () => {
  it.each(['Minified React error #418', 'Hydration failed', 'x $RC is not a function', "Cannot read 'parentNode'", 'text did not match'])(
    'matches %s',
    (t) => expect(isHydrationText(t)).toBe(true),
  )
  it('does not match an ordinary error', () => expect(isHydrationText('Failed to load resource: 404')).toBe(false))
})

describe('dupWindowFailureMessage', () => {
  it('is null without dup windows (stuck segments / hydration never fail)', () => {
    expect(dupWindowFailureMessage([])).toBeNull()
    expect(dupWindowFailureMessage([{ kind: 'stuck-segment', at: 1 }, { kind: 'hydration', at: 2 }])).toBeNull()
  })
  it('names the url, segment and id', () => {
    const m = dupWindowFailureMessage([dup('form-1', '/dashboard/x')])!
    expect(m).toContain('url=/dashboard/x')
    expect(m).toContain('segment=S:3')
    expect(m).toContain('id=form-1')
  })
  it('caps the listed windows but counts them all', () => {
    const m = dupWindowFailureMessage(Array.from({ length: 12 }, (_, i) => dup(`id${i}`)))!
    expect(m).toContain('12 dup windows')
    expect(m).toContain('and 2 more')
  })
})

describe('summarize — every attempt counts, retries included', () => {
  it('counts a dup window that only a retried attempt saw', () => {
    const s = summarize([
      attempt({ title: 't1', retry: 0, status: 'failed', events: [dup('x')] }),
      attempt({ title: 't1', retry: 1, status: 'passed', events: [] }),
    ])
    expect(s.dupWindows).toBe(1)
    expect(s.dupTests).toBe(1)
  })
  it('counts windows per attempt but tests once', () => {
    const s = summarize([
      attempt({ title: 't1', retry: 0, events: [dup('x'), dup('y')] }),
      attempt({ title: 't1', retry: 1, events: [dup('x')] }),
      attempt({ title: 't2', events: [dup('z')] }),
    ])
    expect(s.dupWindows).toBe(4)
    expect(s.dupTests).toBe(2)
  })
  it('counts stuck segments, hydration errors and end-states separately from dup windows', () => {
    const s = summarize([
      attempt({
        events: [
          { kind: 'stuck-segment', at: 1, id: 'S:2', url: '/q' },
          { kind: 'hydration', at: 2, text: 'Minified React error #418', url: '/q' },
          { kind: 'hydration', at: 3, text: '#423', url: '/q' },
          { kind: 'end-state', at: 4, dupIds: ['a', 'b'], hiddenSegments: 0, url: '/q' },
          { kind: 'window-error', at: 5 },
        ],
      }),
    ])
    expect(s).toMatchObject({ dupWindows: 0, dupTests: 0, stuckSegments: 1, hydrationErrors: 2, endStates: 1 })
  })
  it('puts dup windows first in the offenders list', () => {
    const s = summarize([attempt({ events: [{ kind: 'stuck-segment', at: 1, id: 'S:2' }, dup('x')] })])
    expect(s.offenders.map((o) => o.kind)).toEqual(['dup-window', 'stuck-segment'])
  })
})

describe('formatSummaryLine', () => {
  it('matches the documented wording, singular for exactly one', () => {
    const s = summarize([attempt({ events: [dup('x'), { kind: 'stuck-segment', at: 1 }, { kind: 'hydration', at: 2 }] })])
    expect(formatSummaryLine(s)).toBe(
      'Dup-window probe: 1 dup window in 1 test (each fails its test) · 1 stuck segment · 1 hydration error (stuck segments and hydration errors are report-only)',
    )
  })
  it('reads zero on a clean run', () => {
    expect(formatSummaryLine(summarize([attempt()]))).toBe(
      'Dup-window probe: 0 dup windows in 0 tests (each fails its test) · 0 stuck segments · 0 hydration errors (stuck segments and hydration errors are report-only)',
    )
  })
})

describe('formatOffendersTable', () => {
  it('is empty without offenders', () => expect(formatOffendersTable(summarize([attempt()]))).toBe(''))
  it('caps at 20 rows and says how many were cut', () => {
    const events = Array.from({ length: 25 }, (_, i) => dup(`id${i}`))
    const table = formatOffendersTable(summarize([attempt({ events })]))
    // header + separator + 20 rows
    expect(table.split('\n').filter((l) => l.startsWith('|'))).toHaveLength(2 + OFFENDER_CAP)
    expect(table).toContain('and 5 more')
  })
  it('escapes pipes so a title cannot break the table', () => {
    const table = formatOffendersTable(summarize([attempt({ title: 'a | b', events: [dup('x')] })]))
    expect(table).toContain('a \\| b')
  })
})

describe('unmarkedTests — the runtime adoption check', () => {
  it('flags tests that ran without the marker, whatever their outcome', () => {
    const names = unmarkedTests(
      ['passed', 'failed', 'timedOut', 'interrupted'].map((status, i) => attempt({ title: `t${i}`, status, hasMarker: false })),
    )
    expect(names).toEqual(['t0', 't1', 't2', 't3'])
  })
  it('does not flag a declaration-time skip or a marked test', () => {
    expect(unmarkedTests([attempt({ title: 'skipped', status: 'skipped', hasMarker: false }), attempt({ title: 'ok' })])).toEqual([])
  })
  it('lists a retried test once', () => {
    expect(
      unmarkedTests([attempt({ title: 'r', hasMarker: false, retry: 0 }), attempt({ title: 'r', hasMarker: false, retry: 1 })]),
    ).toEqual(['r'])
  })
})

describe('runShouldFail — the reporter does not fail the run for dup windows (the fixture fails their attempt); adoption is enforced', () => {
  it('does not fail the run for dup windows alone, even in a failed or retried attempt', () => {
    expect(
      runShouldFail([
        attempt({ title: 't1', retry: 0, status: 'failed', events: [dup('x'), dup('y')] }),
        attempt({ title: 't1', retry: 1, status: 'passed', events: [dup('x')] }),
      ]),
    ).toBe(false)
  })
  it('still fails the run for a test that ran without the fixture annotation', () => {
    expect(runShouldFail([attempt({ events: [dup('x')] }), attempt({ title: 'bare', hasMarker: false })])).toBe(true)
  })
})
