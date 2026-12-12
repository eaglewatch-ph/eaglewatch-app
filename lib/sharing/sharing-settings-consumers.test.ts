// The three domain getters are the fail-closed seam: the core returns null on
// any read failure, and each getter must pass that null through (never turn it
// into defaults). They also own the app_settings key names — a renamed key
// would silently read zero rows and fall back to "enabled", so the literals
// are pinned here.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const readRows = vi.hoisted(() => vi.fn())
vi.mock('@/lib/sharing/sharing-settings-core', () => ({ readSharingSettingRows: readRows }))

import { getCiSharingSettings, CI_SHARING_ENABLED_KEY, CI_SHARING_MIN_ROLE_KEY } from '@/lib/critical-incidents/sharing-settings'
import { getUirSharingSettings, UIR_SHARING_ENABLED_KEY, UIR_SHARING_MIN_ROLE_KEY } from '@/lib/uir/sharing-settings'
import {
  getInspectionSharingSettings, INSPECTION_SHARING_ENABLED_KEY, INSPECTION_SHARING_MIN_ROLE_KEY,
} from '@/lib/inspections/sharing-settings'

const DOMAINS = [
  {
    name: 'critical incidents', get: getCiSharingSettings,
    enabledKey: CI_SHARING_ENABLED_KEY, minRoleKey: CI_SHARING_MIN_ROLE_KEY,
    literals: ['critical_incidents.public_sharing_enabled', 'critical_incidents.public_sharing_min_role'],
  },
  {
    name: 'UIR', get: getUirSharingSettings,
    enabledKey: UIR_SHARING_ENABLED_KEY, minRoleKey: UIR_SHARING_MIN_ROLE_KEY,
    literals: ['uir.public_sharing_enabled', 'uir.public_sharing_min_role'],
  },
  {
    name: 'inspections', get: getInspectionSharingSettings,
    enabledKey: INSPECTION_SHARING_ENABLED_KEY, minRoleKey: INSPECTION_SHARING_MIN_ROLE_KEY,
    literals: ['inspections.public_sharing_enabled', 'inspections.public_sharing_min_role'],
  },
] as const

beforeEach(() => { readRows.mockReset() })

describe.each(DOMAINS)('$name sharing settings getter', ({ get, enabledKey, minRoleKey, literals }) => {
  it('returns null (fail closed) when the core could not read the rows', async () => {
    readRows.mockResolvedValue(null)
    expect(await get()).toBeNull()
  })
  it('parses an explicit "false" to enabled=false', async () => {
    readRows.mockResolvedValue({ [enabledKey]: 'false' })
    expect(await get()).toEqual({ enabled: false, minRole: 'sa' })
  })
  it('parses an admin min-role', async () => {
    readRows.mockResolvedValue({ [minRoleKey]: 'admin' })
    expect(await get()).toEqual({ enabled: true, minRole: 'admin' })
  })
  it('reads exactly the two literal app_settings keys for its domain', async () => {
    readRows.mockResolvedValue({})
    await get()
    expect(readRows).toHaveBeenCalledTimes(1)
    expect(readRows).toHaveBeenCalledWith([...literals], {})
    expect([enabledKey, minRoleKey]).toEqual([...literals])
  })
  it("forwards { publicPage: true } to the core so the public path can throttle its logs", async () => {
    readRows.mockResolvedValue({})
    await get({ publicPage: true })
    expect(readRows).toHaveBeenCalledWith([...literals], { publicPage: true })
  })
})
