import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { DataQualityList, countDataQualityGaps } from '../DataQualityList'
import type { UirStatsResult } from '@/lib/uir-stats/types'

const dq = (over = {}) => ({ total: 100, no_risk: 3, no_gps: 7, gps_measured: 80, gps_far: 12, late_gt24h: 9,
  future_incident: 2, unlinked_mcdo_sites: 4, unlinked_mcdo_uirs: 30, sites_without_sa: 5, pending_without_sa: 6, ...over })

function res(over = {}): UirStatsResult {
  return { kpis: { total: 100 }, data_quality: dq(over) } as unknown as UirStatsResult
}

describe('DataQualityList', () => {
  it('renders only the gaps that have a non-zero count', () => {
    render(<DataQualityList result={res({ no_risk: 0 })} isAdmin showTable={false} onToggleTable={() => {}} />)
    expect(screen.queryByTestId('dq-no_risk')).toBeNull()
    expect(screen.getByTestId('dq-no_gps')).toBeTruthy()
  })

  it('says everything is clean when there is nothing to fix', () => {
    const clean = res({ no_risk: 0, no_gps: 0, gps_far: 0, late_gt24h: 0, future_incident: 0,
      unlinked_mcdo_sites: 0, unlinked_mcdo_uirs: 0, sites_without_sa: 0, pending_without_sa: 0 })
    render(<DataQualityList result={clean} isAdmin showTable={false} onToggleTable={() => {}} />)
    expect(screen.getByText(/nothing to fix/i)).toBeTruthy()
  })

  it('drills the two gaps the engine can actually filter on', () => {
    const onDrill = vi.fn()
    render(<DataQualityList result={res()} isAdmin showTable={false} onToggleTable={() => {}} onDrill={onDrill} />)
    fireEvent.click(screen.getByRole('button', { name: /no risk code/i }))
    expect(onDrill).toHaveBeenCalledWith('dq', [{ key: 'risk', value: 'none' }])
    fireEvent.click(screen.getByRole('button', { name: /no GPS/i }))
    expect(onDrill).toHaveBeenCalledWith('dq', [{ key: 'gps', value: '0' }])
  })

  it('hides the master-list links from a non-admin', () => {
    render(<DataQualityList result={res()} isAdmin={false} showTable={false} onToggleTable={() => {}} />)
    expect(screen.queryByRole('link', { name: /store directory/i })).toBeNull()
  })

  it('shows the far-GPS count against what could actually be measured', () => {
    render(<DataQualityList result={res()} isAdmin showTable={false} onToggleTable={() => {}} />)
    expect(screen.getByTestId('dq-gps_far').textContent).toContain('of 80')
  })

  it('countDataQualityGaps agrees with the number of rows rendered', () => {
    const r = res({ no_risk: 0, future_incident: 0 })
    render(<DataQualityList result={r} isAdmin showTable={false} onToggleTable={() => {}} />)
    expect(countDataQualityGaps(r.data_quality)).toBe(5)
    expect(screen.getAllByTestId(/^dq-/)).toHaveLength(5)
  })
})
