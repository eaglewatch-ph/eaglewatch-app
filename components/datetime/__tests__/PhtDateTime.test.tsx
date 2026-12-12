import { describe, it, expect } from 'vitest'
import { renderToString } from 'react-dom/server'
import { render } from '@testing-library/react'
import { PhtDateTime } from '../PhtDateTime'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import fixtureJson from '@/lib/datetime/__tests__/pht-datetime.fixtures.json'

// JSON import, not readFileSync(import.meta.url): under jsdom import.meta.url is not a file: URL.
const fixture = fixtureJson as unknown as { presets: string[]; instants: { iso: string }[] }

describe('<PhtDateTime>', () => {
  it('textContent === formatPhtDateTime for every preset × instant × hour12; dateTime is the ISO instant', () => {
    for (const preset of fixture.presets as Parameters<typeof formatPhtDateTime>[1][]) for (const { iso } of fixture.instants) for (const hour12 of [true, false]) {
      const { container, unmount } = render(<PhtDateTime value={iso} preset={preset} hour12={hour12} />)
      const el = container.firstElementChild!
      expect(el.tagName).toBe('TIME')
      expect(el.textContent).toBe(formatPhtDateTime(iso, preset, { hour12 }))
      expect(el.getAttribute('datetime')).toBe(new Date(iso).toISOString())
      unmount()
    }
  })
  it('null / "" render the fallback in a span; invalid renders a span, never throws', () => {
    expect(render(<PhtDateTime value={null} preset="medium" />).container.innerHTML).toBe('<span>—</span>')
    expect(render(<PhtDateTime value="" preset="medium" fallback="" className="x" />).container.innerHTML).toBe('<span class="x"></span>')
    expect(render(<PhtDateTime value="nope" preset="medium" />).container.innerHTML).toBe('<span>Invalid Date</span>')
  })
  it('a non-existent calendar day is a span with "Invalid Date" in every engine: no dateTime, no title (V8 would roll it over)', () => {
    for (const value of ['2026-02-30T00:00:00Z', '2026-04-31T10:00:00Z', '2026-02-29T10:00:00+08:00']) {
      for (const title of [undefined, 'T', true] as const) {
        expect(render(<PhtDateTime value={value} preset="medium" title={title} className="c" />).container.innerHTML, value).toBe('<span class="c">Invalid Date</span>')
      }
    }
  })
  it('epoch 0 is a real instant (a <time>, not the fallback); a number input works', () => {
    const zero = render(<PhtDateTime value={0} preset="medium" />).container.firstElementChild!
    expect(zero.tagName).toBe('TIME')
    expect(zero.getAttribute('datetime')).toBe('1970-01-01T00:00:00.000Z')
    expect(zero.textContent).toBe(formatPhtDateTime(0, 'medium'))
    const ms = Date.UTC(2026, 9, 4, 12, 5, 9)
    const num = render(<PhtDateTime value={ms} preset="long" />).container.firstElementChild!
    expect(num.tagName).toBe('TIME')
    expect(num.getAttribute('datetime')).toBe('2026-10-04T12:05:09.000Z')
    expect(num.textContent).toBe(formatPhtDateTime(ms, 'long'))
  })
  it('server markup === client markup (no hydration mismatch)', () => {
    const el = <PhtDateTime value="2026-10-04T12:05:09Z" preset="long" timeZone="UTC" className="t" />
    // React's server renderer prints the attribute as `dateTime`; the browser's HTML parser lowercases
    // it. Parse the server string the way a browser does, then compare the serialised DOM.
    const server = renderToString(el)
    expect(server).toContain('2026-10-04T12:05:09.000Z')
    const host = document.createElement('div')
    host.innerHTML = server
    expect(host.innerHTML).toBe(render(el).container.innerHTML)
  })
  it('title={true} → the full weekdayLong instant (same options); a string passes through', () => {
    const el = render(<PhtDateTime value="2026-10-04T12:05:09Z" preset="monthDay" title />).container.firstElementChild!
    expect(el.getAttribute('title')).toBe(formatPhtDateTime('2026-10-04T12:05:09Z', 'weekdayLong'))
    const h24 = render(<PhtDateTime value="2026-10-04T12:05:09Z" preset="monthDay" hour12={false} title />).container.firstElementChild!
    expect(h24.getAttribute('title')).toBe(formatPhtDateTime('2026-10-04T12:05:09Z', 'weekdayLong', { hour12: false }))
    expect(render(<PhtDateTime value={0} preset="medium" title="Filed" />).container.firstElementChild!.getAttribute('title')).toBe('Filed')
  })
  it('no title attribute on the null / invalid span, even with title', () => {
    expect(render(<PhtDateTime value={null} preset="medium" title />).container.innerHTML).toBe('<span>—</span>')
    expect(render(<PhtDateTime value="nope" preset="medium" title="x" />).container.innerHTML).toBe('<span>Invalid Date</span>')
  })
  it('server markup === client markup with title', () => {
    const el = <PhtDateTime value="2026-10-04T12:05:09Z" preset="monthDay" title />
    const host = document.createElement('div')
    host.innerHTML = renderToString(el)
    expect(host.innerHTML).toBe(render(el).container.innerHTML)
  })
  it('passes timeZone through (fake-UTC value)', () => {
    const { container } = render(<PhtDateTime value={new Date('2026-10-04T23:59:59Z')} preset="mediumSeconds" hour12={false} timeZone="UTC" />)
    expect(container.textContent).toBe('Oct 4, 2026, 23:59:59')
  })
})

describe('<PhtDateTime> — extreme years', () => {
  it('an instant outside years 0001–9999 renders the helper text in a span: no invalid HTML dateTime', () => {
    for (const value of ['0000-06-01T00:00:00Z', '+010000-01-01T00:00:00Z', new Date(8.64e15), new Date(-62198755200000)]) {
      const html = render(<PhtDateTime value={value} preset="medium" title />).container.innerHTML
      expect(html, String(value)).toBe(`<span>${formatPhtDateTime(value, 'medium')}</span>`)
    }
  })
  it('years 0001 and 9999 keep their <time>', () => {
    for (const value of ['0001-01-01T00:00:00.000Z', '9999-12-31T23:59:59.000Z']) {
      expect(render(<PhtDateTime value={value} preset="medium" />).container.firstElementChild!.getAttribute('datetime'), value).toBe(value)
    }
  })
})
