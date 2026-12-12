// lib/dashboard/actions/__tests__/my-sites.test.ts
//
// Input-validation tests for the My Sites pin/unpin server actions.
// The live DB-hitting paths (auth check + the pin_detachment / unpin_detachment RPCs)
// are skipped because invoking them requires a signed-in admin session and
// would mutate live preferences. Manually verified by toggling the star
// button on a real detachment detail page during the Section H smoke walk.

import { describe, it, expect } from 'vitest'
import { pinDetachment, unpinDetachment } from '../my-sites'

describe('pinDetachment / unpinDetachment (input validation only — DB tests skipped to avoid live writes)', () => {
  it('pinDetachment returns error shape for empty id', async () => {
    const result = await pinDetachment('')
    expect(result).toHaveProperty('error')
  })

  it('unpinDetachment returns error shape for empty id', async () => {
    const result = await unpinDetachment('')
    expect(result).toHaveProperty('error')
  })

  it('pinDetachment returns error shape for non-string id (cast-through TS)', async () => {
    // Cast through unknown so the explicit input-validation branch is exercised
    // without TS yelling about the type signature.
    const result = await pinDetachment(null as unknown as string)
    expect(result).toHaveProperty('error')
  })

  it('unpinDetachment returns error shape for non-string id', async () => {
    const result = await unpinDetachment(undefined as unknown as string)
    expect(result).toHaveProperty('error')
  })
})

// Skipped: would require a signed-in admin session and would mutate
// dashboard_user_prefs.pinned_detachments. Tested as part of the Section H
// smoke walk by pinning/unpinning a real detachment via the UI.
describe.skip('pinDetachment / unpinDetachment (live DB — manual smoke only)', () => {
  it('max-pinned enforcement returns error after 10 pins', async () => {
    // Pre-state: user has 10 pinned IDs. Pinning an 11th should return
    // an error mentioning the cap.
    const result = await pinDetachment('00000000-0000-0000-0000-000000000001')
    expect(result).toHaveProperty('error')
    if ('error' in result) expect(result.error).toMatch(/10/)
  })

  it('idempotent pin returns ok and does not duplicate', async () => {
    // Calling pinDetachment twice for the same id leaves the pinned list
    // unchanged on the second call.
    const a = await pinDetachment('00000000-0000-0000-0000-000000000001')
    const b = await pinDetachment('00000000-0000-0000-0000-000000000001')
    expect(a).toHaveProperty('ok', true)
    expect(b).toHaveProperty('ok', true)
  })

  it('idempotent unpin returns ok when id was not pinned', async () => {
    const result = await unpinDetachment('00000000-0000-0000-0000-000000000099')
    expect(result).toHaveProperty('ok', true)
  })
})
