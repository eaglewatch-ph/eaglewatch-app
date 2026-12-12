import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import GridLegend from './GridLegend'
import { SOURCE_COLOR, SOURCE_LEGEND, ON_DUTY_EMPTY_CLASS, OFF_DUTY_CLASS } from '@/lib/sa-payroll/source-style'

describe('GridLegend', () => {
  it('has one swatch per event source, in that source\'s own colour', () => {
    const { container } = render(<GridLegend />)
    for (const { source, label } of SOURCE_LEGEND) {
      const sw = container.querySelector(`[data-swatch="${source}"]`)!
      expect(sw).not.toBeNull()
      expect(sw.className).toContain(SOURCE_COLOR[source].split(' ')[0])
      expect(screen.getByText(label)).toBeInTheDocument()
    }
    // every source in the colour map is explained
    expect(SOURCE_LEGEND.map((l) => l.source).sort()).toEqual(Object.keys(SOURCE_COLOR).sort())
  })

  it('explains the two blank shades', () => {
    const { container } = render(<GridLegend />)
    expect(container.querySelector('[data-swatch="on-duty-empty"]')!.className).toContain(ON_DUTY_EMPTY_CLASS.split(' ')[0])
    expect(container.querySelector('[data-swatch="off-duty"]')!.className).toContain(OFF_DUTY_CLASS.split(' ')[0])
    expect(screen.getByText('On duty, nothing logged')).toBeInTheDocument()
    expect(screen.getByText('Off duty')).toBeInTheDocument()
  })

  it('can drop the click hint', () => {
    render(<GridLegend clickHint={false} />)
    expect(screen.queryByText(/click an event/i)).toBeNull()
  })
})
