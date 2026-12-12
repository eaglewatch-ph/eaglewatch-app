import { describe, it, expect, vi } from 'vitest'

// resolveAudience now verifies every non-role recipient against
// profiles.status = 'active' (Codex review 2026-09-11, finding 2): a contextual
// id used to be added raw, so a deactivated assignee kept receiving email about
// records RLS would refuse to show them. That makes this an impure function on
// every path, where the contextual-only path used to touch no DB at all — hence
// the mock. ACTIVE_IDS = null means "every id asked about is active", which
// reproduces the pre-fix behaviour and keeps the parity assertions below about
// the id MAPPING, which is what they exist to pin.
let ACTIVE_IDS: string[] | null = null
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({
          in: (_col: string, ids: string[]) => Promise.resolve({
            data: (ACTIVE_IDS ?? ids).filter((id) => ids.includes(id)).map((id) => ({ id })),
            error: null,
          }),
        }),
      }),
    }),
  }),
}))
import { resolveAudience } from '@/lib/notifications/resolve-audience'
import type { AudiencePlan } from '@/lib/notifications/audience'

const basePlan: AudiencePlan = {
  roles: [], adminClassifications: [], managerClassifications: [],
  specificUserIds: [], contextual: [], externalEmails: [], retain: false,
}

describe('resolveAudience assignee target', () => {
  it('resolves assignee from ctx.assigneeUserId', async () => {
    const ids = await resolveAudience({ ...basePlan, contextual: ['assignee'] }, { assigneeUserId: 'u-1' })
    expect(ids).toEqual(['u-1'])
  })
  it('resolves nobody when ctx has no assignee', async () => {
    const ids = await resolveAudience({ ...basePlan, contextual: ['assignee'] }, {})
    expect(ids).toEqual([])
  })
})
