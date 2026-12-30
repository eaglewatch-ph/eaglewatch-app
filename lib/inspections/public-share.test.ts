import { photoHref } from '@/lib/storage/media-href'
import { describe, it, expect, vi } from 'vitest'
import {
  minimizeInspectionSpForPublic,
  minimizeInspectionDetForPublic,
  type RawSharedSpRow,
  type RawSharedDetRow,
} from './public-share'

// ─── SP shape ────────────────────────────────────────────────────────────────

const ALLOWED_SP_KEYS = [
  'inspection_ref','overall_score','submitted_at',
  'location_name','sa_name','guard_name',
  'client_name','client_logo_url',
  'travel_time_mins','time_spent_mins','visit_date','end_date','start_time','end_time','time_since_last_activity_mins',
  'latitude','longitude','photo_path',
  'bearing_rating','uniform_appearance_rating','alertness_rating',
  'politeness_rating','cellphone_compliance_rating','uir_rating','critical_incident_rating',
  'attendance_rating','logbook_rating','uniform_hygiene_deviations',
  'travel_path_signed','travel_paths_completed_count',
  'health_declaration_required','health_declaration_done',
  'opening_closing_required','opening_closing_checklist_done',
  'lfo_compliant','tickler_policy_compliant','bag_inspection_compliant',
  'midnight_sales_violation','parking_overstaying','break_receipts_compliant',
  'generator_set_ok','alarm_backdoor_ok','parking_monitored',
  'drive_thru_present','drive_thru_checked',
  'cctv_defective_count','dvr_defective_count','parking_slots_count',
  'rm_mic_on_duty','rm_mic_name','rm_mic_concerns',
  'sa_recommendation',
].sort()

const INTERNAL_SP_KEYS = [
  'id','sa_id','submitted_by','guard_id','store_id',
  'review_status','reviewer_notes',
  'guard_cellphone_type','uir_last_datetime','place_of_origin',
  'rm_mic_contact','client_submission_id','deleted_at','deleted_by',
]

function rawWithEverythingSp(): RawSharedSpRow {
  return {
    inspection_ref: 'INS-SP-001',
    overall_score: 4.5,
    submitted_at: '2026-06-24T10:00:00Z',
    guard_name: 'Pedro Santos',
    travel_time_mins: 15,
    time_spent_mins: 45,
    visit_date: '2026-06-23',
    end_date: '2026-06-24',
    start_time: '2026-06-24T09:00:00Z',
    end_time: '2026-06-24T09:45:00Z',
    time_since_last_activity_mins: 120,
    latitude: 14.5995,
    longitude: 120.9842,
    photo_url: 'https://cdn.example.com/photo.jpg',
    bearing_rating: 5,
    uniform_appearance_rating: 4,
    alertness_rating: 5,
    politeness_rating: 4,
    cellphone_compliance_rating: 3,
    uir_rating: 5,
    critical_incident_rating: 5,
    attendance_rating: 4,
    logbook_rating: 5,
    uniform_hygiene_deviations: [{ type: 'missing_id', note: '' }, { type: 'wrong_shoes', note: 'dirty laces' }],
    travel_path_signed: true,
    travel_paths_completed_count: 3,
    health_declaration_required: true,
    health_declaration_done: true,
    opening_closing_required: true,
    opening_closing_checklist_done: false,
    lfo_compliant: true,
    tickler_policy_compliant: true,
    bag_inspection_compliant: false,
    midnight_sales_violation: false,
    parking_overstaying: false,
    break_receipts_compliant: true,
    generator_set_ok: true,
    alarm_backdoor_ok: true,
    parking_monitored: true,
    drive_thru_present: true,
    drive_thru_checked: true,
    cctv_defective_count: 0,
    dvr_defective_count: 1,
    parking_slots_count: 50,
    rm_mic_on_duty: true,
    rm_mic_name: 'Maria Manager',
    rm_mic_concerns: 'None',
    sa_recommendation: 'Keep up the good work',
    security_assistants: { full_name: 'Juan Dela Cruz' },
    detachments: {
      name: 'McDonald\'s Makati',
      clients: { name: 'McDonald\'s Philippines', logo_url: 'mcdo.png', logo_public: true },
    },
    ...({
      id: 'uuid-sp-1',
      sa_id: 'uuid-sa-1',
      submitted_by: 'uuid-user-1',
      guard_id: 'uuid-guard-1',
      store_id: 'uuid-det-1',
      review_status: 'approved',
      reviewer_notes: 'SECRET REVIEWER NOTES',
      guard_cellphone_type: 'android',
      uir_last_datetime: '2026-06-20T08:00:00Z',
      place_of_origin: 'Cebu City',
      rm_mic_contact: '+63917SECRET',
      client_submission_id: 'uuid-client-1',
      deleted_at: null,
      deleted_by: null,
    } as Record<string, unknown>),
  } as RawSharedSpRow
}

