import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, cleanup, within } from '@testing-library/react'

// Failure caught: a count read that failed was drawn as "0" ("0 submitted today" on a broken read).

import AccessibilityMetricStrip from '../AccessibilityMetricStrip'

afterEach(cleanup)

const ok = { submittedToday: 4, submittedCycle: 30, cycleNoChanges: 20, cycleWithChanges: 10, activeCount: 50, overdueCount: 5 }

function tile(label: string) {
  return screen.getByText(label).parentElement as HTMLElement
}

describe('AccessibilityMetricStrip', () => {
  it('a failed count says "Couldn\'t load" on its own tile, never 0; the other tiles keep their numbers', () => {
    render(<AccessibilityMetricStrip metrics={{ ...ok, submittedToday: null }} rate={90} trend={[]} noAccountTotal={2} />)
    expect(within(tile('Submitted today')).getByText("Couldn't load")).toBeTruthy()
    expect(within(tile('Submitted today')).queryByText('0')).toBeNull()
    expect(within(tile('Submitted this cycle')).getByText('30')).toBeTruthy()
  })

  it('a real zero is still shown as 0', () => {
    render(<AccessibilityMetricStrip metrics={{ ...ok, submittedToday: 0 }} rate={90} trend={[]} noAccountTotal={0} />)
    expect(within(tile('Submitted today')).getByText('0')).toBeTruthy()
  })
})
