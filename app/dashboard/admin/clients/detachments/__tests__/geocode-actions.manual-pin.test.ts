// A manual pin may overwrite an exact one: the old pin must reach the site's field history, a write that
// matched nothing must not read as saved, and a caller without clients edit must write nothing.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  gate: vi.fn(),
  audit: vi.fn(),
  update: vi.fn(),
  written: [] as { id: string }[],
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: (...a: unknown[]) => h.gate(...a) }))
vi.mock('@/lib/audit-log', async (original) => ({
  ...(await original<typeof import('@/lib/audit-log')>()),
  logAuditEvent: (...a: unknown[]) => h.audit(...a),
}))
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => true,
  createAdminClient: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({
            data: { latitude: 14.5, longitude: 121, geocode_source: 'places', geocode_precision: 'rooftop' },
            error: null,
          }),
        }),
      }),
      update: (values: unknown) => {
        h.update(values)
        return { eq: () => ({ select: async () => ({ data: h.written, error: null }) }) }
      },
    }),
  }),
}))

import { setDetachmentLocationFromMapsLink } from '../geocode-actions'

const ID = '11111111-1111-4111-8111-111111111111'

beforeEach(() => {
  vi.clearAllMocks()
  h.gate.mockResolvedValue({ ok: true, access: { userId: 'u1' } })
  h.written = [{ id: ID }]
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

  it('reports an update that matched no row as an error, with no history entry', async () => {
    h.written = []
    expect(await setDetachmentLocationFromMapsLink(ID, '14.6, 121.1')).toEqual({ error: 'Detachment not found.' })
    expect(h.audit).not.toHaveBeenCalled()
  })

  it('refuses a caller without clients edit and writes nothing', async () => {
    h.gate.mockResolvedValue({ ok: false, error: 'No permission.' })
    expect(await setDetachmentLocationFromMapsLink(ID, '14.6, 121.1')).toEqual({ error: 'No permission.' })
    expect(h.update).not.toHaveBeenCalled()
    expect(h.audit).not.toHaveBeenCalled()
  })
})
