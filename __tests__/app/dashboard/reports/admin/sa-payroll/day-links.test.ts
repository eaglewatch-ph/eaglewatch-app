import { describe, it, expect } from 'vitest'
import { dayHeading, dayNeighbours, recordHref } from '@/app/dashboard/reports/admin/sa-payroll/[id]/day/[date]/day-links'

describe('recordHref', () => {
  it('matches the grid links', () => {
    expect(recordHref('sp_mcdo', 'a')).toBe('/dashboard/reports/securityassistant/mcdonalds/inspection/a')
    expect(recordHref('sp_ps', 'a')).toBe('/dashboard/reports/securityassistant/planet-sports/inspection/a')
    expect(recordHref('det_mcdo', 'a')).toBe('/dashboard/reports/securityassistant/inspection/det/a')
    expect(recordHref('det_ps', 'a')).toBe('/dashboard/reports/securityassistant/planet-sports/inspection/det/a')
    expect(recordHref('other_activity', 'a')).toBe('/dashboard/reports/securityassistant/inspection/other/a')
    expect(recordHref('incident', 'a')).toBe('/dashboard/reports/securityassistant/critical-incident/a')
    expect(recordHref('soundoff', 'a')).toBe('/dashboard/reports/securityassistant/soundoff/a')
  })
})
describe('dayNeighbours', () => {
  const days = ['2026-05-01', '2026-05-02', '2026-05-03']
  it('stays inside the period', () => {
    expect(dayNeighbours(days, '2026-05-01')).toEqual({ prev: null, next: '2026-05-02' })
    expect(dayNeighbours(days, '2026-05-02')).toEqual({ prev: '2026-05-01', next: '2026-05-03' })
    expect(dayNeighbours(days, '2026-05-03')).toEqual({ prev: '2026-05-02', next: null })
  })
})
describe('dayHeading', () => {
  it('weekday + date, from the PHT calendar date', () => {
    expect(dayHeading('2026-05-04')).toBe('Mon, May 4')
    expect(dayHeading('2026-02-28')).toBe('Sat, Feb 28')
  })
})
