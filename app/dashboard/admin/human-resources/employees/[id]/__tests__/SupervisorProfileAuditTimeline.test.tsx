import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

const h = vi.hoisted(() => ({ byTable: {} as Record<string, { data: unknown; error: unknown; status: number }> }))

vi.mock('@/lib/supabase/server', () => ({ createClient: async () => fakeClient() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => fakeClient() }))
function fakeClient() {
  return {
    from: (table: string) => {
      const chain: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'order', 'limit', 'in']) chain[m] = () => chain
      chain.then = (ok: (v: unknown) => unknown) => Promise.resolve(h.byTable[table]).then(ok)
      return chain
    },
  }
}
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))

import SupervisorProfileAuditTimeline from '../SupervisorProfileAuditTimeline'

const row = (n: number, by: string | null = 'u1', op: 'insert' | 'update' | 'delete' = 'update', changed_fields: string[] | null = ['license_type']) => ({
  id: `a${n}`, op, changed_at: '2026-11-0' + ((n % 9) + 1) + 'T02:00:00Z', changed_by: by, changed_fields,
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

  // Catches: a person's edit labelled "system" (no person made it) because their profile row is missing or has no email.
  it('an editor with no profile row or no email is "Unknown user", not "system"', async () => {
    h.byTable = {
      supervisor_profile_audit: OK([row(1, 'u1'), row(2, 'u2'), row(3, null)]),
      profiles: OK([{ id: 'u2', email: null }]),
    }
    await show()
    expect(screen.getAllByText('Unknown user')).toHaveLength(2)
    expect(screen.getAllByText('system')).toHaveLength(1)
  })

  // Catches: a long history cut with nothing saying so.
  it('more than 10 edits show 10 and say older ones may be missing', async () => {
    h.byTable = { supervisor_profile_audit: OK(Array.from({ length: 11 }, (_, i) => row(i + 1))), profiles: OK([{ id: 'u1', email: 'editor@example.test' }]) }
    await show()
    expect(screen.getAllByText('editor@example.test')).toHaveLength(10)
    expect(screen.getByText(/Older edits may not be listed/)).toBeTruthy()
  })

  // Catches: the summary count / cap line stating a number of edits that is not what is on screen when hidden
  // rows (allowance-only edits, creation rows) take part of the fetched window.
  it('hidden rows in the window never make the count claim more than is shown', async () => {
    const hidden = (n: number) => ({ ...row(n), changed_fields: ['allowance_current'] })
    const rows = [hidden(1), hidden(2), ...Array.from({ length: 9 }, (_, i) => row(i + 3))]
    h.byTable = { supervisor_profile_audit: OK(rows), profiles: OK([{ id: 'u1', email: 'editor@example.test' }]) }
    await show()
    expect(screen.getAllByText('editor@example.test')).toHaveLength(8)
    expect(document.querySelector('summary')!.textContent).toContain('(8)')
    expect(document.body.textContent).not.toMatch(/\b10 edits/)
    expect(document.body.textContent).not.toContain('(8+)')
  })

  // Catches: creation / deletion rows (written with no changed_fields) hidden by the dropped-allowance filter, so the history
  // reads "No edits recorded yet." for a profile that was just created.
  it('an insert row with no changed fields shows "Created profile"', async () => {
    h.byTable = { supervisor_profile_audit: OK([row(1, 'u1', 'insert', null)]), profiles: OK([{ id: 'u1', email: 'editor@example.test' }]) }
    await show()
    expect(screen.getByText('Created profile')).toBeTruthy()
    expect(screen.queryByText('No edits recorded yet.')).toBeNull()
  })

  it('a delete row with no changed fields shows "Deleted profile"', async () => {
    h.byTable = { supervisor_profile_audit: OK([row(1, 'u1', 'delete', [])]), profiles: OK([{ id: 'u1', email: 'editor@example.test' }]) }
    await show()
    expect(screen.getByText('Deleted profile')).toBeTruthy()
  })

  it('an update row whose fields are all dropped allowance fields stays hidden', async () => {
    h.byTable = { supervisor_profile_audit: OK([row(1, 'u1', 'update', ['allowance_current'])]) }
    await show()
    expect(screen.getByText('No edits recorded yet.')).toBeTruthy()
  })

  it('10 edits or fewer show no cap line', async () => {
    h.byTable = { supervisor_profile_audit: OK(Array.from({ length: 10 }, (_, i) => row(i + 1))), profiles: OK([{ id: 'u1', email: 'editor@example.test' }]) }
    await show()
    expect(screen.queryByText(/Older edits may not be listed/)).toBeNull()
  })
})