// ─── DET shape ───────────────────────────────────────────────────────────────

const ALLOWED_DET_KEYS = [
  'submitted_at','location_name','sa_name','client_name','client_logo_url',
  'visit_date','end_date','time_in','time_out','travel_time_mins','time_spent_mins',
  'cellphone_policy_ok','firearms_policy_ok','uniform_haircut_ok',
  'biometrics_ok','logbook_recording_ok','ddo_license_ok','guard_post_jd_ok',
  'key_handling_ok','frisking_policy_ok','guard_mounting_ok','forecast_schedule_ok',
  'accessibility_form_ok','manpower_tracker_ok','guard_list_ok','post_rotation_ok',
  'shift_rotation_ok','mdbdo_ratio_ok','vehicle_stat_report_ok',
  'viber_text_formats_ok','client_reports_ok','egts_chips_ok',
  'motorcycle_standard_ok','agency_equipment_ok','client_equipment_ok',
  'guard_appraisal_done',
  'security_hazards_notes','total_violations','remarks',
  'latitude','longitude','photo_path',
].sort()

const INTERNAL_DET_KEYS = [
  'id','sa_id','submitted_by','detachment_id',
  'review_status','reviewer_notes',
  'client_submission_id','deleted_at','deleted_by',
]

function rawWithEverythingDet(): RawSharedDetRow {
  return {
    submitted_at: '2026-06-24T14:00:00Z',
    visit_date: '2026-06-24',
    end_date: '2026-06-24',
    time_in: '2026-06-24T13:30:00Z',
    time_out: '2026-06-24T14:30:00Z',
    travel_time_mins: 20,
    time_spent_mins: 60,
    cellphone_policy_ok: true,
    firearms_policy_ok: true,
    uniform_haircut_ok: true,
    biometrics_ok: false,
    logbook_recording_ok: true,
    ddo_license_ok: true,
    guard_post_jd_ok: true,
    key_handling_ok: true,
    frisking_policy_ok: false,
    guard_mounting_ok: true,
    forecast_schedule_ok: true,
    accessibility_form_ok: true,
    manpower_tracker_ok: true,
    guard_list_ok: true,
    post_rotation_ok: false,
    shift_rotation_ok: true,
    mdbdo_ratio_ok: true,
    vehicle_stat_report_ok: true,
    viber_text_formats_ok: true,
    client_reports_ok: true,
    egts_chips_ok: false,
    motorcycle_standard_ok: true,
    agency_equipment_ok: true,
    client_equipment_ok: true,
    guard_appraisal_done: false,
    security_hazards_notes: 'Broken CCTV at entrance',
    total_violations: 3,
    remarks: 'Overall acceptable',
    latitude: 14.6,
    longitude: 121.0,
    photo_url: 'inspections/det/photo.jpg',
    security_assistants: { full_name: 'Ana Reyes' },
    detachments: {
      name: 'Planet Sports Trinoma',
      clients: { name: 'Planet Sports', logo_url: 'ps.png', logo_public: true },
    },
    ...({
      id: 'uuid-det-row-1',
      sa_id: 'uuid-sa-2',
      submitted_by: 'uuid-user-2',
      detachment_id: 'uuid-detachment-1',
      review_status: 'pending',
      reviewer_notes: 'INTERNAL DET NOTES',
      client_submission_id: 'uuid-client-2',
      deleted_at: null,
      deleted_by: null,
    } as Record<string, unknown>),
  } as RawSharedDetRow
}

