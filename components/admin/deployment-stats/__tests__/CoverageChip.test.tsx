/** @vitest-environment jsdom */
//
// CoverageChip: ONE chip for any number of metric keys (U2) — worst quality first, a count for several distinct
// caveats, a tap/keyboard popover naming every metric each caveat covers, and a 44px touch target.
import { describe, it, expect } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { coverageFor } from '@/lib/deployment-stats/coverage'
import { CoverageChip } from '../CoverageChip'

const label = (key: string) => coverageFor(key)!.label

describe('CoverageChip', () => {
  it('renders nothing when no metric has a caveat', () => {
    const { container } = render(<CoverageChip metricKeys={['lacking_relievers_4_1']} />)
    expect(container.innerHTML).toBe('')
    expect(render(<CoverageChip metricKeys={[]} />).container.innerHTML).toBe('')
  })

  it('shows ONE chip for many metrics: the worst quality and the count, never nowrap-less or duplicated', () => {
    render(<CoverageChip metricKeys={['resigned', 'awol_notice', 'hr_applied', 'hr_passed']} />)
    const buttons = screen.getAllByRole('button')
    expect(buttons).toHaveLength(1)
    expect(buttons[0].textContent).toBe('Sheet era only ·3')
    expect(buttons[0].getAttribute('aria-label')).toBe('Sheet era only — 3 data caveats')
    const pill = buttons[0].querySelector('span')!
    expect(pill.className).toContain('whitespace-nowrap')
    expect(pill.className).toContain('text-xs') // 12px floor
  })

  it('is a 44px touch target on a phone (TAP_MD) while the pill inside stays small', () => {
    render(<CoverageChip metricKeys={['awol_notice']} />)
    const button = screen.getByRole('button')
    expect(button.className).toContain('min-h-[44px]')
    expect(button.className).toContain('md:min-h-0')
    expect(button.querySelector('span')!.className).not.toContain('min-h-')
  })

  it('opens a popover listing every caveat with ALL the metric names it covers, source and note', () => {
    render(<CoverageChip metricKeys={['hr_applied', 'hr_passed', 'awol_notice']} />)
    const button = screen.getByRole('button')
    expect(button.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(button)
    expect(button.getAttribute('aria-expanded')).toBe('true')
    const items = screen.getAllByRole('listitem')
    expect(items).toHaveLength(2)
    // worst first: the sheet-only group names both of its metrics (and its note once); then the partial one
    expect(items[0].textContent).toContain(label('hr_applied'))
    expect(items[0].textContent).toContain(label('hr_passed'))
    expect(items[0].textContent).toContain('Sheet era only')
    expect(items[0].textContent).toContain(coverageFor('hr_applied')!.source)
    expect(items[0].textContent).toContain(coverageFor('hr_applied')!.note!)
    expect(items[1].textContent).toContain(label('awol_notice'))
    expect(items[1].textContent).toContain('Partial data')
    expect(items[1].textContent).not.toContain(label('hr_applied'))
  })

  it('opens with Enter from the keyboard-focused button too (a real button, so Enter/Space click it)', () => {
    render(<CoverageChip metricKeys={['resigned']} />)
    const button = screen.getByRole('button')
    expect(button.tagName).toBe('BUTTON')
    fireEvent.click(button) // jsdom turns Enter/Space on a <button> into this click
    expect(screen.getByRole('listitem').textContent).toContain(label('resigned'))
  })
})
