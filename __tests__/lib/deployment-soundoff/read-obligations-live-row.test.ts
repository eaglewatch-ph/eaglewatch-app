import { describe, it, expect, vi } from 'vitest'

// getArrivalObligations maps each AO to its ONE live deployment_soundoff (the
// unique index deployment_soundoffs_one_live_per_movement guarantees at most
// one). That row is what the admin page voids (explicitSoundoffId) and whose
// recorder + GPS it shows; a legacy-only confirmation has nothing to void.

const AO_BASE = {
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

const TABLES: Record<string, unknown[]> = {
  detachments: [{ id: 'det-1' }],
  guard_movement_reports: [
    { ...AO_BASE, id: 'ao-live' },
    { ...AO_BASE, id: 'ao-none' },
    { ...AO_BASE, id: 'ao-legacy', ao_sounded_off: true, ao_sounded_off_at: '2026-06-09T23:00:00Z' },
    { ...AO_BASE, id: 'ao-dar', guard_id: 'guard-2' },
    { ...AO_BASE, id: 'ao-legacy-wins', ao_sounded_off: true, ao_sounded_off_at: '2026-06-09T21:00:00Z' },
    { ...AO_BASE, id: 'ao-live-wins', ao_sounded_off: true, ao_sounded_off_at: '2026-06-09T23:00:00Z' },
    { ...AO_BASE, id: 'ao-tie', ao_sounded_off: true, ao_sounded_off_at: '2026-06-09T22:30:00Z' },
  ],
  app_settings: [],
  deployment_soundoffs: [
    {
      id: 'so-1',
      movement_id: 'ao-live',
      sounded_off_at: '2026-06-09T22:30:00Z',
      method: 'verified',
      recorded_by: 'sup-1',
      recorded_by_role: 'supervisor',
      latitude: 14.5,
      longitude: 121,
      photo_url: 'p.jpg',
    },
    {
      id: 'so-2',
      movement_id: 'ao-dar',
      sounded_off_at: '2026-06-09T22:30:00Z',
      method: 'relayed',
      recorded_by: 'sup-1',
      recorded_by_role: 'supervisor',
      latitude: 14.5,
      longitude: 121,
      photo_url: null,
    },
    { id: 'so-3', movement_id: 'ao-legacy-wins', sounded_off_at: '2026-06-09T22:30:00Z', method: 'verified',
      recorded_by: 'sup-1', recorded_by_role: 'supervisor', latitude: 14.5, longitude: 121, photo_url: 'q.jpg' },
    { id: 'so-4', movement_id: 'ao-live-wins', sounded_off_at: '2026-06-09T22:30:00Z', method: 'verified',
      recorded_by: 'sup-1', recorded_by_role: 'supervisor', latitude: 14.6, longitude: 121.1, photo_url: 'r.jpg' },
    { id: 'so-5', movement_id: 'ao-tie', sounded_off_at: '2026-06-09T22:30:00Z', method: 'verified',
      recorded_by: 'sup-1', recorded_by_role: 'supervisor', latitude: 14.7, longitude: 121.2, photo_url: 't.jpg' },
  ],
  // guard-2's DAR time-in beats its live sound-off, so DAR satisfies ao-dar.
  dar_entries: [
    { guard_id: 'guard-2', detachment_id: 'det-1', work_date: '2026-06-10', shift: 'DS', time_in: '2026-06-09T21:00:00Z' },
  ],
  guard_soundoffs: [],
  profiles: [{ id: 'sup-1', full_name: 'Sup One' }],
}

function builder(table: string) {
  const b: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'neq', 'in', 'is', 'not', 'or', 'gte', 'lte', 'order', 'range']) b[m] = () => b
  b.then = (resolve: (v: unknown) => void) => resolve({ data: TABLES[table] ?? [], error: null })
  return b
}

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: (t: string) => builder(t) }) }))
vi.mock('@/lib/deployment-soundoff/enabled', () => ({
  isArrivalSoundoffGloballyEnabled: () => true,
  arrivalSoundoffLaunchDate: () => '2026-01-01',
}))

import { getArrivalObligations } from '@/lib/deployment-soundoff/read'

describe('getArrivalObligations — the one live sound-off per AO', () => {
  it('an AO with a live sound-off is voidable by that row and attests its recorder + GPS', async () => {
    const { rows } = await getArrivalObligations({})
    const row = rows.find((r) => r.movementId === 'ao-live')!
    expect(row.status).toMatchObject({ state: 'confirmed', satisfiedBy: 'verified' })
    expect(row.explicitSoundoffId).toBe('so-1')
    expect(row.recordedByName).toBe('Sup One')
    expect(row.recordedByRole).toBe('supervisor')
    expect(row.verifiedLatitude).toBe(14.5)
  })

  it('an AO with no sound-off has nothing to void and no recorder', async () => {
    const { rows } = await getArrivalObligations({})
    const row = rows.find((r) => r.movementId === 'ao-none')!
    expect(row.status.state).not.toBe('confirmed')
    expect(row.explicitSoundoffId).toBeNull()
    expect(row.recordedByName).toBeNull()
  })

  it('an AO satisfied by DAR keeps its live sound-off voidable but attests no recorder or GPS', async () => {
    const { rows } = await getArrivalObligations({})
    const row = rows.find((r) => r.movementId === 'ao-dar')!
    expect(row.status).toMatchObject({ state: 'confirmed', satisfiedBy: 'dar' })
    expect(row.explicitSoundoffId).toBe('so-2')
    expect(row.recordedByName).toBeNull()
    expect(row.verifiedLatitude).toBeNull()
  })

  it('a legacy-only confirmation is relayed but has no deployment_soundoff to void', async () => {
    const { rows } = await getArrivalObligations({})
    const row = rows.find((r) => r.movementId === 'ao-legacy')!
    expect(row.status).toMatchObject({ state: 'confirmed', satisfiedBy: 'relayed' })
    expect(row.explicitSoundoffId).toBeNull()
    expect(row.recordedByName).toBeNull()
  })

  it('legacy earlier than live: live row stays voidable, but its recorder + GPS are NOT the attestation', async () => {
    const { rows } = await getArrivalObligations({})
    const row = rows.find((r) => r.movementId === 'ao-legacy-wins')!
    expect(row.status).toMatchObject({ state: 'confirmed', satisfiedBy: 'relayed' })
    expect(row.explicitSoundoffId).toBe('so-3')
    expect([row.recordedByName, row.recordedByRole, row.verifiedLatitude, row.verifiedLongitude, row.verifiedPhotoUrl])
      .toEqual([null, null, null, null, null])
  })

  it('live earlier than legacy: the live row attests', async () => {
    const { rows } = await getArrivalObligations({})
    const row = rows.find((r) => r.movementId === 'ao-live-wins')!
    expect(row.status).toMatchObject({ state: 'confirmed', satisfiedBy: 'verified' })
    expect(row.explicitSoundoffId).toBe('so-4')
    expect(row.recordedByName).toBe('Sup One')
    expect(row.verifiedPhotoUrl).toBe('r.jpg')
  })

  it('equal instants: the tie goes to live, which attests and stays voidable', async () => {
    const { rows } = await getArrivalObligations({})
    const row = rows.find((r) => r.movementId === 'ao-tie')!
    expect(row.status).toMatchObject({ state: 'confirmed', satisfiedBy: 'verified' })
    expect(row.explicitSoundoffId).toBe('so-5')
    expect(row.verifiedLatitude).toBe(14.7)
  })
})
