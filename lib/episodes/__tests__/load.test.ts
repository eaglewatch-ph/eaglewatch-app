import { describe, it, expect, vi, beforeEach } from 'vitest'

// loadEmployeeEpisodes must report a read that failed (a returned error, or a reply that never reached the server) as null, so
// the profile shows "couldn't load" instead of "no employment history". Dropping the readFailed checks would show an empty
// timeline to HR for a person whose history simply did not load.
type Reply = { data: unknown; error: unknown; status: number }
const state = vi.hoisted(() => ({
  // One reply per call, per table, in call order (employees is read twice).
  byTable: {} as Record<string, Reply[]>,
}))

vi.mock('server-only', () => ({}))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: vi.fn(async () => ({})),
  canViewSection: vi.fn(() => true),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: (table: string) => {
      const reply = state.byTable[table]?.shift()
      const chain: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'in']) chain[m] = () => chain
      chain.maybeSingle = () => Promise.resolve(reply)
      chain.then = (ok: (v: unknown) => unknown) => Promise.resolve(reply).then(ok)
      return chain
    },
  })),
}))

import { loadEmployeeEpisodes } from '../load'

const OK = (data: unknown): Reply => ({ data, error: null, status: 200 })
const NETWORK_LOSS: Reply = { data: null, error: null, status: 0 }
const SIBLING = { id: 'e1', full_name: 'Test Guard', detachment_id: null, position: null }

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('loadEmployeeEpisodes read failures', () => {
  it('returns null when the episodes read returns an error', async () => {
    state.byTable = {
      employees: [OK({ person_group_id: 'pg1' }), OK([SIBLING])],
      employee_employment_episodes: [{ data: null, error: new Error('boom'), status: 500 }],
    }
    await expect(loadEmployeeEpisodes('e1')).resolves.toBeNull()
  })

  it('returns null when the siblings read never reached the server (status 0, no error)', async () => {
    state.byTable = {
      employees: [OK({ person_group_id: 'pg1' }), NETWORK_LOSS],
      employee_employment_episodes: [OK([])],
    }
    await expect(loadEmployeeEpisodes('e1')).resolves.toBeNull()
  })

  it('returns null when the person_group_id read fails', async () => {
    state.byTable = {
      employees: [{ data: null, error: new Error('boom'), status: 500 }, OK([SIBLING])],
      employee_employment_episodes: [OK([])],
    }
    await expect(loadEmployeeEpisodes('e1')).resolves.toBeNull()
  })

  it('an empty history read with status 200 is a legitimate empty list', async () => {
    state.byTable = {
      employees: [OK({ person_group_id: 'pg1' }), OK([SIBLING])],
      employee_employment_episodes: [OK([])],
    }
    await expect(loadEmployeeEpisodes('e1')).resolves.toEqual([])
  })
})
