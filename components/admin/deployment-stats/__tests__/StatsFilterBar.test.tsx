// D9 (design 2026-10-30): every statistics range ends yesterday; a custom `to` of today (or later) is pulled
// back and the filter bar says so with ONE line. Presets end yesterday by design and say nothing.
//
// PR 2 (UI) T4: U9 — the date inputs always show the active range (also for a preset) with a caption and
// visible "Range" / "Group by" labels; U10 — below `md` the controls collapse behind ONE summary button.
// The collapse is pure CSS (`hidden md:flex`, button `md:hidden`) so a phone's first paint is already the
// collapsed bar — a `useIsMobile()` gate starts `false` and would flash the full bar, then jump. jsdom
// applies no stylesheet, so the tests read the toggling classes and the aria state instead of
// `phone-viewport.ts` (which only drives matchMedia-based hooks).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'

const nav = vi.hoisted(() => ({ search: '', replace: vi.fn(), push: vi.fn() }))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: nav.push, replace: nav.replace }),
  useSearchParams: () => new URLSearchParams(nav.search),
  usePathname: () => '/dashboard/admin/deployment/statistics',
}))

import { StatsFilterBar } from '../StatsFilterBar'
import { resolveStatsRange } from '@/lib/deployment-stats/range'
import { __resetUrlParamsOptimistic } from '@/lib/use-url-params'

const TODAY = '2026-08-17'
const NOTE = /today is still being counted/i

beforeEach(() => {
  nav.search = ''
  nav.replace.mockReset()
  nav.push.mockReset()
  __resetUrlParamsOptimistic()
})
afterEach(cleanup)

/** The query the last router.replace carried, as a plain object. */
function lastWrite(): Record<string, string> {
  expect(nav.replace).toHaveBeenCalledTimes(1)
  const href = nav.replace.mock.calls[0][0] as string
  return Object.fromEntries(new URL(href, 'http://x').searchParams)
}

describe('StatsFilterBar — the "today is still being counted" note', () => {
  it('shows one note naming the clamped end day when a custom to of today was pulled back', () => {
    const range = resolveStatsRange({ range: 'custom', from: '2026-08-01', to: TODAY }, TODAY)
    render(<StatsFilterBar range={range} />)
    const notes = screen.getAllByText(NOTE)
    expect(notes).toHaveLength(1)
    expect(notes[0].textContent).toContain('August 16, 2026')
  })

  it('shows nothing for a preset (it ends yesterday by design)', () => {
    render(<StatsFilterBar range={resolveStatsRange({ range: '30d' }, TODAY)} />)
    expect(screen.queryByText(NOTE)).toBeNull()
  })

  it('shows nothing for a custom range that already ends before today', () => {
    render(<StatsFilterBar range={resolveStatsRange({ range: 'custom', from: '2026-08-01', to: '2026-08-16' }, TODAY)} />)
    expect(screen.queryByText(NOTE)).toBeNull()
  })

  it('stops the end-date picker at yesterday', () => {
    render(<StatsFilterBar range={resolveStatsRange({ range: 'custom', from: '2026-08-01', to: '2026-08-10' }, TODAY)} />)
    expect(screen.getByLabelText('Custom range end')).toHaveProperty('max', '2026-08-16')
  })
})

