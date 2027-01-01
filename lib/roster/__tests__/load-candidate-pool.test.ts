import { describe, it, expect, vi, beforeEach } from 'vitest'

// The real loaders over a fake database: a read named by `db.lost` answers an error. With nothing else set, the
// employees list is empty and only the saved fit weights cannot be read.
const db = vi.hoisted(() => ({ lost: 'app_settings.key', employees: [] as Record<string, unknown>[] }))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      let filter = ''
      let single = false
      const rows: Record<string, unknown[]> = { detachments: [{ id: 'det-2', client_id: 'client-2' }] }
      const reply = () => {
        if (db.lost === `${table}.${filter}`) return { data: null, error: { message: 'connection reset' } }
        const data = rows[table] ?? []
        return { data: single ? (data[0] ?? null) : data, error: null }
      }
      const filterBy = (col: string) => { filter ||= col; return q }
      const q: Record<string, unknown> = {
        select: () => q, eq: filterBy, in: filterBy, is: () => q, not: () => q, order: () => q,
        range: () => q,
        maybeSingle: () => { single = true; return q },
        then: (ok: (v: unknown) => unknown, fail: (e: unknown) => unknown) => Promise.resolve(reply()).then(ok, fail),
      }
      return q
    },
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => {
    const q = { select: () => q, in: () => q, order: () => q, range: async () => ({ data: db.employees, error: null }) }
    return { from: () => q }
  },
}))
vi.mock('@/lib/detachments/coverage', () => ({ getCoverageForDetachments: async () => new Map(), coverageFiguresOf: () => ({}) }))
vi.mock('@/lib/fit/data', async (original) => ({
  ...(await original<typeof import('@/lib/fit/data')>()),
  loadGuardSignalsBatch: async () => new Map(),
}))

import { loadCandidatePool, loadRosterTarget } from '../data'
import type { RosterTarget } from '../types'

const TARGET = {
  detachmentId: 'det-1', name: 'Mall Detachment', clientName: null, city: null, address: null,
  lat: null, lng: null, criteria: {}, hasCriteria: false,
  need: { need: 0, regularGap: 0, relieverGap: 0, source: 'none' },
  poolMemberIds: ['det-1'], poolMainName: null,
} as unknown as RosterTarget

describe('loadCandidatePool', () => {
  beforeEach(() => { db.lost = 'app_settings.key'; db.employees = [] })

  // Catches: the Roster Builder quietly ranking with the built-in weights when the saved ones cannot be read.
  it('returns no ranked plan when the saved fit weights cannot be read', async () => {
    await expect(loadCandidatePool(TARGET, { transferMode: 'surplus' })).rejects.toThrow('getFitWeights')
  })

  // Catches: a transfer guard shown without the over-qualified mark because their own site, its client or their
  // criteria did not load, or a guard who is out ranked without their expected return date.
  it.each(['detachments.id', 'screening_criteria.detachment_id', 'screening_criteria.client_id', 'guard_movement_reports.guard_id'])(
    'returns no ranked plan when the %s read is lost',
    async (lost) => {
      db.lost = lost
      db.employees = [{ id: 'g-1', full_name: 'Test Guard', status: 'on_duty', detachment_id: 'det-2', detachments: { name: 'Depot Detachment' } }]
      await expect(loadCandidatePool(TARGET, { transferMode: 'any' })).rejects.toThrow('connection reset')
    },
  )
})

describe('loadRosterTarget', () => {
  // Catches: a lost read ranking guards as if the site had no age / height / schooling limits, or a lost
  // detachment read telling the admin the site does not exist.
  it.each(['detachments.id', 'screening_criteria.detachment_id', 'screening_criteria.client_id'])(
    'rejects when the %s read is lost',
    async (lost) => {
      db.lost = lost
      await expect(loadRosterTarget('det-2')).rejects.toThrow('connection reset')
    },
  )
})
