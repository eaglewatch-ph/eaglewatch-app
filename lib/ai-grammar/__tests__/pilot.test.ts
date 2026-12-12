// lib/ai-grammar/pilot.ts — who counts as "pilot" (#2546): super admins plus active accounts on the tester list.
// Each case names the production failure it would catch.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const lookup = vi.hoisted(() => ({ calls: 0, row: null as unknown, error: null as unknown, hasAdmin: true }))
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => lookup.hasAdmin,
  createAdminClient: () => ({
    from: (table: string) => ({
      select: () => ({ eq: (_col: string, id: string) => ({ maybeSingle: async () => { if (table === 'ai_grammar_pilot_testers') lookup.calls++; return { data: (lookup.row as { user_id?: string } | null)?.user_id === id ? lookup.row : null, error: lookup.error } } }) }),
    }),
  }),
}))

import { isPilotUser, modeAllowsUser } from '../pilot'

const tester = { userId: 'u-tester', isSuperAdmin: false, isActive: true }
beforeEach(() => { lookup.calls = 0; lookup.row = { user_id: 'u-tester' }; lookup.error = null; lookup.hasAdmin = true })

describe('isPilotUser', () => {
  it('a super admin is pilot without a tester-list read', async () => {
    expect(await isPilotUser({ userId: 'sa', isSuperAdmin: true, isActive: true })).toBe(true)
    expect(lookup.calls).toBe(0)
  })
  it('an active account on the list is pilot; one off the list is not', async () => {
    expect(await isPilotUser(tester)).toBe(true)
    lookup.row = null
    expect(await isPilotUser(tester)).toBe(false)
  })
  // The lookup must be keyed to the caller's OWN id: a fixed or missing filter would admit every active account once one is enrolled.
  it('an active account that is NOT enrolled is refused while another account is enrolled', async () => {
    expect(await isPilotUser(tester)).toBe(true)
    expect(await isPilotUser({ userId: 'u-other', isSuperAdmin: false, isActive: true })).toBe(false)
  })
  it('a deactivated tester gets nothing (and signed-out / missing access too) without a read', async () => {
    expect(await isPilotUser({ ...tester, isActive: false })).toBe(false)
    expect(await isPilotUser(null)).toBe(false)
    expect(lookup.calls).toBe(0)
  })
  it('fails CLOSED when the list read errors or the service-role client is missing', async () => {
    lookup.error = { message: 'boom' }
    expect(await isPilotUser(tester)).toBe(false)
    lookup.error = null; lookup.hasAdmin = false
    expect(await isPilotUser(tester)).toBe(false)
  })
})

describe('modeAllowsUser', () => {
  it("'on' admits everyone and 'off' nobody, even a tester, with no list read", async () => {
    expect(await modeAllowsUser('on', null)).toBe(true)
    expect(await modeAllowsUser('off', tester)).toBe(false)
    expect(lookup.calls).toBe(0)
  })
  it("'pilot' admits a tester, and reads the list only then", async () => {
    expect(await modeAllowsUser('pilot', tester)).toBe(true)
    expect(lookup.calls).toBe(1)
  })
})
