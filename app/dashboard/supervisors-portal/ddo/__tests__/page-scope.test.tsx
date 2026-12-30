// The DDO list keeps its own site filter and page number, so a new header pick has to remount it.
import { describe, expect, it, vi } from 'vitest'

const access = {
  isAdmin: false, isSupervisor: true, userId: 'u1', detachmentIds: ['dA', 'dB'], supervisors: [],
  detachments: [
    { id: 'dA', name: 'A', status: 'active', clientId: null, clientName: null },
    { id: 'dB', name: 'B', status: 'active', clientId: null, clientName: null },
  ],
}
vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdminPage: async () => access }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/supabase/chunked-in', () => ({ selectInChunks: async () => [] }))
vi.mock('../SupervisorDdoList', () => ({ default: () => null }))

import Page from '../page'

const listKey = async (det: string) => ((await Page({ searchParams: Promise.resolve({ det }) })) as React.ReactElement).key

describe('DDO page follows the header pick', () => {
  // Failure caught: the list still filtered by the previous site after a pick, showing no records.
  it('remounts the list when the picked site changes, and only then', async () => {
    expect(await listKey('dA')).not.toBe(await listKey('dB'))
    expect(await listKey('dA')).toBe(await listKey('dA'))
  })
})
