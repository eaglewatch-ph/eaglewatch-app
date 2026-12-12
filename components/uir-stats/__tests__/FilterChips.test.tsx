/** @vitest-environment jsdom */
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { FilterChips, activeFilterChips } from '../FilterChips'
import { parseUirStatsParams } from '@/lib/uir-stats/params'

const TODAY = '2026-09-03'
const opts = { clients: [{ id: 'c1', name: 'McDonalds' }], sas: [{ id: 'sa1', name: 'M. Santos' }], reviewers: [] }

describe('activeFilterChips', () => {
  it('lists only non-default filters with readable labels', () => {
    const p = parseUirStatsParams(new URLSearchParams('from=2026-05-01&to=2026-05-31&client=c1&risk=red&agency=1&sa=sa1'), TODAY)
    const chips = activeFilterChips(p, opts, TODAY)
    expect(chips.map((c) => c.label)).toEqual([
      '1 May – 31 May 2026', 'Client: McDonalds', 'Risk: Red', 'SA: M. Santos', 'Agency notified: yes',
    ])
  })
  it('is empty for the default view', () => {
    expect(activeFilterChips(parseUirStatsParams(new URLSearchParams(''), TODAY), opts, TODAY)).toEqual([])
  })
  it('shows the drill-only filters as removable chips', () => {
    const p = parseUirStatsParams(new URLSearchParams('hour=20&dow=6&gps=0'), TODAY)
    expect(activeFilterChips(p, opts, TODAY).map((c) => [c.key, c.label])).toEqual([
      ['gps', 'GPS: none'], ['hour', 'Hour: 8–9 pm'], ['dow', 'Day: Saturday'],
    ])
  })
})

describe('FilterChips', () => {
  it('removes a chip', () => {
    const onRemove = vi.fn()
    const p = parseUirStatsParams(new URLSearchParams('risk=red'), TODAY)
    render(<FilterChips params={p} options={opts} today={TODAY} onRemove={onRemove} />)
    fireEvent.click(screen.getByRole('button', { name: /remove risk: red/i }))
    expect(onRemove).toHaveBeenCalledWith('risk')
  })
})