describe('StatsFilterBar — U9: the inputs always show the active range', () => {
  it('fills both date inputs from the range while a preset is active (a native date input ignores placeholder)', () => {
    render(<StatsFilterBar range={resolveStatsRange({ range: '30d' }, TODAY)} />)
    expect(screen.getByLabelText('Custom range start')).toHaveProperty('value', '2026-07-18')
    expect(screen.getByLabelText('Custom range end')).toHaveProperty('value', '2026-08-16')
  })

  it('fills them for every other preset too', () => {
    const { rerender } = render(<StatsFilterBar range={resolveStatsRange({ range: 'month' }, TODAY)} />)
    expect(screen.getByLabelText('Custom range start')).toHaveProperty('value', '2026-08-01')
    rerender(<StatsFilterBar range={resolveStatsRange({ range: 'ytd' }, TODAY)} />)
    expect(screen.getByLabelText('Custom range start')).toHaveProperty('value', '2026-01-01')
    rerender(<StatsFilterBar range={resolveStatsRange({ range: '90d' }, TODAY)} />)
    expect(screen.getByLabelText('Custom range start')).toHaveProperty('value', '2026-05-19')
    expect(screen.getByLabelText('Custom range end')).toHaveProperty('value', '2026-08-16')
  })

  it('fills them with the custom range, and with the clamped end after a today clamp', () => {
    render(<StatsFilterBar range={resolveStatsRange({ range: 'custom', from: '2026-08-01', to: TODAY }, TODAY)} />)
    expect(screen.getByLabelText('Custom range start')).toHaveProperty('value', '2026-08-01')
    expect(screen.getByLabelText('Custom range end')).toHaveProperty('value', '2026-08-16')
  })

  it('captions the active range with the PHT date component', () => {
    render(<StatsFilterBar range={resolveStatsRange({ range: '30d' }, TODAY)} />)
    const caption = screen.getByTestId('stats-range-caption')
    const days = Array.from(caption.querySelectorAll('time'))
    expect(days.map((t) => t.getAttribute('datetime'))).toEqual(['2026-07-18', '2026-08-16'])
    expect(caption.textContent).toBe('July 18, 2026 – August 16, 2026')
  })

  it('captions a one-day range with one date', () => {
    render(<StatsFilterBar range={resolveStatsRange({ range: 'custom', from: '2026-08-05', to: '2026-08-05' }, TODAY)} />)
    expect(screen.getByTestId('stats-range-caption').textContent).toBe('August 5, 2026')
  })

  it('labels the two control groups where a sighted user can read them', () => {
    render(<StatsFilterBar range={resolveStatsRange({}, TODAY)} />)
    const rangeGroup = screen.getByRole('group', { name: 'Range' })
    expect(within(rangeGroup).getByRole('button', { name: '90d' })).toBeTruthy()
    expect(within(rangeGroup).getByLabelText('Custom range start')).toBeTruthy()
    const groupBy = screen.getByRole('group', { name: 'Group by' })
    expect(within(groupBy).getByRole('button', { name: 'Week' })).toBeTruthy()
  })

  it('keeps every filter text at 12px or more', () => {
    const { container } = render(<StatsFilterBar range={resolveStatsRange({}, TODAY)} />)
    expect(container.innerHTML).not.toMatch(/text-\[(?:\d|10|11)px\]/)
  })

  it('editing the start date while a preset is active switches to custom and keeps the end', () => {
    render(<StatsFilterBar range={resolveStatsRange({ range: '30d' }, TODAY)} />)
    fireEvent.change(screen.getByLabelText('Custom range start'), { target: { value: '2026-08-05' } })
    expect(lastWrite()).toEqual({ range: 'custom', from: '2026-08-05', to: '2026-08-16' })
  })

  it('editing the end date while a preset is active switches to custom and keeps the start', () => {
    render(<StatsFilterBar range={resolveStatsRange({ range: 'month' }, TODAY)} />)
    fireEvent.change(screen.getByLabelText('Custom range end'), { target: { value: '2026-08-10' } })
    expect(lastWrite()).toEqual({ range: 'custom', from: '2026-08-01', to: '2026-08-10' })
  })

  it('keeps the clamp: a start after the end drags the end along, an end before the start drags the start', () => {
    const range = resolveStatsRange({ range: 'custom', from: '2026-08-01', to: '2026-08-10' }, TODAY)
    const { unmount } = render(<StatsFilterBar range={range} />)
    fireEvent.change(screen.getByLabelText('Custom range start'), { target: { value: '2026-08-12' } })
    expect(lastWrite()).toEqual({ range: 'custom', from: '2026-08-12', to: '2026-08-12' })
    unmount()
    nav.replace.mockReset()
    __resetUrlParamsOptimistic()
    render(<StatsFilterBar range={range} />)
    fireEvent.change(screen.getByLabelText('Custom range end'), { target: { value: '2026-07-20' } })
    expect(lastWrite()).toEqual({ range: 'custom', from: '2026-07-20', to: '2026-07-20' })
  })

  it('ignores a cleared date input (nothing is written)', () => {
    render(<StatsFilterBar range={resolveStatsRange({}, TODAY)} />)
    fireEvent.change(screen.getByLabelText('Custom range start'), { target: { value: '' } })
    expect(nav.replace).not.toHaveBeenCalled()
  })
})

