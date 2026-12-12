import { describe, it, expect } from 'vitest'
import { renderToString } from 'react-dom/server'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { render } from '@testing-library/react'
import type { ReactElement } from 'react'
import { PhtDate } from '../PhtDate'
import { formatDatePHT, formatTimestampDatePHT, phtDateOf } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import fixtureJson from '@/lib/datetime/__tests__/pht-datetime.fixtures.json'

// JSON import, not readFileSync(import.meta.url): under jsdom import.meta.url is not a file: URL.
const fixture = fixtureJson as unknown as { instants: { iso: string }[] }
const YMDS = ['2026-06-06', '2026-01-01', '2026-12-31', '2024-02-29']
const BAD_YMDS = ['', 'garbage', '2026-6-6', '2026-13-01', '2026-02-30', '2025-02-29', '0000-01-01']
// Overflow days: V8 rolls them over, JavaScriptCore does not — the helpers print "Invalid Date" in every engine now, so no <time>.
const BAD_INSTANTS = ['', 'garbage', '2026-02-30T00:00:00Z', '2026-04-31T10:00:00Z', '2026-02-29T10:00:00+08:00']
const NULLISH = [null as unknown as string, undefined as unknown as string]

const first = (el: ReactElement) => render(el).container.firstElementChild!

// An independent client render (createRoot + flushSync), compared with the server string parsed the
// way a browser parses it (React prints `dateTime`; the HTML parser lowercases it).
function clientHtml(el: ReactElement): string {
  const host = document.createElement('div')
  const root = createRoot(host)
  flushSync(() => root.render(el))
  const html = host.innerHTML
  root.unmount()
  return html
}
function serverHtml(el: ReactElement): string {
  const host = document.createElement('div')
  host.innerHTML = renderToString(el)
  return host.innerHTML
}

describe('<PhtDate ymd>', () => {
  it('text === formatDatePHT; dateTime is the ymd itself', () => {
    for (const ymd of YMDS) {
      const el = first(<PhtDate ymd={ymd} />)
      expect(el.tagName).toBe('TIME')
      expect(el.textContent).toBe(formatDatePHT(ymd))
      expect(el.getAttribute('datetime')).toBe(ymd)
    }
  })
  it('a malformed / non-round-tripping ymd renders the helper text in a span: no dateTime, no title', () => {
    for (const ymd of [...BAD_YMDS, ...NULLISH]) {
      const html = render(<PhtDate ymd={ymd} className="c" title="T" />).container.innerHTML
      expect(html).toBe(`<span class="c">${formatDatePHT(ymd)}</span>`)
    }
  })
  it('year 0 (parses, but is not a valid HTML date) and a day JS would roll over each get no dateTime', () => {
    expect(render(<PhtDate ymd="0000-01-01" />).container.innerHTML).toBe(`<span>${formatDatePHT('0000-01-01')}</span>`)
    expect(render(<PhtDate ymd="2026-02-30" />).container.innerHTML).toBe('<span>Invalid Date</span>')
    expect(render(<PhtDate ymd="2025-02-29" />).container.innerHTML).toBe('<span>Invalid Date</span>')
  })
  it('title string passes through (including ""); className lands on both <time> and <span>', () => {
    const t = first(<PhtDate ymd="2026-06-06" title="Due" className="k" />)
    expect(t.getAttribute('title')).toBe('Due')
    expect(t.className).toBe('k')
    expect(first(<PhtDate ymd="2026-06-06" title="" />).getAttribute('title')).toBe('')
    expect(first(<PhtDate ymd="nope" className="k" />).className).toBe('k')
    expect(first(<PhtDate ymd="nope" className="k" />).tagName).toBe('SPAN')
  })
  it('server markup === independent client markup', () => {
    for (const ymd of [...YMDS, ...BAD_YMDS, ...NULLISH]) {
      const el = <PhtDate ymd={ymd} className="c" title="T" />
      expect(serverHtml(el)).toBe(clientHtml(el))
    }
  })
})

