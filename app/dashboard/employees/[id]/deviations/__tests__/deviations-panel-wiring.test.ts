import { describe, it, expect, vi, beforeEach } from 'vitest'

// Pins DeviationsPanel's wiring of `viewerCanOpenInspection` (owner decision
// 2026-10-06). The panel reads roles itself so both mount points are covered;
// the real canOpenSoundoffInspection runs and only the roles source is mocked.

let viewerRoles: string[] = []

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => ({})) }))
vi.mock('@/lib/settings/get-display-prefs', () => ({
  getCurrentUserRoles: vi.fn(async () => viewerRoles),
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-06' }))
vi.mock('../EmployeeDeviationsClient', () => ({ default: () => null }))

const loadDeviationsForGuard = vi.fn()
vi.mock('@/lib/deviations/load-for-guard', () => ({
  loadDeviationsForGuard: (...a: unknown[]) => loadDeviationsForGuard(...a),
}))

import DeviationsPanel from '../DeviationsPanel'

beforeEach(() => {
  viewerRoles = []
  loadDeviationsForGuard.mockReset()
  loadDeviationsForGuard.mockResolvedValue({ attendance: [], uir: [], inspection: [], loadError: null })
})

async function flagFor(roles: string[]) {
  viewerRoles = roles
  await DeviationsPanel({ guardId: 'g-1', periodStart: '2026-09-06', periodEnd: '2026-10-06' })
  expect(loadDeviationsForGuard).toHaveBeenCalledTimes(1)
  const arg = loadDeviationsForGuard.mock.calls[0][0]
  expect(arg.guardId).toBe('g-1')
  return arg.viewerCanOpenInspection
}

describe('DeviationsPanel viewerCanOpenInspection', () => {
  it('passes false for a pure supervisor', async () => {
    expect(await flagFor(['supervisor'])).toBe(false)
  })

  it('passes true for an SA (guard + supervisor + sa)', async () => {
    expect(await flagFor(['guard', 'supervisor', 'sa'])).toBe(true)
  })

  it.each([['admin'], ['super_admin'], ['department_manager']])('passes true for %s', async (role) => {
    expect(await flagFor([role])).toBe(true)
  })
})

// R1-F1: below the admin tier the streak RPC is read through the viewer's own session (row-scoped), never the service key.
describe('DeviationsPanel rowScopedStreaks', () => {
  it.each([[['supervisor'], true], [['sa', 'supervisor'], true], [['admin'], false], [['super_admin'], false]])(
    'roles %j -> rowScopedStreaks %s',
    async (roles, expected) => {
      viewerRoles = roles as string[]
      await DeviationsPanel({ guardId: 'g-1', periodStart: '2026-09-06', periodEnd: '2026-10-06' })
      expect(loadDeviationsForGuard.mock.calls[0][0].rowScopedStreaks).toBe(expected)
    },
  )
})
