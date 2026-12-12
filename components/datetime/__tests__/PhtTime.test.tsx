import { describe, it, expect } from 'vitest'
import { renderToString } from 'react-dom/server'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { render } from '@testing-library/react'
import type { ReactElement } from 'react'
import { PhtTime } from '../PhtTime'
import { formatPhtTimeIso } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import fixtureJson from '@/lib/datetime/__tests__/pht-datetime.fixtures.json'

// JSON import, not readFileSync(import.meta.url): under jsdom import.meta.url is not a file: URL.
const fixture = fixtureJson as unknown as { instants: { iso: string }[] }
// Overflow days: V8 rolls them over, JavaScriptCore does not — the helper prints "Invalid Date" in every engine now, so no <time>.
const BAD = ['', 'garbage', '2026-13-01T00:00:00Z', '2026-02-30T00:00:00Z', '2026-04-31T10:00:00Z', '2026-02-29T10:00:00+08:00']
const NULLISH = [null as unknown as string, undefined as unknown as string]

const first = (el: ReactElement) => render(el).container.firstElementChild!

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

describe('<PhtTime>', () => {
  it('text === formatPhtTimeIso for every fixture instant × hour12; dateTime is the ISO instant', () => {
    for (const { iso } of fixture.instants) for (const hour12 of [undefined, true, false] as const) {
      const el = first(hour12 === undefined ? <PhtTime value={iso} /> : <PhtTime value={iso} hour12={hour12} />)
      expect(el.tagName).toBe('TIME')
      expect(el.textContent).toBe(hour12 === undefined ? formatPhtTimeIso(iso) : formatPhtTimeIso(iso, hour12))
      expect(el.getAttribute('datetime')).toBe(new Date(iso).toISOString())
    }
  })
  it('hour12 really switches the clock; midnight PHT', () => {
    const iso = '2026-10-03T16:00:00Z'
    expect(first(<PhtTime value={iso} hour12={false} />).textContent).toBe(formatPhtTimeIso(iso, false))
    expect(first(<PhtTime value={iso} hour12 />).textContent).toBe(formatPhtTimeIso(iso, true))
    expect(formatPhtTimeIso(iso, true)).not.toBe(formatPhtTimeIso(iso, false))
  })
  it('empty / garbage / nullish values render the helper text in a span: no dateTime, no title, even with title', () => {
    for (const value of [...BAD, ...NULLISH]) for (const title of [undefined, 'T', true] as const) {
      const html = render(<PhtTime value={value} className="c" title={title} />).container.innerHTML
      expect(html).toBe(`<span class="c">${formatPhtTimeIso(value)}</span>`)
    }
  })
  it('title string passes through (including ""); title={true} → full weekdayLong instant, honouring hour12', () => {
    const iso = '2026-10-04T12:05:09Z'
    expect(first(<PhtTime value={iso} title="Filed" />).getAttribute('title')).toBe('Filed')
    expect(first(<PhtTime value={iso} title="" />).getAttribute('title')).toBe('')
    expect(first(<PhtTime value={iso} />).hasAttribute('title')).toBe(false)
    expect(first(<PhtTime value={iso} title />).getAttribute('title')).toBe(formatPhtDateTime(iso, 'weekdayLong'))
    expect(first(<PhtTime value={iso} hour12 title />).getAttribute('title')).toBe(formatPhtDateTime(iso, 'weekdayLong'))
    expect(first(<PhtTime value={iso} hour12={false} title />).getAttribute('title')).toBe(formatPhtDateTime(iso, 'weekdayLong', { hour12: false }))
  })
  it('className lands on both <time> and <span>', () => {
    expect(first(<PhtTime value="2026-10-04T12:05:09Z" className="k" />).className).toBe('k')
    const s = first(<PhtTime value="nope" className="k" />)
    expect(s.tagName).toBe('SPAN')
    expect(s.className).toBe('k')
  })
  it('server markup === independent client markup', () => {
    for (const value of [...fixture.instants.map(i => i.iso), ...BAD, ...NULLISH]) for (const hour12 of [undefined, true, false] as const) {
      const el = <PhtTime value={value} hour12={hour12} className="c" title />
      expect(serverHtml(el)).toBe(clientHtml(el))
    }
  })
})

describe('<PhtTime> — extreme years', () => {
  it('an instant outside years 0001–9999 renders the helper text in a span: no invalid HTML dateTime', () => {
    for (const value of ['0000-06-01T00:00:00Z', '+010000-01-01T00:00:00Z', '+275760-09-13T00:00:00.000Z', '-000001-06-01T00:00:00Z']) {
      expect(render(<PhtTime value={value} title />).container.innerHTML, value).toBe(`<span>${formatPhtTimeIso(value)}</span>`)
    }
  })
  it('years 0001 and 9999 keep their <time>', () => {
    for (const value of ['0001-01-01T00:00:00.000Z', '9999-12-31T23:59:59.000Z']) {
      expect(render(<PhtTime value={value} />).container.firstElementChild!.getAttribute('datetime'), value).toBe(value)
    }
  })
})
