import { describe, it, expect, vi, afterEach } from 'vitest'
import { renderToString } from 'react-dom/server'
import { fireEvent, render } from '@testing-library/react'
import PeriodFilterChips from '../PeriodFilterChips'

// PeriodFilterChips decides which preset chip is "active" by comparing
// periodStart/periodEnd against `today` — a server-computed prop. It used to
// call `new Date()` during render instead, so a guard/SA phone with a skewed
// clock (or a render straddling PHT midnight) could highlight a different
// chip than the server HTML, which is a hydration mismatch (#418).
describe('PeriodFilterChips', () => {
  afterEach(() => vi.useRealTimers())

  it('renders the same markup whatever the device clock says', () => {
    const props = {
      periodStart: '2026-08-25',
      periodEnd: '2026-09-01',
      onChange: () => {},
      today: '2026-09-01',
    }
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse('2026-09-01T01:00:00Z'))
    const a = renderToString(<PeriodFilterChips {...props} />)
    vi.setSystemTime(Date.parse('2027-03-15T12:00:00Z'))
    const b = renderToString(<PeriodFilterChips {...props} />)
    expect(b).toBe(a)
  })

  it('highlights the 7d chip only when periodStart/periodEnd actually span 7 days ending today', () => {
    const base = { onChange: () => {}, today: '2026-09-10' }
    const active = renderToString(
      <PeriodFilterChips {...base} periodStart="2026-09-03" periodEnd="2026-09-10" />,
    )
    // The active chip carries the blue "active" classes; count how many chips
    // get them (should be exactly one — 7d).
    const activeCount = (active.match(/bg-blue-600 text-white border-blue-600/g) ?? []).length
    expect(activeCount).toBe(1)

    const none = renderToString(
      <PeriodFilterChips {...base} periodStart="2026-08-01" periodEnd="2026-09-10" />,
    )
    expect(none).not.toContain('bg-blue-600 text-white border-blue-600')
  })
})

describe('PeriodFilterChips — preset chips use the server `today`, not the device clock', () => {
  afterEach(() => vi.useRealTimers())

  it('clicking 7d sends (today - 7, today) even when the device clock is on another day', () => {
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse('2027-03-15T12:00:00Z'))
    const onChange = vi.fn()
    const { getByText } = render(
      <PeriodFilterChips periodStart="2026-08-25" periodEnd="2026-09-01" today="2026-09-01" onChange={onChange} />,
    )
    fireEvent.click(getByText('7d'))
    expect(onChange).toHaveBeenCalledWith('2026-08-25', '2026-09-01')
  })
})

describe('PeriodFilterChips — clearing a date box', () => {
  const props = { periodStart: '2026-08-25', periodEnd: '2026-09-01', today: '2026-09-01' }
  const inputs = (c: HTMLElement) => Array.from(c.querySelectorAll('input[type="date"]')) as HTMLInputElement[]

  it('is ignored by default (a cleared box never applies), as it always was', () => {
    const onChange = vi.fn()
    const { container } = render(<PeriodFilterChips {...props} onChange={onChange} />)
    const [start, end] = inputs(container)
    fireEvent.change(start, { target: { value: '' } }); fireEvent.blur(start)
    fireEvent.change(end, { target: { value: '' } }); fireEvent.blur(end)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('applies as an open bound when allowOpenBounds is set (blur and Enter, both boxes)', () => {
    const onChange = vi.fn()
    const { container } = render(<PeriodFilterChips {...props} onChange={onChange} allowOpenBounds />)
    const [start, end] = inputs(container)
    fireEvent.change(start, { target: { value: '' } }); fireEvent.blur(start)
    expect(onChange).toHaveBeenLastCalledWith('', '2026-09-01')
    fireEvent.change(end, { target: { value: '' } }); fireEvent.keyDown(end, { key: 'Enter' })
    expect(onChange).toHaveBeenLastCalledWith('2026-08-25', '')
  })

  // Failure it catches: a cleared start box that is not committed stays empty on screen while the old start is still the bound in force.
  it('a cleared start that is not committed snaps back to the active start on blur', () => {
    const onChange = vi.fn()
    const { container } = render(<PeriodFilterChips {...props} onChange={onChange} />)
    const [start] = inputs(container)
    fireEvent.change(start, { target: { value: '' } }); fireEvent.blur(start)
    expect(onChange).not.toHaveBeenCalled()
    expect(start.value).toBe('2026-08-25')
  })

  it('an unchanged box still does not fire', () => {
    const onChange = vi.fn()
    const { container } = render(<PeriodFilterChips {...props} onChange={onChange} allowOpenBounds />)
    const [start] = inputs(container)
    fireEvent.blur(start)
    expect(onChange).not.toHaveBeenCalled()
  })

  describe('allStart (the All chip with a concrete range)', () => {
    const base = { periodStart: '2026-08-25', periodEnd: '2026-09-01', today: '2026-09-01' }
    const allBtn = (c: HTMLElement) => Array.from(c.querySelectorAll('button')).find((b) => b.textContent === 'All')

    it('shows no All chip when unset or empty, so other pages are unchanged', () => {
      expect(allBtn(render(<PeriodFilterChips {...base} onChange={() => {}} />).container)).toBeUndefined()
      expect(allBtn(render(<PeriodFilterChips {...base} onChange={() => {}} allStart="" />).container)).toBeUndefined()
      expect(allBtn(render(<PeriodFilterChips {...base} onChange={() => {}} allStart={null} />).container)).toBeUndefined()
    })

    it('clicking All applies (allStart, today), not an empty pair', () => {
      const onChange = vi.fn()
      const { container } = render(<PeriodFilterChips {...base} onChange={onChange} allStart="2026-04-29" />)
      fireEvent.click(allBtn(container)!)
      expect(onChange).toHaveBeenCalledWith('2026-04-29', '2026-09-01')
    })

    it('wins over showAll: the click still sends the concrete pair', () => {
      const onChange = vi.fn()
      const { container } = render(<PeriodFilterChips {...base} onChange={onChange} showAll allStart="2026-04-29" />)
      fireEvent.click(allBtn(container)!)
      expect(onChange).toHaveBeenCalledWith('2026-04-29', '2026-09-01')
    })

    it('is active only when the window is exactly allStart..today', () => {
      const on = render(<PeriodFilterChips {...base} periodStart="2026-04-29" onChange={() => {}} allStart="2026-04-29" />)
      expect(allBtn(on.container)!.className).toContain('bg-blue-600')
      const offStart = render(<PeriodFilterChips {...base} periodStart="2026-05-01" onChange={() => {}} allStart="2026-04-29" />)
      expect(allBtn(offStart.container)!.className).not.toContain('bg-blue-600')
      const offEnd = render(<PeriodFilterChips {...base} periodStart="2026-04-29" periodEnd="2026-08-30" onChange={() => {}} allStart="2026-04-29" />)
      expect(allBtn(offEnd.container)!.className).not.toContain('bg-blue-600')
    })

    it('is the only active chip when allStart is within a preset span', () => {
      const html = renderToString(<PeriodFilterChips {...base} periodStart="2026-08-02" onChange={() => {}} allStart="2026-08-02" />)
      expect((html.match(/bg-blue-600 text-white border-blue-600/g) ?? []).length).toBe(1)
    })
  })
})
