import { describe, it, expect, vi, beforeEach } from 'vitest'

// PostgREST answers at most 1,000 rows per read. Live, a 50-guard chunk of daily "start"
// sound-offs runs to ~4,300 rows, so an unpaged proof read drops the tail: a guard who did
// arrive then shows Overdue on the Monitor. The fake below caps every read at 1,000 rows the
// way PostgREST does and honours `.range()`, so only a paged read sees the later rows. The
// real chunked-in helpers are used on purpose (this file does not mock them).

const AO = {
  guard_id: 'guard-1',
  detachment_id: 'det-1',
  effective_date: '2026-06-10',
  reviewed_at: '2026-06-09T00:00:00Z',
  ao_shift: 'DS',
  shift: null,
  ao_sounded_off: false,
  ao_sounded_off_at: null,
  arrival_overdue_notified_at: null,
  arrival_reminder_sent_at: null,
  arrival_escalated_notified_at: null,
  arrival_escalation_supervisor_at: null,
  guard: { full_name: 'Guard One', guard_code: 'G1', user_id: null },
  detachment: {
    name: 'Det One',
    duty_ds_start: '06:00',
    duty_ns_start: '18:00',
    is_arrival_soundoff_enabled: true,
    arrival_grace_minutes: null,
    arrival_reminder_minutes: null,
    arrival_escalation_tier1_minutes: null,
    arrival_escalation_tier2_minutes: null,
  },
}

const m = vi.hoisted(() => ({
  tables: {} as Record<string, unknown[]>,
  failTable: null as string | null,
  // Answers { data: null, error: null, status: 0 }: a network failure supabase-js resolves without an error object.
  statusZeroTable: null as string | null,
}))

function builder(table: string) {
  let range: [number, number] | null = null
  const b: Record<string, unknown> = {}
  for (const k of ['select', 'eq', 'neq', 'in', 'is', 'not', 'or', 'gte', 'lte', 'order']) b[k] = () => b
  b.range = (from: number, to: number) => { range = [from, to]; return b }
  b.then = (resolve: (v: unknown) => void) => {
    if (m.failTable === table) return resolve({ data: null, error: { message: 'boom' }, status: 500 })
    if (m.statusZeroTable === table) return resolve({ data: null, error: null, status: 0 })
    const all = m.tables[table] ?? []
    const [from, to] = range ?? [0, 999]
    return resolve({ data: all.slice(from, Math.min(to, from + 999) + 1), error: null, status: 200 })
  }
  return b
}

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: (t: string) => builder(t) }) }))
vi.mock('@/lib/deployment-soundoff/enabled', () => ({
  isArrivalSoundoffGloballyEnabled: () => true,
  arrivalSoundoffLaunchDate: () => '2026-01-01',
}))

import { getArrivalObligations } from '@/lib/deployment-soundoff/read'
import { getOpenArrivalOverlay } from '@/lib/deployment-soundoff/overlay'

describe('getArrivalObligations: reads that run past 1,000 rows', () => {
  beforeEach(() => {
    m.failTable = null
    m.statusZeroTable = null
    m.tables = {
      detachments: [{ id: 'det-1' }],
      guard_movement_reports: [{ ...AO, id: 'ao-1' }],
      app_settings: [],
      deployment_soundoffs: [],
      dar_entries: [],
      guard_soundoffs: [],
      profiles: [],
    }
  })

  it('an arrival proof past the 1,000th row still counts: the arrived guard is not Overdue', async () => {
    const filler = Array.from({ length: 1200 }, (_, i) => ({
      guard_id: 'guard-other', detachment_id: 'det-1', shift: 'DS', submitted_at: `2026-06-11T0${i % 9}:00:00Z`,
    }))
    m.tables.guard_soundoffs = [
      ...filler,
      { guard_id: 'guard-1', detachment_id: 'det-1', shift: 'DS', submitted_at: '2026-06-10T06:05:00Z' },
    ]
    const { rows } = await getArrivalObligations({})
    expect(rows[0].status.state).toBe('confirmed')
  })

  it('more than 1,000 assignment orders in one detachment chunk are all listed', async () => {
    m.tables.guard_movement_reports = Array.from({ length: 1100 }, (_, i) => ({ ...AO, id: `ao-${i}` }))
    const { total } = await getArrivalObligations({})
    expect(total).toBe(1100)
  })

  it('a failed proof read throws instead of showing the guard as Overdue', async () => {
    m.failTable = 'guard_soundoffs'
    await expect(getArrivalObligations({})).rejects.toThrow()
  })

  it('a failed enabled-detachment read throws instead of an empty "nothing due" list', async () => {
    m.failTable = 'detachments'
    await expect(getArrivalObligations({})).rejects.toThrow()
  })

  it('an error-less status 0 reply for the enabled detachments throws instead of zero tiles', async () => {
    m.statusZeroTable = 'detachments'
    await expect(getArrivalObligations({})).rejects.toThrow()
  })

  it('an error-less status 0 reply for the settings throws instead of default grace windows', async () => {
    m.statusZeroTable = 'app_settings'
    await expect(getArrivalObligations({})).rejects.toThrow()
  })

  it("a guard's own more than 1,000 assignment orders are all listed", async () => {
    m.tables.guard_movement_reports = Array.from({ length: 1100 }, (_, i) => ({ ...AO, id: `ao-${i}` }))
    const { total } = await getArrivalObligations({ guardId: 'guard-1' })
    expect(total).toBe(1100)
  })
})

// The reader now throws on a failed read, but the arrival chip on the HR employees list, HR profile, Guard Movement and the
// discipline tab is only advisory: it must show no chip, never take the page down.
describe('getOpenArrivalOverlay: a failed read', () => {
  beforeEach(() => {
    m.tables = { detachments: [{ id: 'det-1' }], guard_movement_reports: [{ ...AO, id: 'ao-1' }] }
    m.failTable = null
    m.statusZeroTable = null
  })

  it('a failed proof read makes the HR employees list crash instead of showing no chip', async () => {
    m.failTable = 'guard_soundoffs'
    const overlay = await getOpenArrivalOverlay(['guard-1'])
    expect(overlay.size).toBe(0)
  })
})
