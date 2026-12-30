import { photoHref } from '@/lib/storage/media-href'
import { describe, it, expect, vi } from 'vitest'
import { minimizeUirForPublic, type RawSharedUirRow } from './public-share'

const raw = {
  id: 'internal-uuid',
  uir_ref: 'UIR-20260622-0013',
  review_status: 'approved',
  incident_type: 'Uniform Violation',
  risk_category: 'orange',
  incident_date: '2026-06-22',
  created_at: '2026-06-22T15:10:00Z',
  who_text: 'Guard X', what_text: 'W', when_text: 'N', where_text: 'E', why_text: 'Y', how_text: 'H',
  actions_taken: 'Reported to SO',
  agency_notified: true,
  guard_controllable: false,
  email_recipients: 'ops@client.com',
  latitude: 14.6, longitude: 121.0,
  store_id: 'store-uuid', detachment_id: 'det-uuid',
  photo_urls: ['uir/u1/a.jpg', 'https://x/b.jpg'],
  guards: { full_name: 'Juan Dela Cruz', guard_code: '14040' },
  stores: { name: 'McDo Plaridel' },
  detachments: { name: 'McDo Plaridel Detachment' },
}

describe('minimizeUirForPublic', () => {
  const pub = minimizeUirForPublic(raw as never)

  it('includes client-safe fields', () => {
    expect(pub.uir_ref).toBe('UIR-20260622-0013')
    expect(pub.incident_type).toBe('Uniform Violation')
    expect(pub.risk_category).toBe('orange')
    expect(pub.location_name).toBe('McDo Plaridel Detachment')
    expect(pub.guard_name).toBe('Juan Dela Cruz')
    expect(pub.who_text).toBe('Guard X')
    expect(pub.actions_taken).toBe('Reported to SO')
    expect(pub.agency_notified).toBe(true)
    expect(pub.latitude).toBe(14.6)
    expect(pub.photo_paths).toEqual(['uir/u1/a.jpg', 'https://x/b.jpg'])
  })

  it('DROPS every internal field (data-minimization gate)', () => {
    const keys = Object.keys(pub)
    for (const banned of [
      'id', 'review_status', 'guard_controllable', 'email_recipients',
      'store_id', 'detachment_id', 'guard_code', 'sa_name',
      'reviewer_notes', 'reviewed_by', 'approved_by', 'rejected_by',
    ]) {
      expect(keys).not.toContain(banned)
    }
    expect(JSON.stringify(pub)).not.toContain('14040')
    expect(JSON.stringify(pub)).not.toContain('ops@client.com')
  })

  it('falls back to store name when no detachment', () => {
    const pub2 = minimizeUirForPublic({ ...raw, detachments: null } as never)
    expect(pub2.location_name).toBe('McDo Plaridel')
  })
})

describe('photoHref on a shared report', () => {
  it('passes through absolute URLs', () => {
    expect((vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://proj.supabase.co'), photoHref('https://x/b.jpg'))).toBe('https://x/b.jpg')
  })
  it('builds a public storage URL for a bare path', () => {
    expect((vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://proj.supabase.co'), photoHref('uir/u1/a.jpg'))).toBe(
      'https://proj.supabase.co/storage/v1/object/public/photos/uir/u1/a.jpg',
    )
  })
})

describe('minimizeUirForPublic — client co-brand', () => {
  const base = {
    uir_ref: 'UIR-1', incident_type: 't', risk_category: 'orange',
    incident_date: '2026-06-01', created_at: '2026-06-01T00:00:00Z',
    who_text: null, what_text: null, when_text: null, where_text: null,
    why_text: null, how_text: null, actions_taken: null, agency_notified: null,
    latitude: null, longitude: null, photo_urls: null,
    guards: { full_name: 'Dela Cruz' }, stores: null, detachments: null,
  }
  it('exposes client name + logo when logo_public is true (detachment)', () => {
    const r = minimizeUirForPublic({ ...base, detachments: { name: 'Det A', clients: { name: 'ACME', logo_url: 'https://x/logo.png', logo_public: true } } } as any)
    expect(r.client_name).toBe('ACME')
    expect(r.client_logo_url).toBe('https://x/logo.png')
  })
  it('hides client name + logo when logo_public is false', () => {
    const r = minimizeUirForPublic({ ...base, detachments: { name: 'Det A', clients: { name: 'ACME', logo_url: 'https://x/logo.png', logo_public: false } } } as any)
    expect(r.client_name).toBeNull()
    expect(r.client_logo_url).toBeNull()
  })
  it('falls back to store client and nulls when no client', () => {
    const viaStore = minimizeUirForPublic({ ...base, stores: { name: 'Store B', clients: { name: 'BCorp', logo_url: 'https://x/b.png', logo_public: true } } } as any)
    expect(viaStore.client_name).toBe('BCorp')
    const none = minimizeUirForPublic(base as any)
    expect(none.client_name).toBeNull()
    expect(none.client_logo_url).toBeNull()
  })
})