describe('StatsFilterBar — each control writes the same URL params as before', () => {
  it('a preset sets range and clears from/to', () => {
    nav.search = 'range=custom&from=2026-08-01&to=2026-08-10&g=week'
    render(<StatsFilterBar range={resolveStatsRange({ range: 'custom', from: '2026-08-01', to: '2026-08-10', g: 'week' }, TODAY)} />)
    fireEvent.click(screen.getByRole('button', { name: '90d' }))
    expect(lastWrite()).toEqual({ range: '90d', g: 'week' })
  })

  it('30d is the default, so it drops the range param', () => {
    nav.search = 'range=month'
    render(<StatsFilterBar range={resolveStatsRange({ range: 'month' }, TODAY)} />)
    fireEvent.click(screen.getByRole('button', { name: '30d' }))
    expect(lastWrite()).toEqual({})
  })

  it('"This month" and YTD set their own range value', () => {
    render(<StatsFilterBar range={resolveStatsRange({}, TODAY)} />)
    fireEvent.click(screen.getByRole('button', { name: 'This month' }))
    expect(lastWrite()).toEqual({ range: 'month' })
  })

  it('a granularity that differs from the span default is written as g', () => {
    render(<StatsFilterBar range={resolveStatsRange({}, TODAY)} />)
    fireEvent.click(screen.getByRole('button', { name: 'Week' }))
    expect(lastWrite()).toEqual({ g: 'week' })
  })

  it('a granularity that matches the span default drops g, and a non-default day on a YTD keeps it', () => {
    nav.search = 'g=week'
    const { unmount } = render(<StatsFilterBar range={resolveStatsRange({ g: 'week' }, TODAY)} />)
    fireEvent.click(screen.getByRole('button', { name: 'Day' }))
    expect(lastWrite()).toEqual({})
    unmount()
    nav.replace.mockReset()
    __resetUrlParamsOptimistic()
    nav.search = 'range=ytd'
    render(<StatsFilterBar range={resolveStatsRange({ range: 'ytd' }, TODAY)} />)
    fireEvent.click(screen.getByRole('button', { name: 'Day' }))
    expect(lastWrite()).toEqual({ range: 'ytd', g: 'day' })
  })
})

