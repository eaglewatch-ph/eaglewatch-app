// The three public share loaders: which stored photos a no-login viewer is given.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const rows: Record<string, unknown> = {}
vi.mock('next/cache', () => ({ unstable_cache: (fn: () => Promise<unknown>) => fn }))
vi.mock('@/lib/uir/sharing-settings', () => ({ getUirSharingSettings: async () => ({ enabled: true }) }))
vi.mock('@/lib/critical-incidents/sharing-settings', () => ({ getCiSharingSettings: async () => ({ enabled: true }) }))
vi.mock('@/lib/inspections/sharing-settings', () => ({ getInspectionSharingSettings: async () => ({ enabled: true }) }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: async () => {} }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    storage: { from: (bucket: string) => ({ createSignedUrl: async (key: string) => (
      { data: { signedUrl: `https://signed.example.test/${bucket}/${key}` }, error: null }
    ) }) },
    from: (table: string) => {
      const q: any = {
        select: () => q, eq: () => q, is: () => q,
        in: async () => ({ data: [{ id: ADMIN, roles: ['admin'] }], error: null, status: 200 }),
        maybeSingle: async () => ({ data: rows[table] ?? null, error: null }),
        update: () => ({ eq: async () => ({ error: null }) }),
      }
      return q
    },
  }),
}))

import { fetchSharedCi } from '@/lib/critical-incidents/fetch-shared-ci'
import { fetchSharedInspection } from '@/lib/inspections/fetch-shared-inspection'
import { fetchSharedUir } from '@/lib/uir/fetch-shared-uir'

const AUTHOR = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const ADMIN = '33333333-3333-4333-8333-333333333333'
const token = { expires_at: '2999-01-01T00:00:00.000Z', revoked_at: null, last_seen_at: null }
const signed = (key: string) => `https://signed.example.test/photos/${key}`

beforeEach(() => {
  rows.uir_share_tokens = { ...token, uir_id: 'u-1' }
  rows.ci_share_tokens = { ...token, critical_incident_id: 'c-1' }
  rows.inspection_share_tokens = { ...token, resource_kind: 'sp', resource_id: 'i-1' }
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => { vi.restoreAllMocks() })

describe('media on a public share page', () => {
  // Failure caught: a report's author puts someone else's or a staff photo in it and the public page signs it.
  it("a guard report shows its author's own photo only, and no submitter id", async () => {
    rows.guard_uirs = { submitted_by: AUTHOR, photo_urls: [`/media/photos/uir/${AUTHOR}/own.jpg`, `/media/photos/uir/${OTHER}/x.jpg`, `/media/photos/uir/${ADMIN}/y.jpg`] }
    const uir = await fetchSharedUir('t')
    expect(uir).toMatchObject({ photo_paths: [signed(`uir/${AUTHOR}/own.jpg`)] })
    expect(JSON.stringify(uir)).not.toContain('submitted_by')
  })

  // Failure caught: the CCTV form, shown as yes/no only, becomes downloadable through the photo list.
  it('an incident leaves the CCTV form out', async () => {
    rows.sa_critical_incidents = { submitted_by: AUTHOR, photo_urls: [`/media/photos/incidents/cctv/${AUTHOR}/form.jpg`, `/media/photos/incidents/${AUTHOR}/a.jpg`] }
    const ci = await fetchSharedCi('t')
    expect(ci).toMatchObject({ photo_paths: [signed(`incidents/${AUTHOR}/a.jpg`)], video_paths: [] })
    expect(JSON.stringify(ci)).not.toContain('submitted_by')
  })

  // Failure caught: a photo an admin replaced disappears from the shared inspection.
  it('an inspection shows a photo staff replaced', async () => {
    rows.sa_inspections_sp = { submitted_by: AUTHOR, photo_url: `/media/photos/sa-inspections-sp/${ADMIN}/new.jpg` }
    const res = await fetchSharedInspection('t')
    expect(res).toMatchObject({ data: { photo_path: signed(`sa-inspections-sp/${ADMIN}/new.jpg`) } })
    expect(JSON.stringify(res)).not.toContain('submitted_by')
  })

  // Failure caught: a Planet Sports report whose photo was uploaded into the general inspection folder loses it when shared.
  it.each([
    ['ps_sp', 'sp', 'det'],
    ['ps_det', 'det', 'sp'],
  ])("a %s inspection shows a photo from the general folder of its shape, not the other shape's", async (kind, shape, other) => {
    rows.inspection_share_tokens = { ...token, resource_kind: kind, resource_id: 'i-1' }
    const report = (folder: string) => ({ submitted_by: AUTHOR, photo_url: `/media/photos/${folder}/${AUTHOR}/old.jpg` })
    rows[`sa_inspections_planet_sports_${shape}`] = report(`sa-inspections-${shape}`)
    expect(await fetchSharedInspection('t')).toMatchObject({ data: { photo_path: signed(`sa-inspections-${shape}/${AUTHOR}/old.jpg`) } })
    rows[`sa_inspections_planet_sports_${shape}`] = report(`sa-inspections-${other}`)
    expect(await fetchSharedInspection('t')).toMatchObject({ data: { photo_path: null } })
  })
})