describe('<PhtDate instant>', () => {
  it('text === formatTimestampDatePHT for every fixture instant × month; dateTime === phtDateOf', () => {
    for (const { iso } of fixture.instants) for (const month of [undefined, 'short', 'long'] as const) {
      const el = first(month ? <PhtDate instant={iso} month={month} /> : <PhtDate instant={iso} />)
      expect(el.tagName).toBe('TIME')
      expect(el.textContent).toBe(month ? formatTimestampDatePHT(iso, { month }) : formatTimestampDatePHT(iso))
      expect(el.getAttribute('datetime')).toBe(phtDateOf(iso))
    }
  })
  it('month short really prints the short form; absent prints the long one', () => {
    expect(first(<PhtDate instant="2026-06-24T04:00:00Z" month="short" />).textContent).toBe('Jun 24, 2026')
    expect(first(<PhtDate instant="2026-06-24T04:00:00Z" />).textContent).toBe('June 24, 2026')
  })
  it('an instant at 16:00Z is the NEXT PHT day (text and dateTime agree)', () => {
    const el = first(<PhtDate instant="2026-10-03T16:00:00Z" />)
    expect(el.getAttribute('datetime')).toBe('2026-10-04')
    expect(el.textContent).toBe('October 4, 2026')
  })
  it('empty / garbage / nullish instants render the helper text in a span: no dateTime, no title', () => {
    for (const instant of [...BAD_INSTANTS, ...NULLISH]) for (const month of [undefined, 'short'] as const) {
      const html = render(<PhtDate instant={instant} month={month} className="c" title />).container.innerHTML
      const text = month ? formatTimestampDatePHT(instant, { month }) : formatTimestampDatePHT(instant)
      expect(html).toBe(`<span class="c">${text}</span>`)
    }
    // the null case prints the epoch day, the helper's own text, and still must not get a dateTime
    expect(render(<PhtDate instant={null as unknown as string} />).container.innerHTML).toBe('<span>January 1, 1970</span>')
  })
  it('title string passes through; title={true} → full weekdayLong instant; className on <time>', () => {
    const iso = '2026-10-04T12:05:09Z'
    expect(first(<PhtDate instant={iso} title="Filed" />).getAttribute('title')).toBe('Filed')
    expect(first(<PhtDate instant={iso} title="" />).getAttribute('title')).toBe('')
    const t = first(<PhtDate instant={iso} title className="k" />)
    expect(t.getAttribute('title')).toBe(formatPhtDateTime(iso, 'weekdayLong'))
    expect(t.className).toBe('k')
    expect(first(<PhtDate instant={iso} />).hasAttribute('title')).toBe(false)
  })
  it('server markup === independent client markup', () => {
    for (const instant of [...fixture.instants.map(i => i.iso), ...BAD_INSTANTS, ...NULLISH]) for (const month of [undefined, 'short', 'long'] as const) {
      const el = <PhtDate instant={instant} month={month} className="c" title />
      expect(serverHtml(el)).toBe(clientHtml(el))
    }
  })
})

// Extreme instants (E1): the largest Date is +275760-09-13T00:00:00Z, so within 8 h of it the PHT shift is Invalid and
// phtDateOf's toISOString() threw RangeError mid-render; outside years 0001–9999 the PHT day is no valid HTML date.
describe('<PhtDate instant> — extreme years', () => {
  const MAX = '+275760-09-13T00:00:00.000Z'
  const NEAR_MAX = '+275760-09-12T20:00:00.000Z' // + 8 h is past the largest Date
  const SPANS = [MAX, NEAR_MAX, '0000-06-01T00:00:00Z', '9999-12-31T16:00:00Z', '-000001-06-01T00:00:00Z']
  it('renders the helper text in a span (no dateTime, no title) and never throws', () => {
    expect(() => phtDateOf(NEAR_MAX)).toThrow(RangeError) // the crash the guard avoids
    for (const instant of SPANS) {
      const el = <PhtDate instant={instant} title />
      expect(render(el).container.innerHTML, instant).toBe(`<span>${formatTimestampDatePHT(instant)}</span>`)
      expect(serverHtml(el), instant).toBe(clientHtml(el))
    }
  })
  it('the first and last representable PHT days still get a <time>', () => {
    expect(first(<PhtDate instant="0001-01-01T00:00:00Z" />).getAttribute('datetime')).toBe('0001-01-01')
    expect(first(<PhtDate instant="9999-12-31T15:59:59Z" />).getAttribute('datetime')).toBe('9999-12-31')
    expect(first(<PhtDate instant="0000-12-31T16:00:00Z" />).getAttribute('datetime')).toBe('0001-01-01') // PHT day of a year-0 instant
  })
})
