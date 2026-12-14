import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

const h = vi.hoisted(() => ({ byTable: {} as Record<string, { data: unknown; error: unknown; status: number }> }))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      const chain: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'order', 'limit', 'in']) chain[m] = () => chain
      chain.then = (ok: (v: unknown) => unknown) => Promise.resolve(h.byTable[table]).then(ok)
      return chain
    },
  }),
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))

import SupervisorProfileAuditTimeline from '../SupervisorProfileAuditTimeline'

const row = (n: number, by: string | null = 'u1') => ({
  id: `a${n}`, op: 'update', changed_at: '2026-11-0' + ((n % 9) + 1) + 'T02:00:00Z', changed_by: by, changed_fields: ['license_type'],
})
const OK = (data: unknown) => ({ data, error: null, status: 200 })
const FAILED = { data: null, error: { code: 'XX000' }, status: 500 }

async function show() {
  render(await SupervisorProfileAuditTimeline({ employeeId: 'emp-1' }))
}

beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}) })
afterEach(() => { cleanup(); vi.restoreAllMocks() })

describe('supervisor profile edit history', () => {
  // Catches: a failed history read shown as "No edits recorded yet." (the history looks empty when it is only unreadable).
  it('a failed history read says it could not load, not "No edits recorded yet."', async () => {
    h.byTable = { supervisor_profile_audit: FAILED }
    await show()
    expect(screen.getByRole('alert').textContent).toContain("Couldn't load the edit history.")
    expect(screen.queryByText('No edits recorded yet.')).toBeNull()
  })

  it('an empty history with a good read is "No edits recorded yet."', async () => {
    h.byTable = { supervisor_profile_audit: OK([]) }
    await show()
    expect(screen.getByText('No edits recorded yet.')).toBeTruthy()
  })

  // Catches: a failed email read labelling every editor "system" (which says no person made the change).
  it('a failed email read shows "Unknown user", not "system"', async () => {
    h.byTable = { supervisor_profile_audit: OK([row(1)]), profiles: FAILED }
    await show()
    expect(screen.getByText('Unknown user')).toBeTruthy()
    expect(screen.queryByText('system')).toBeNull()
  })

  it('a good email read shows the editor, and a row with no editor is "system"', async () => {
    h.byTable = { supervisor_profile_audit: OK([row(1), row(2, null)]), profiles: OK([{ id: 'u1', email: 'editor@example.test' }]) }
    await show()
    expect(screen.getByText('editor@example.test')).toBeTruthy()
    expect(screen.getByText('system')).toBeTruthy()
  })

  // Catches: a long history cut at 10 with nothing saying so.
  it('more than 10 edits show 10 and say so', async () => {
    h.byTable = { supervisor_profile_audit: OK(Array.from({ length: 11 }, (_, i) => row(i + 1))), profiles: OK([{ id: 'u1', email: 'editor@example.test' }]) }
    await show()
    expect(screen.getAllByText('editor@example.test')).toHaveLength(10)
    expect(screen.getByText('Showing the latest 10 edits.')).toBeTruthy()
  })

  it('10 edits or fewer show no cap line', async () => {
    h.byTable = { supervisor_profile_audit: OK(Array.from({ length: 10 }, (_, i) => row(i + 1))), profiles: OK([{ id: 'u1', email: 'editor@example.test' }]) }
    await show()
    expect(screen.queryByText(/Showing the latest/)).toBeNull()
  })
})
