import { photoHref } from '@/lib/storage/media-href'
import { describe, it, expect, vi } from 'vitest'
import { minimizeCiForPublic, type RawSharedCiRow } from './public-share'

const ALLOWED_KEYS = [
  'incident_ref','incident_type','risk_category','incident_date','created_at',
  'location_name','sa_name','who_text','what_text','when_text','where_text',
  'why_text','how_text','actions_taken','recommendation','investigation_result',
  'agency_notified','is_resolved','resolved_at','resolution_notes',
  'cctv_requested','cctv_given_to_police','latitude','longitude',
  'photo_paths','video_paths','client_name','client_logo_url',
].sort()

// A raw row with EVERY allowlisted field populated PLUS a pile of internal
// fields that must never leak (cast through `any`).
function rawWithEverything(): RawSharedCiRow {
  return {
    incident_ref: 'CI-20260623-0001', incident_type: 'Theft', risk_category: 'red',
    incident_date: '2026-06-20T10:00:00Z', created_at: '2026-06-20T11:00:00Z',
    who_text: 'who', what_text: 'what', when_text: 'when', where_text: 'where',
    why_text: 'why', how_text: 'how',
    actions_taken: 'acted', recommendation: 'recommend', investigation_result: 'result',
    agency_notified: true, is_resolved: true, resolved_at: '2026-06-21T00:00:00Z',
    resolution_notes: 'resolved notes', cctv_requested: true, cctv_given_to_police: true,
    latitude: 14.5, longitude: 120.9, photo_urls: ['a.jpg'], video_urls: ['v.mp4'],
    security_assistants: { full_name: 'Juan Dela Cruz' },
    stores: { name: 'Store A', clients: { name: 'StoreClient', logo_url: 'storelogo.png', logo_public: true } },
    detachments: { name: 'Det A', clients: { name: 'DetClient', logo_url: 'detlogo.png', logo_public: true } },
    ...({
      id: 'uuid', sa_id: 'uuid', submitted_by: 'uuid', store_id: 'uuid', detachment_id: 'uuid',
      review_status: 'approved', reviewer_id: 'uuid', reviewer_notes: 'SECRET', reviewed_at: 'x',
      approved_by: 'uuid', approved_at: 'x', guard_controllable: true,
      criticality_rating: 5, agency_rating: 4, guard_rating: 1,
      email_recipients: 'a@b.com', last_emailed_at: 'x', last_emailed_by: 'uuid',
      last_email_recipients: {}, last_email_error: 'err', deleted_at: 'x', deleted_by: 'uuid',
      client_submission_id: 'uuid', resolved_by: 'uuid', cctv_form_url: 'SECRET.pdf', status: 'email_sent',
    } as Record<string, unknown>),
  } as RawSharedCiRow
}

const INTERNAL_KEYS = [
  'id','sa_id','submitted_by','store_id','detachment_id','review_status','reviewer_id',
  'reviewer_notes','reviewed_at','approved_by','approved_at','guard_controllable',
  'criticality_rating','agency_rating','guard_rating','email_recipients','last_emailed_at',
  'last_emailed_by','last_email_recipients','last_email_error','deleted_at','deleted_by',
  'client_submission_id','resolved_by','cctv_form_url','status',
]

describe('minimizeCiForPublic — security gate', () => {
  it('exposes EXACTLY the allowlisted keys', () => {
    expect(Object.keys(minimizeCiForPublic(rawWithEverything())).sort()).toEqual(ALLOWED_KEYS)
  })
  it('drops every internal field', () => {
    const out = minimizeCiForPublic(rawWithEverything()) as Record<string, unknown>
    for (const k of INTERNAL_KEYS) expect(out[k]).toBeUndefined()
  })
  it('maps SA name (name only) + the four judgment fields + videos', () => {
    const out = minimizeCiForPublic(rawWithEverything())
    expect(out.sa_name).toBe('Juan Dela Cruz')
    expect(out.recommendation).toBe('recommend')
    expect(out.investigation_result).toBe('result')
    expect(out.resolution_notes).toBe('resolved notes')
    expect(out.video_paths).toEqual(['v.mp4'])
    expect(out.photo_paths).toEqual(['a.jpg'])
  })
  it('co-brand: detachment wins, gated on consent', () => {
    const out = minimizeCiForPublic(rawWithEverything())
    expect(out.client_name).toBe('DetClient')
    expect(out.client_logo_url).toBe('detlogo.png')
  })
  it('co-brand: hidden when not consented', () => {
    const raw = rawWithEverything()
    raw.detachments!.clients!.logo_public = false
    raw.stores!.clients!.logo_public = false
    const out = minimizeCiForPublic(raw)
    expect(out.client_name).toBeNull()
    expect(out.client_logo_url).toBeNull()
  })
  it('falls back to store client when no detachment client', () => {
    const raw = rawWithEverything()
    raw.detachments = null
    const out = minimizeCiForPublic(raw)
    expect(out.client_name).toBe('StoreClient')
    expect(out.location_name).toBe('Store A')
  })
  it('photoHref builds the public bucket URL and passes absolutes through', () => {
    expect((vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://x.supabase.co'), photoHref('a/b.jpg'))).toBe('https://x.supabase.co/storage/v1/object/public/photos/a/b.jpg')
    expect((vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://x.supabase.co'), photoHref('https://cdn/x.jpg'))).toBe('https://cdn/x.jpg')
  })
  it('empty/missing photo & video arrays become []', () => {
    const raw = rawWithEverything(); raw.photo_urls = null; raw.video_urls = null
    const out = minimizeCiForPublic(raw)
    expect(out.photo_paths).toEqual([]); expect(out.video_paths).toEqual([])
  })
})
