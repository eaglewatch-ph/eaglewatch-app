import { describe, it, expect, vi, beforeEach } from 'vitest'

// The detachment health card's compliance cell: a failed settings read used to fall back to the default thresholds and show
// the resulting missed % / chronic count as real. It must throw (DetachmentHealthCard catches and shows no cell), like the
// detachment read next to it.

const m = vi.hoisted(() => ({ settings: { data: [] as unknown, error: null as { message: string } | null, status: 200 } }))

vi.mock('@/lib/deployment-soundoff/enabled', () => ({ isArrivalSoundoffGloballyEnabled: () => true }))
vi.mock('@/lib/deployment-soundoff/read', () => ({ getArrivalObligations: async () => ({ rows: [], total: 0 }) }))
vi.mock('@/lib/deployment-soundoff/escalations', () => ({ getClaimedMovementIds: async () => new Set<string>() }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-12-11' }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => table === 'detachments'
      ? { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { is_arrival_soundoff_enabled: true }, error: null }) }) }) }
      : { select: () => ({ in: async () => m.settings }) },
  }),
}))

import { getArrivalComplianceCellForDetachment } from '@/lib/deployment-soundoff/compliance'

describe('getArrivalComplianceCellForDetachment settings read', () => {
  beforeEach(() => { m.settings = { data: [], error: null, status: 200 } })

  it('throws when the settings read fails, instead of using default thresholds', async () => {
    m.settings = { data: null, error: { message: 'boom' }, status: 500 }
    await expect(getArrivalComplianceCellForDetachment('d1')).rejects.toThrow(/settings/)
  })

  // supabase-js can resolve a dropped connection as { data: null, error: null, status: 0 }: not a successful empty read.
  it('throws when the request never reached the server (status 0, no error)', async () => {
    m.settings = { data: null, error: null, status: 0 }
    await expect(getArrivalComplianceCellForDetachment('d1')).rejects.toThrow(/settings/)
  })

  it('returns the cell when the settings read works', async () => {
    await expect(getArrivalComplianceCellForDetachment('d1')).resolves.toEqual({ missedPct: 0, chronicGuardCount: 0 })
  })
})
