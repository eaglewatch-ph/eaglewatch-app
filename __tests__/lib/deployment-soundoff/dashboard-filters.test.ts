import { describe, it, expect } from 'vitest'
import {
  resolveArrivalStatusFilter,
  arrivalStatusSelectValue,
  DEFAULT_ARRIVAL_STATUS,
  ALL_ARRIVAL_STATUSES,
  buildArrivalFilterParams,
} from '@/lib/deployment-soundoff/dashboard-filters'

describe('resolveArrivalStatusFilter', () => {
  it('defaults to Overdue when the param is absent', () => {
    expect(resolveArrivalStatusFilter(undefined)).toBe('overdue')
    expect(resolveArrivalStatusFilter(null)).toBe('overdue')
    expect(resolveArrivalStatusFilter('')).toBe('overdue')
  })

  it('maps the "all" sentinel to undefined (no status filter)', () => {
    expect(resolveArrivalStatusFilter(ALL_ARRIVAL_STATUSES)).toBeUndefined()
  })

  it('passes concrete statuses through', () => {
    expect(resolveArrivalStatusFilter('pending')).toBe('pending')
    expect(resolveArrivalStatusFilter('overdue')).toBe('overdue')
    expect(resolveArrivalStatusFilter('confirmed')).toBe('confirmed')
    expect(resolveArrivalStatusFilter('late')).toBe('late')
  })

  it('falls back to the default for an unknown value', () => {
    expect(resolveArrivalStatusFilter('bogus')).toBe(DEFAULT_ARRIVAL_STATUS)
  })
})

describe('arrivalStatusSelectValue', () => {
  it('shows the default status for an absent param (so the dropdown reflects Overdue)', () => {
    expect(arrivalStatusSelectValue(undefined)).toBe('overdue')
    expect(arrivalStatusSelectValue('')).toBe('overdue')
  })

  it('keeps the "all" sentinel visible', () => {
    expect(arrivalStatusSelectValue(ALL_ARRIVAL_STATUSES)).toBe('all')
  })

  it('echoes a concrete status', () => {
    expect(arrivalStatusSelectValue('confirmed')).toBe('confirmed')
  })

  it('falls back to the default for garbage', () => {
    expect(arrivalStatusSelectValue('nope')).toBe('overdue')
  })
})

describe('buildArrivalFilterParams', () => {
  const filters = { status: 'all', detachment: 'det-1', from: '2026-12-01', to: '' }

  it('Filter keeps sort=name_asc (guard A–Z) and drops page', () => {
    // Filter used to rebuild the query from scratch, so the chosen sort snapped back to "most urgent" on every click, and a stale page stayed.
    const current = new URLSearchParams('status=overdue&sort=name_asc&per_page=50&page=3&stray=1')
    const next = buildArrivalFilterParams(current, filters)
    expect(next.get('sort')).toBe('name_asc')
    expect(next.get('per_page')).toBe('50')
    expect(next.has('page')).toBe(false)
    expect(next.has('stray')).toBe(false)
    expect(next.toString()).toBe('status=all&detachment=det-1&from=2026-12-01&per_page=50&sort=name_asc')
  })

  it('adds no sort or per_page the user never chose', () => {
    expect(buildArrivalFilterParams(new URLSearchParams('page=2'), filters).toString()).toBe('status=all&detachment=det-1&from=2026-12-01')
  })
})
