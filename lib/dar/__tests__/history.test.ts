import { describe, it, expect, vi } from 'vitest'

// history.ts reuses deriveStatus from the dashboard loader, whose module also
// imports the server Supabase client — stub it; nothing here touches it.
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))

import { summarizeDarHistory, type DarHistoryEntry } from '../history'

const row = (over: Partial<DarHistoryEntry>): DarHistoryEntry => ({
  work_date: '2026-10-06', shift: 'day', draft_or_submitted: 'draft', signed_at: null, is_late: false, ...over,
})

describe('summarizeDarHistory', () => {
  it('returns one row per day, newest first, including days with nothing filed', () => {
    const days = summarizeDarHistory([], '2026-10-06', 3)
    expect(days.map((d) => d.date)).toEqual(['2026-10-06', '2026-10-05', '2026-10-04'])
    expect(days.every((d) => d.status === 'not_started' && d.entries === 0)).toBe(true)
  })

  it('a day with any submitted or amended row is submitted; drafts alone stay draft', () => {
    const days = summarizeDarHistory([
      row({ work_date: '2026-10-06', draft_or_submitted: 'draft' }),
      row({ work_date: '2026-10-06', draft_or_submitted: 'submitted', shift: 'night' }),
      row({ work_date: '2026-10-05', draft_or_submitted: 'amended' }),
      row({ work_date: '2026-10-04', draft_or_submitted: 'draft' }),
    ], '2026-10-06', 3)
    expect(days.map((d) => d.status)).toEqual(['submitted', 'submitted', 'draft'])
  })

  it('counts entries and late rows, and lists the shifts filed', () => {
    const [today] = summarizeDarHistory([
      row({ shift: 'night', is_late: true }),
      row({ shift: 'DAY' }),
      row({ shift: 'day', is_late: true }),
    ], '2026-10-06', 1)
    expect(today).toMatchObject({ entries: 3, late: 2, shifts: ['day', 'night'] })
  })

  it('ignores rows outside the window', () => {
    const days = summarizeDarHistory([row({ work_date: '2026-09-01', draft_or_submitted: 'submitted' })], '2026-10-06', 2)
    expect(days.every((d) => d.entries === 0)).toBe(true)
  })
})
