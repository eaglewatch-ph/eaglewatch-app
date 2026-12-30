// A manual pin may overwrite an exact one: the old pin must reach the site's field history (or stay in place), a
// write over a pin changed in between must not land, and a caller without clients edit must write nothing.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  gate: vi.fn(),
  audit: vi.fn(),
  before: {} as Record<string, unknown>,
  results: [] as { data: { id: string }[]; error: null }[],
  updates: [] as { values: unknown; where: [string, string, unknown][] }[],
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: (...a: unknown[]) => h.gate(...a) }))
vi.mock('@/lib/audit-log', async (original) => ({
  ...(await original<typeof import('@/lib/audit-log')>()),
  logAuditEventChecked: (...a: unknown[]) => h.audit(...a),
}))
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => true,
  createAdminClient: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({ maybeSingle: async () => ({ data: h.before, error: null }) }),
      }),
      update: (values: unknown) => {
        const where: [string, string, unknown][] = []
        h.updates.push({ values, where })
        const result = h.results.shift() ?? { data: [{ id: 'written' }], error: null }
        const chain = {
          eq: (column: string, value: unknown) => { where.push(['eq', column, value]); return chain },
          gte: (column: string, value: unknown) => { where.push(['gte', column, value]); return chain },
          lte: (column: string, value: unknown) => { where.push(['lte', column, value]); return chain },
          is: (column: string, value: unknown) => { where.push(['is', column, value]); return chain },
          select: async () => result,
        }
        return chain
      },
    }),
  }),
}))

import { setDetachmentLocationFromMapsLink } from '../geocode-actions'

const ID = '11111111-1111-4111-8111-111111111111'
const OLD = {
  latitude: 14.5, longitude: 121, geocode_source: 'places', geocode_precision: 'rooftop',
  geocoded_at: '2026-01-02T00:00:00+00:00', geocode_stale: true, geocode_query: 'Alpha Mall',
}
const near = (column: string, value: number) => [['gte', column, value - 1e-9], ['lte', column, value + 1e-9]]
const NEW_PIN_HELD = [
  ['eq', 'id', ID], ...near('latitude', 14.6), ...near('longitude', 121.1),
  ['eq', 'geocode_source', 'manual'], ['eq', 'geocode_precision', 'manual'],
]
// The put-back also names this save's own write time, so a later save of the same pin is left alone.
const newPinStillHeld = () => [...NEW_PIN_HELD, ['eq', 'geocoded_at', (h.updates[0].values as { geocoded_at: string }).geocoded_at]]
const NO_ROW = { data: [], error: null }

beforeEach(() => {
  vi.clearAllMocks()
  h.gate.mockResolvedValue({ ok: true, access: { userId: 'u1' } })
  h.audit.mockResolvedValue(true)
  h.before = { ...OLD }
  h.results = []
  h.updates = []
})

describe('manual pin write', () => {
  it('records the old pin and the new one when it overwrites an exact pin', async () => {
    expect(await setDetachmentLocationFromMapsLink(ID, '14.6, 121.1')).toEqual({ ok: true, precision: 'manual' })
    expect(h.audit).toHaveBeenCalledWith({
      action: 'detachment.data_remediation',
      resourceType: 'detachment',
      resourceId: ID,
      metadata: {
        fields: ['latitude', 'longitude', 'geocode_source', 'geocode_precision'],
        changes: [
          { field: 'latitude', before: 14.5, after: 14.6 },
          { field: 'longitude', before: 121, after: 121.1 },
          { field: 'geocode_source', before: 'places', after: 'manual' },
          { field: 'geocode_precision', before: 'rooftop', after: 'manual' },
        ],
      },
    })
  })

  it('does not save over a pin that changed after it was read, and writes no history', async () => {
    h.results = [NO_ROW]
    expect(await setDetachmentLocationFromMapsLink(ID, '14.6, 121.1')).toEqual({
      error: "This site's pin was just changed by someone else. Reload the page and check it before saving.",
    })
    expect(h.updates[0].where).toEqual([
      ['eq', 'id', ID], ...near('latitude', 14.5), ...near('longitude', 121),
      ['eq', 'geocode_source', 'places'], ['eq', 'geocode_precision', 'rooftop'],
    ])
    expect(h.audit).not.toHaveBeenCalled()
  })

  it('still matches a stored pin that has more digits than the read returns', async () => {
    const stored = 14.123456789012345
    h.before = { ...OLD, latitude: Number(stored.toPrecision(15)) }
    expect(h.before.latitude).not.toBe(stored)
    await setDetachmentLocationFromMapsLink(ID, '14.6, 121.1')
    const [, low, high] = h.updates[0].where
    expect([low[0], high[0]]).toEqual(['gte', 'lte'])
    expect(stored).toBeGreaterThanOrEqual(low[2] as number)
    expect(stored).toBeLessThanOrEqual(high[2] as number)
  })

  it('puts the old pin back when its history cannot be written', async () => {
    h.before = {
      latitude: null, longitude: null, geocode_source: null, geocode_precision: null,
      geocoded_at: null, geocode_stale: false, geocode_query: null,
    }
    h.audit.mockResolvedValue(false)
    expect(await setDetachmentLocationFromMapsLink(ID, '14.6, 121.1')).toEqual({ error: "Couldn't save the pin — try again." })
    // A missing value is matched with IS NULL: `= null` would match no row.
    expect(h.updates[0].where).toEqual([
      ['eq', 'id', ID], ['is', 'latitude', null], ['is', 'longitude', null],
      ['is', 'geocode_source', null], ['is', 'geocode_precision', null],
    ])
    expect(h.updates[1]).toEqual({ values: h.before, where: newPinStillHeld() })
  })

  it('gives the previous coordinates when the history and the restore both fail', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.audit.mockResolvedValue(false)
    h.results = [{ data: [{ id: ID }], error: null }, NO_ROW]
    expect(await setDetachmentLocationFromMapsLink(ID, '14.6, 121.1')).toEqual({
      error: 'The new pin was saved but its history was not. The previous pin was 14.5, 121 — note it down.',
    })
    expect(h.updates[1]).toEqual({ values: OLD, where: newPinStillHeld() })
    expect(log).toHaveBeenCalledWith('[geocode] pin saved without history, old pin not restored', { id: ID })
    log.mockRestore()
  })

  it('refuses a caller without clients edit and writes nothing', async () => {
    h.gate.mockResolvedValue({ ok: false, error: 'No permission.' })
    expect(await setDetachmentLocationFromMapsLink(ID, '14.6, 121.1')).toEqual({ error: 'No permission.' })
    expect(h.updates).toEqual([])
    expect(h.audit).not.toHaveBeenCalled()
  })
})