// ─── SP tests ────────────────────────────────────────────────────────────────

describe('minimizeInspectionSpForPublic — security gate', () => {
  it('exposes EXACTLY the allowlisted keys', () => {
    const out = minimizeInspectionSpForPublic(rawWithEverythingSp())
    expect(Object.keys(out).sort()).toEqual(ALLOWED_SP_KEYS)
  })

  it('drops every internal field', () => {
    const out = minimizeInspectionSpForPublic(rawWithEverythingSp()) as Record<string, unknown>
    for (const k of INTERNAL_SP_KEYS) expect(out[k]).toBeUndefined()
  })

  it('maps location_name from detachments.name', () => {
    const out = minimizeInspectionSpForPublic(rawWithEverythingSp())
    expect(out.location_name).toBe("McDonald's Makati")
  })

  it('maps sa_name from security_assistants.full_name (name only, not id)', () => {
    const out = minimizeInspectionSpForPublic(rawWithEverythingSp())
    expect(out.sa_name).toBe('Juan Dela Cruz')
  })

  it('maps photo_path from photo_url', () => {
    const out = minimizeInspectionSpForPublic(rawWithEverythingSp())
    expect(out.photo_path).toBe('https://cdn.example.com/photo.jpg')
  })

  it('co-brand: logo_public:true → client_name and client_logo_url populated', () => {
    const out = minimizeInspectionSpForPublic(rawWithEverythingSp())
    expect(out.client_name).toBe("McDonald's Philippines")
    expect(out.client_logo_url).toBe('mcdo.png')
  })

  it('co-brand: logo_public:false → client_name and client_logo_url are null even when name/url present', () => {
    const raw = rawWithEverythingSp()
    raw.detachments!.clients!.logo_public = false
    const out = minimizeInspectionSpForPublic(raw)
    expect(out.client_name).toBeNull()
    expect(out.client_logo_url).toBeNull()
  })

  it('co-brand: no detachment client → client_name and client_logo_url are null', () => {
    const raw = rawWithEverythingSp()
    raw.detachments!.clients = null
    const out = minimizeInspectionSpForPublic(raw)
    expect(out.client_name).toBeNull()
    expect(out.client_logo_url).toBeNull()
  })

  it('null detachments → location_name is null', () => {
    const raw = rawWithEverythingSp()
    raw.detachments = null
    const out = minimizeInspectionSpForPublic(raw)
    expect(out.location_name).toBeNull()
    expect(out.client_name).toBeNull()
    expect(out.client_logo_url).toBeNull()
  })

  it('null security_assistants → sa_name is null', () => {
    const raw = rawWithEverythingSp()
    raw.security_assistants = null
    const out = minimizeInspectionSpForPublic(raw)
    expect(out.sa_name).toBeNull()
  })

  it('carries the visit dates through unchanged; null for a legacy row', () => {
    const out = minimizeInspectionSpForPublic(rawWithEverythingSp())
    expect(out.visit_date).toBe('2026-06-23')
    expect(out.end_date).toBe('2026-06-24')
    const legacy = minimizeInspectionSpForPublic({ ...rawWithEverythingSp(), visit_date: null, end_date: null })
    expect(legacy.visit_date).toBeNull()
    expect(legacy.end_date).toBeNull()
  })

  it('null photo_url → photo_path is null', () => {
    const raw = rawWithEverythingSp()
    raw.photo_url = null
    const out = minimizeInspectionSpForPublic(raw)
    expect(out.photo_path).toBeNull()
  })
})

// ─── DET tests ───────────────────────────────────────────────────────────────

