import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DAY_HEAD_CELL_CLASS, DAY_HEAD_LINE_PX, MARKER_BOX_PX, MARKER_BUTTON_CLASS } from '../day-head-marker'

const px = (cls: string, re: RegExp): number => {
  const m = cls.match(re)
  return m ? Number(m[1]) : Number.NaN
}
const OVERHANG = (MARKER_BOX_PX - DAY_HEAD_LINE_PX) / 2 // the part of the 44px box above (and below) the one-line row

describe('payroll grid day-header red-dot marker box', () => {
  it('the day header cell has at least the overhang as top padding, so the 44px box stays inside the scroller', () => {
    expect(px(DAY_HEAD_CELL_CLASS, /(?:^|\s)pt-\[(\d+)px\]/)).toBeGreaterThanOrEqual(OVERHANG)
  })
  it('the button is 44px and its vertical margins cancel exactly the overhang (no taller header row, no extra clip)', () => {
    expect(MARKER_BUTTON_CLASS).toContain('min-h-[44px]')
    expect(MARKER_BUTTON_CLASS).toContain('min-w-[44px]')
    expect(px(MARKER_BUTTON_CLASS, /(?:^|\s)-my-\[(\d+)px\]/)).toBe(OVERHANG)
  })
  it('the old all-sides negative margin is gone from the grid and both constants are what the grid renders', () => {
    const src = readFileSync(join(__dirname, '..', 'PayrollGrid.tsx'), 'utf8')
    expect(src).not.toContain('-m-[18px]')
    expect(src).toContain('className={DAY_HEAD_CELL_CLASS}')
    expect(src).toContain('className={MARKER_BUTTON_CLASS}')
  })
})
