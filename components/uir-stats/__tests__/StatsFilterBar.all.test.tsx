/** @vitest-environment jsdom */
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { StatsFilterBar } from '../StatsFilterBar'
import { parseUirStatsParams } from '@/lib/uir-stats/params'
import type { UirStatsOptions } from '@/lib/uir-stats/options'

vi.mock('@/components/pickers/DetachmentPicker', () => ({ default: () => null }))
vi.mock('@/components/pickers/EmployeePicker', () => ({ default: () => null }))
vi.mock('@/components/reports/SaFilterSelect', () => ({ default: () => null }))

const TODAY = '2026-11-06'
const options = { clients: [], areas: [], cities: [], regions: [], pcs: [], sas: [], reviewers: [], incidentTypes: [], mcdoClientId: null } as UirStatsOptions

function setup(search: string, allStart?: string | null) {
  const onChange = vi.fn()
  const params = parseUirStatsParams(new URLSearchParams(search), TODAY)
  render(<StatsFilterBar params={params} options={options} isAdmin={false} selfSaId={null} today={TODAY} allStart={allStart} isPending={false} onChange={onChange} onRemove={vi.fn()} onReset={vi.fn()} />)
  return { onChange }
}
const allBtn = () => screen.queryByRole('button', { name: 'All' })

describe('StatsFilterBar All chip', () => {
  it('has no All chip without an earliest date (failed read or nothing visible)', () => {
    setup('', undefined)
    expect(allBtn()).toBeNull()
    setup('', null)
    expect(allBtn()).toBeNull()
  })

  it('All applies earliest..today and re-picks the grouping (months for 192 days)', () => {
    const { onChange } = setup('', '2026-04-29')
    fireEvent.click(allBtn()!)
    expect(onChange).toHaveBeenCalledWith({ from: '2026-04-29', to: TODAY, by: 'month' })
  })

  it('a preset from an implicitly grouped range re-picks the grouping for the new range', () => {
    const { onChange } = setup('', '2026-04-29')
    fireEvent.click(screen.getByRole('button', { name: '7d' }))
    expect(onChange).toHaveBeenCalledWith({ from: '2026-10-30', to: TODAY, by: 'day' })
  })

  it('All then 7d goes daily (the month grouping All implied is not carried over)', () => {
    const { onChange } = setup('from=2026-04-29&to=2026-11-06', '2026-04-29')
    fireEvent.click(screen.getByRole('button', { name: '7d' }))
    expect(onChange).toHaveBeenCalledWith({ from: '2026-10-30', to: TODAY, by: 'day' })
  })

  it('a grouping the viewer chose survives a preset click', () => {
    const { onChange } = setup('by=month', '2026-04-29')
    fireEvent.click(screen.getByRole('button', { name: '7d' }))
    expect(onChange).toHaveBeenCalledWith({ from: '2026-10-30', to: TODAY })
  })

  it('the custom date boxes take the same path (implicit grouping re-picked, explicit kept)', () => {
    const a = setup('from=2026-04-29&to=2026-11-06', '2026-04-29')
    const box = () => document.querySelectorAll('input[type=date]')[0] as HTMLInputElement
    fireEvent.change(box(), { target: { value: '2026-10-30' } })
    fireEvent.blur(box())
    expect(a.onChange).toHaveBeenCalledWith({ from: '2026-10-30', to: TODAY, by: 'day' })
  })

  it('on an All range with compare on, says there is no earlier data', () => {
    setup('from=2026-04-29&to=2026-11-06&cmp=1', '2026-04-29')
    expect(screen.getByText(/no earlier data/i)).toBeTruthy()
  })

  it('compare over a range that has earlier data carries no such note', () => {
    setup('cmp=1', '2026-04-29')
    expect(screen.queryByText(/no earlier data/i)).toBeNull()
  })
})