describe('minimizeInspectionDetForPublic — security gate', () => {
  it('carries the visit date span, and null for an undated legacy row', () => {
    const out = minimizeInspectionDetForPublic(rawWithEverythingDet())
    expect([out.visit_date, out.end_date]).toEqual(['2026-06-24', '2026-06-24'])
    const legacy = minimizeInspectionDetForPublic({ ...rawWithEverythingDet(), visit_date: null, end_date: null })
    expect([legacy.visit_date, legacy.end_date]).toEqual([null, null])
  })

  it('exposes EXACTLY the allowlisted keys', () => {
    const out = minimizeInspectionDetForPublic(rawWithEverythingDet())
    expect(Object.keys(out).sort()).toEqual(ALLOWED_DET_KEYS)
  })

  it('drops every internal field', () => {
    const out = minimizeInspectionDetForPublic(rawWithEverythingDet()) as Record<string, unknown>
    for (const k of INTERNAL_DET_KEYS) expect(out[k]).toBeUndefined()
  })

  it('maps location_name from detachments.name', () => {
    const out = minimizeInspectionDetForPublic(rawWithEverythingDet())
    expect(out.location_name).toBe('Planet Sports Trinoma')
  })

  it('maps sa_name from security_assistants.full_name (name only, not id)', () => {
    const out = minimizeInspectionDetForPublic(rawWithEverythingDet())
    expect(out.sa_name).toBe('Ana Reyes')
  })

  it('maps photo_path from photo_url', () => {
    const out = minimizeInspectionDetForPublic(rawWithEverythingDet())
    expect(out.photo_path).toBe('inspections/det/photo.jpg')
  })

  it('co-brand: logo_public:true → client_name and client_logo_url populated', () => {
    const out = minimizeInspectionDetForPublic(rawWithEverythingDet())
    expect(out.client_name).toBe('Planet Sports')
    expect(out.client_logo_url).toBe('ps.png')
  })

  it('co-brand: logo_public:false → client_name and client_logo_url are null even when name/url present', () => {
    const raw = rawWithEverythingDet()
    raw.detachments!.clients!.logo_public = false
    const out = minimizeInspectionDetForPublic(raw)
    expect(out.client_name).toBeNull()
    expect(out.client_logo_url).toBeNull()
  })

  it('co-brand: no detachment client → client_name and client_logo_url are null', () => {
    const raw = rawWithEverythingDet()
    raw.detachments!.clients = null
    const out = minimizeInspectionDetForPublic(raw)
    expect(out.client_name).toBeNull()
    expect(out.client_logo_url).toBeNull()
  })

  it('null detachments → location_name is null', () => {
    const raw = rawWithEverythingDet()
    raw.detachments = null
    const out = minimizeInspectionDetForPublic(raw)
    expect(out.location_name).toBeNull()
    expect(out.client_name).toBeNull()
    expect(out.client_logo_url).toBeNull()
  })

  it('null security_assistants → sa_name is null', () => {
    const raw = rawWithEverythingDet()
    raw.security_assistants = null
    const out = minimizeInspectionDetForPublic(raw)
    expect(out.sa_name).toBeNull()
  })

  it('null photo_url → photo_path is null', () => {
    const raw = rawWithEverythingDet()
    raw.photo_url = null
    const out = minimizeInspectionDetForPublic(raw)
    expect(out.photo_path).toBeNull()
  })

  it('DET has no inspection_ref or overall_score in output', () => {
    const out = minimizeInspectionDetForPublic(rawWithEverythingDet()) as Record<string, unknown>
    expect(out['inspection_ref']).toBeUndefined()
    expect(out['overall_score']).toBeUndefined()
  })
})

// ─── Photo URL helper ─────────────────────────────────────────────────────────

describe('photoHref on a shared report', () => {
  it('passes through absolute http URLs unchanged', () => {
    expect((vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://x.supabase.co'), photoHref('https://cdn.example.com/photo.jpg')))
      .toBe('https://cdn.example.com/photo.jpg')
  })

  it('builds storage URL for bare paths', () => {
    expect((vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://x.supabase.co'), photoHref('inspections/sp/photo.jpg')))
      .toBe('https://x.supabase.co/storage/v1/object/public/photos/inspections/sp/photo.jpg')
  })

  it('strips trailing slash on supabaseUrl before building path', () => {
    expect((vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://x.supabase.co'), photoHref('inspections/det/photo.jpg')))
      .toBe('https://x.supabase.co/storage/v1/object/public/photos/inspections/det/photo.jpg')
  })
})
