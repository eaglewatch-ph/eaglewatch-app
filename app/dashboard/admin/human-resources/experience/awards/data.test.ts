import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

// Only the facts feed is stubbed: the loader reads facts + detachment names + today from it.
vi.mock('@/lib/experience/load', () => ({
  loadExperienceData: async () => ({ today: '2026-10-06', facts: [], detNames: new Map<string, string>() }),
}))

import { loadAwardsWorklist } from './data'

type Reply = { data: unknown[] | null; error: { message: string } | null }

// A chainable stand-in for the Supabase builder: every method returns the builder, awaiting it
// resolves the table's reply (the same reply on every page, which is short, so paging stops).
function fakeAdmin(replies: Record<string, Reply>) {
  const from = (table: string) => {
    const reply = replies[table] ?? { data: [], error: null }
    const builder: Record<string, unknown> = {}
    for (const m of ['select', 'gte', 'in', 'order', 'range']) builder[m] = () => builder
    builder.then = (ok: (r: Reply) => unknown, no: (e: unknown) => unknown) => Promise.resolve(reply).then(ok, no)
    return builder
  }
  return { from } as unknown as SupabaseClient
}

const skippedAward = {
  id: 'award-1',
  employee_id: 'emp-1',
  milestone_years: 5,
  anniversary_date: '2026-09-10',
  status: 'skipped',
  prepared_at: null,
  prepared_by: null,
  prepared_note: null,
  awarded_at: null,
  awarded_by: null,
  awarded_note: null,
  skipped_at: '2026-09-11T01:00:00Z',
  skipped_by: 'user-1',
  skipped_note: 'Left before the ceremony',
}

describe('loadAwardsWorklist name reads', () => {
  // A failed employees read used to come back as an empty list, so every guard on the worklist printed as "Unknown".
  it('rejects when the guard-name read errors, instead of listing "Unknown" guards', async () => {
    const admin = fakeAdmin({
      experience_milestone_awards: { data: [skippedAward], error: null },
      employees: { data: null, error: { message: 'connection reset' } },
    })
    await expect(loadAwardsWorklist(admin)).rejects.toThrow()
  })

  it('rejects when the actor-name read errors, instead of dropping the "by" name on a stamp', async () => {
    const admin = fakeAdmin({
      experience_milestone_awards: { data: [skippedAward], error: null },
      employees: { data: [{ id: 'emp-1', full_name: 'Guard One', guard_code: 'G1', detachment_id: null }], error: null },
      profiles: { data: null, error: { message: 'connection reset' } },
    })
    await expect(loadAwardsWorklist(admin)).rejects.toThrow()
  })

  it('still resolves names when both reads succeed', async () => {
    const admin = fakeAdmin({
      experience_milestone_awards: { data: [skippedAward], error: null },
      employees: { data: [{ id: 'emp-1', full_name: 'Guard One', guard_code: 'G1', detachment_id: null }], error: null },
      profiles: { data: [{ id: 'user-1', full_name: 'Admin One' }], error: null },
    })
    const { rows } = await loadAwardsWorklist(admin)
    expect(rows).toHaveLength(1)
    expect(rows[0].name).toBe('Guard One')
    expect(rows[0].skipped?.by).toBe('Admin One')
  })
})