describe('StatsFilterBar — U10: one summary button below md', () => {
  const panelOf = (button: HTMLElement) => document.getElementById(button.getAttribute('aria-controls') as string) as HTMLElement
  const summaryButton = () => screen.getByRole('button', { name: /·/ })

  it('starts collapsed: the summary names the range and granularity, the panel is hidden below md only', () => {
    render(<StatsFilterBar range={resolveStatsRange({}, TODAY)} />)
    const button = summaryButton()
    expect(button.textContent).toContain('Last 30 days · Day')
    expect(button.getAttribute('aria-expanded')).toBe('false')
    const panel = panelOf(button)
    expect(panel).toBeTruthy()
    expect(panel.classList.contains('hidden')).toBe(true)
    // md and up the panel is always the flex row it was — desktop is unchanged and the button is gone.
    expect(panel.classList.contains('md:flex')).toBe(true)
    expect(button.classList.contains('md:hidden')).toBe(true)
  })

  it('controls the panel that holds the real controls', () => {
    render(<StatsFilterBar range={resolveStatsRange({}, TODAY)} />)
    const panel = panelOf(summaryButton())
    expect(within(panel).getByRole('button', { name: '90d' })).toBeTruthy()
    expect(within(panel).getByLabelText('Custom range end')).toBeTruthy()
    expect(within(panel).getByRole('button', { name: 'Month' })).toBeTruthy()
    // The summary is the one control OUTSIDE the panel.
    expect(panel.contains(summaryButton())).toBe(false)
  })

  it('toggles open and closed from the summary button', () => {
    render(<StatsFilterBar range={resolveStatsRange({}, TODAY)} />)
    const button = summaryButton()
    const panel = panelOf(button)
    fireEvent.click(button)
    expect(button.getAttribute('aria-expanded')).toBe('true')
    expect(panel.classList.contains('hidden')).toBe(false)
    expect(panel.classList.contains('md:flex')).toBe(true)
    fireEvent.click(button)
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect(panel.classList.contains('hidden')).toBe(true)
  })

  it('shows a custom range in the summary', () => {
    render(<StatsFilterBar range={resolveStatsRange({ range: 'custom', from: '2026-08-01', to: '2026-08-10', g: 'week' }, TODAY)} />)
    expect(summaryButton().textContent).toContain('1 Aug – 10 Aug · Week')
  })

  it('keeps the clamp note visible while collapsed (it lives outside the collapsing panel)', () => {
    render(<StatsFilterBar range={resolveStatsRange({ range: 'custom', from: '2026-08-01', to: TODAY }, TODAY)} />)
    const panel = panelOf(summaryButton())
    expect(panel.classList.contains('hidden')).toBe(true)
    const note = screen.getByText(NOTE)
    expect(panel.contains(note)).toBe(false)
    for (let el: HTMLElement | null = note; el; el = el.parentElement) {
      expect(el.classList.contains('hidden')).toBe(false)
    }
  })

  it('picking a control while open applies it and keeps the panel open; the summary follows the new range', () => {
    const { rerender } = render(<StatsFilterBar range={resolveStatsRange({}, TODAY)} />)
    const button = summaryButton()
    fireEvent.click(button)
    fireEvent.click(screen.getByRole('button', { name: '90d' }))
    expect(lastWrite()).toEqual({ range: '90d' })
    expect(button.getAttribute('aria-expanded')).toBe('true')

    // The new URL lands: the server hands the bar the new range. Same instance, same open state.
    nav.search = 'range=90d'
    rerender(<StatsFilterBar range={resolveStatsRange({ range: '90d' }, TODAY)} />)
    expect(summaryButton().textContent).toContain('Last 90 days · Day')
    expect(summaryButton().getAttribute('aria-expanded')).toBe('true')
    expect(panelOf(summaryButton()).classList.contains('hidden')).toBe(false)
  })

  it('picking a date or a granularity while open also leaves the panel open', () => {
    render(<StatsFilterBar range={resolveStatsRange({}, TODAY)} />)
    const button = summaryButton()
    fireEvent.click(button)
    fireEvent.change(screen.getByLabelText('Custom range start'), { target: { value: '2026-08-05' } })
    expect(button.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: 'Week' }))
    expect(button.getAttribute('aria-expanded')).toBe('true')
  })

  it('keeps the open state in the component only (no storage, no URL param)', () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    render(<StatsFilterBar range={resolveStatsRange({}, TODAY)} />)
    fireEvent.click(summaryButton())
    expect(setItem).not.toHaveBeenCalled()
    expect(nav.replace).not.toHaveBeenCalled()
    expect(nav.push).not.toHaveBeenCalled()
    setItem.mockRestore()
  })

  it('every control keeps a 44px phone hit area', () => {
    render(<StatsFilterBar range={resolveStatsRange({}, TODAY)} />)
    for (const el of [summaryButton(), screen.getByRole('button', { name: '90d' }), screen.getByRole('button', { name: 'Week' }),
      screen.getByLabelText('Custom range start'), screen.getByLabelText('Custom range end')]) {
      expect(el.className).toContain('min-h-[44px]')
    }
  })
})
