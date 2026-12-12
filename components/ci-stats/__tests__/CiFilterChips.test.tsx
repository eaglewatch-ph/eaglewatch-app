/** @vitest-environment jsdom */
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { CiFilterChips, activeCiChips } from '../CiFilterChips'
import { parseCiStatsParams } from '@/lib/ci-stats/params'

const TODAY = '2026-09-03'
const opts = { clients: [{ id: 'c1', name: 'McDonalds' }], sas: [{ id: 'sa1', name: 'M. Santos' }], owners: [{ id: 'o1', name: 'J. Reyes' }] }

describe('activeCiChips', () => {
  it('is empty for the default params', () => {
    expect(activeCiChips(parseCiStatsParams(new URLSearchParams(''), TODAY), opts, TODAY)).toEqual([])
  })

  it('lists stage, criticality and CCTV chips with the expected labels', () => {
    const p = parseCiStatsParams(new URLSearchParams('stage=open&crit=7-10&cctv=outstanding'), TODAY)
    const chips = activeCiChips(p, opts, TODAY)
    expect(chips.map((c) => [c.key, c.label])).toEqual([
      ['stage', 'Stage: Open'],
      ['crit', 'Criticality 7–10'],
      ['cctv', 'CCTV outstanding'],
    ])
  })
})

describe('CiFilterChips', () => {
  it('removes a chip', () => {
    const onRemove = vi.fn()
    const p = parseCiStatsParams(new URLSearchParams('cctv=outstanding'), TODAY)
    render(<CiFilterChips params={p} options={opts} today={TODAY} onRemove={onRemove} />)
    fireEvent.click(screen.getByRole('button', { name: /remove cctv outstanding/i }))
    expect(onRemove).toHaveBeenCalledWith('cctv')
  })
})
