// lib/dashboard/__tests__/user-prefs.test.ts
import { describe, it, expect, vi, beforeEach } from 'vitest'

// Mock at top — must come before any import that uses it.
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
}))
vi.mock('@/lib/auth', () => ({
  requireAdmin: vi.fn().mockResolvedValue(undefined),
  getAuthUser: vi.fn().mockResolvedValue({ id: 'user-1', email: null }),
}))

import { getOrCreatePrefs, setSectionCollapsed, markInboxSeen } from '../user-prefs'
import { createClient } from '@/lib/supabase/server'

function mockSupabase(rows: any[] = [], opts: { upsertError?: { message: string } } = {}) {
  const upsert = vi.fn().mockResolvedValue({
    data: null,
    error: opts.upsertError ?? null,
  })
  const update = vi.fn().mockReturnValue({
    eq: vi.fn().mockResolvedValue({ data: null, error: null }),
  })
  const select = vi.fn().mockReturnValue({
    eq: vi.fn().mockReturnValue({
      maybeSingle: vi.fn().mockResolvedValue({ data: rows[0] ?? null, error: null }),
    }),
  })
  const from = vi.fn(() => ({ select, upsert, update }))
  const auth = {
    getUser: vi.fn().mockResolvedValue({
      data: { user: { id: 'user-1' } },
      error: null,
    }),
  }
  ;(createClient as ReturnType<typeof vi.fn>).mockResolvedValue({ from, auth } as any)
  return { from, select, upsert, update, auth }
}

describe('getOrCreatePrefs', () => {
  beforeEach(() => vi.clearAllMocks())

  it('creates a default row when none exists', async () => {
    const { upsert } = mockSupabase([])
    const prefs = await getOrCreatePrefs()
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({ user_id: 'user-1' }),
      expect.objectContaining({ onConflict: 'user_id' }),
    )
    expect(prefs.section_state).toEqual({})
  })

  it('returns the existing row when found', async () => {
    const row = {
      user_id: 'user-1',
      section_state: { deployment: 'collapsed' },
      inbox_last_seen_at: '2026-05-26T00:00:00Z',
      inbox_priority_filter: 'all',
      announcement_dismissed_id: null,
      pinned_cards: [],
      hidden_cards: [],
      updated_at: '2026-05-26T00:00:00Z',
    }
    mockSupabase([row])
    const prefs = await getOrCreatePrefs()
    expect(prefs.section_state).toEqual({ deployment: 'collapsed' })
  })

  it('throws when the upsert fails so callers do not silently lose the write', async () => {
    mockSupabase([], { upsertError: { message: 'permission denied' } })
    await expect(getOrCreatePrefs()).rejects.toThrow(/permission denied/)
  })
})

describe('setSectionCollapsed', () => {
  beforeEach(() => vi.clearAllMocks())

  it('updates section_state for the given key', async () => {
    const { update } = mockSupabase([{
      user_id: 'user-1',
      section_state: {},
      inbox_last_seen_at: null,
      inbox_priority_filter: 'all',
      announcement_dismissed_id: null,
      pinned_cards: [],
      hidden_cards: [],
      updated_at: '2026-05-26T00:00:00Z',
    }])
    await setSectionCollapsed('deployment', true)
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        section_state: { deployment: 'collapsed' },
      }),
    )
  })
})

describe('markInboxSeen', () => {
  beforeEach(() => vi.clearAllMocks())

  it('updates inbox_last_seen_at to now', async () => {
    // Seed a row so getOrCreatePrefs returns existing without taking the
    // upsert path; the subsequent UPDATE then targets a real row.
    const { update } = mockSupabase([{
      user_id: 'user-1',
      section_state: {},
      inbox_last_seen_at: null,
      inbox_priority_filter: 'all',
      announcement_dismissed_id: null,
      pinned_cards: [],
      hidden_cards: [],
      updated_at: '2026-05-26T00:00:00Z',
    }])
    await markInboxSeen()
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        inbox_last_seen_at: expect.any(String),
      }),
    )
  })
})
