// lib/dashboard/actions/__tests__/owner-announcement.test.ts
//
// Input-validation tests for the postOwnerAnnouncement server action.
// The live RPC path is .skip'd because invoking it inserts a real
// announcement banner visible to every admin in production. Manual
// smoke-test path lives in the Section H walk.

import { describe, it, expect } from 'vitest'
import { postOwnerAnnouncement } from '../owner-announcement'

describe('postOwnerAnnouncement (input validation only — RPC tests skipped to avoid live writes)', () => {
  it('returns error shape (not throws) when message is empty', async () => {
    const result = await postOwnerAnnouncement('', true)
    expect(result).toHaveProperty('error')
  })

  it('returns error shape when message is only whitespace', async () => {
    const result = await postOwnerAnnouncement('   ', true)
    expect(result).toHaveProperty('error')
  })

  it('returns error shape when message exceeds 280 chars', async () => {
    const result = await postOwnerAnnouncement('x'.repeat(281), true)
    expect(result).toHaveProperty('error')
  })
})

// Skipped: would insert a real announcement banner visible to all admins.
// Manually verified during Section H smoke walk via the Broadcast modal.
describe.skip('postOwnerAnnouncement (live RPC — manual smoke only)', () => {
  it('returns ok shape on success with super_admin', async () => {
    const result = await postOwnerAnnouncement('Smoke test', true)
    expect(result).toHaveProperty('ok', true)
  })
})
