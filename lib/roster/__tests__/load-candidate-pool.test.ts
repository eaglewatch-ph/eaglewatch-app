import { describe, it, expect, vi } from 'vitest'

// The real loadCandidatePool over an empty employees list: only the saved fit weights cannot be read.
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({
      select: () => ({
        eq: () => ({ maybeSingle: async () => ({ data: null, error: { message: 'connection reset' } }) }),
      }),
    }),
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => {
    const q = { select: () => q, in: () => q, order: () => q, range: async () => ({ data: [], error: null }) }
    return { from: () => q }
  },
}))

import { loadCandidatePool } from '../data'
import type { RosterTarget } from '../types'

const TARGET = {
  detachmentId: 'det-1', name: 'Mall Detachment', clientName: null, city: null, address: null,
  lat: null, lng: null, criteria: {}, hasCriteria: false,
  need: { need: 0, regularGap: 0, relieverGap: 0, source: 'none' },
  poolMemberIds: ['det-1'], poolMainName: null,
} as unknown as RosterTarget

describe('loadCandidatePool', () => {
  // Catches: the Roster Builder quietly ranking with the built-in weights when the saved ones cannot be read.
  it('returns no ranked plan when the saved fit weights cannot be read', async () => {
    await expect(loadCandidatePool(TARGET, { transferMode: 'surplus' })).rejects.toThrow('getFitWeights')
  })
})
