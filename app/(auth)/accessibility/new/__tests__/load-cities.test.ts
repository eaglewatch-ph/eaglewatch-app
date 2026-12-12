import { describe, it, expect, vi, beforeEach } from 'vitest'

const loadCityOptionsForSession = vi.fn()
vi.mock('@/lib/option-lists/load', () => ({
  loadCityOptionsForSession: (...a: unknown[]) => loadCityOptionsForSession(...a),
}))

import { loadGuardCityOptions } from '../load-cities'

beforeEach(() => vi.clearAllMocks())

describe('loadGuardCityOptions', () => {
  it('returns the session loader result, not degraded', async () => {
    const rows = [{ id: '1', label: 'Makati' }]
    loadCityOptionsForSession.mockResolvedValue(rows)
    await expect(loadGuardCityOptions()).resolves.toEqual({ options: rows, degraded: false })
  })

  it('a healthy list that is simply empty is NOT degraded, and nothing is logged', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    loadCityOptionsForSession.mockResolvedValue([])
    await expect(loadGuardCityOptions()).resolves.toEqual({ options: [], degraded: false })
    expect(err).not.toHaveBeenCalled()
    err.mockRestore()
  })

  it('returns an empty, degraded list and logs once when the loader throws (never locks a guard out)', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    loadCityOptionsForSession.mockRejectedValue(new Error('option_list_values(city): boom'))
    await expect(loadGuardCityOptions()).resolves.toEqual({ options: [], degraded: true })
    expect(err).toHaveBeenCalledTimes(1)
    err.mockRestore()
  })
})
