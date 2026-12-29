// lib/accessibility-archive/read.ts
//
// Read-only view of the retired Supervisor Accessibility reports (sa_accessibility_reports; the feature was retired
// 2026-11, the table is kept — prod held ~1 row on 2026-10-19). Pure row → view-model mappers plus the two reads the
// archive pages use. Reads go through the caller's cookie client (RLS admits the admin tier): no service role here.
//
// A report can outlive its store (store_id is ON DELETE SET NULL) and its SA record, so every joined name is nullable
// and the pages render "—" for a missing one. A failed read is UNKNOWN, never "no reports": the list returns
// { rows: [], error: true } and the detail throws, so the page can show the fixed retry sentence instead of an empty
// table or a 404.
import { isAppMediaRef, photoHref } from '@/lib/storage/media-href'
import type { SupabaseClient } from '@supabase/supabase-js'
import { readFailed } from '@/lib/sa-payroll/read-failed'
import { isUuid } from '@/lib/uuid'

export const ACCESSIBILITY_LIST_LIMIT = 500

export type AccessibilityRow = {
  id: string
  createdAt: string
  reportType: 'single_post' | 'detachment'
  storeName: string | null
  saName: string | null
  reviewStatus: string
  overallRating: number | null
}

export type AccessibilityChecklistItem = { key: string; label: string; present: boolean; compliant: boolean }

export type AccessibilityDetail = AccessibilityRow & {
  checklist: AccessibilityChecklistItem[]
  observations: string | null
  recommendations: string | null
  reviewerNotes: string | null
  /** An http(s) link or the app's own photo link; anything else is dropped. */
  photoUrl: string | null
}

const CHECKLIST: Array<{ key: string; label: string }> = [
  { key: 'ramp', label: 'Ramp' },
  { key: 'parking', label: 'Accessible Parking' },
  { key: 'restroom', label: 'Accessible Restroom' },
  { key: 'signage', label: 'Accessibility Signage' },
  { key: 'elevator', label: 'Elevator' },
]

const LIST_COLUMNS = 'id, created_at, report_type, review_status, overall_rating, stores(name), employees!sa_id(full_name)'
const DETAIL_COLUMNS = '*, stores(name), employees!sa_id(full_name)'

type Raw = Record<string, unknown>

/** The embedded name of a to-one join: an object, a one-element array (PostgREST shape drift) or nothing. */
function embeddedName(v: unknown, key: string): string | null {
  const one = Array.isArray(v) ? v[0] : v
  const name = one && typeof one === 'object' ? (one as Raw)[key] : null
  return typeof name === 'string' && name.trim() ? name : null
}

const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null)

export function toAccessibilityRow(raw: Raw): AccessibilityRow {
  return {
    id: String(raw.id),
    createdAt: String(raw.created_at),
    reportType: raw.report_type === 'detachment' ? 'detachment' : 'single_post',
    storeName: embeddedName(raw.stores, 'name'),
    saName: embeddedName(raw.employees, 'full_name'),
    reviewStatus: String(raw.review_status ?? ''),
    overallRating: typeof raw.overall_rating === 'number' ? raw.overall_rating : null,
  }
}

export function toAccessibilityDetail(raw: Raw): AccessibilityDetail {
  const photo = text(raw.photo_url)
  return {
    ...toAccessibilityRow(raw),
    checklist: CHECKLIST.map(({ key, label }) => ({
      key, label, present: raw[`${key}_present`] === true, compliant: raw[`${key}_compliant`] === true,
    })),
    observations: text(raw.observations),
    recommendations: text(raw.recommendations),
    reviewerNotes: text(raw.reviewer_notes),
    photoUrl: photo && (/^https?:\/\//i.test(photo) || isAppMediaRef(photo)) ? photoHref(photo) : null,
  }
}

/** Newest first. `created_at` alone is not unique, so `id` breaks ties (stable order). */
export async function listAccessibilityReports(
  supabase: SupabaseClient,
): Promise<{ rows: AccessibilityRow[]; error: boolean }> {
  const res = await supabase
    .from('sa_accessibility_reports')
    .select(LIST_COLUMNS)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(ACCESSIBILITY_LIST_LIMIT)
  if (readFailed(res)) {
    console.error('[accessibility-archive] list read failed', { code: res.error?.code, status: res.status })
    return { rows: [], error: true }
  }
  return { rows: ((res.data ?? []) as unknown as Raw[]).map(toAccessibilityRow), error: false }
}

/** null = no such report (a malformed id is one: it never reaches the query, whose uuid cast Postgres would reject).
 *  A failed read THROWS (constant message) so it is never mistaken for "not found". */
export async function getAccessibilityReport(supabase: SupabaseClient, id: string): Promise<AccessibilityDetail | null> {
  if (!isUuid(id)) return null
  const res = await supabase.from('sa_accessibility_reports').select(DETAIL_COLUMNS).eq('id', id).maybeSingle()
  if (readFailed(res)) {
    console.error('[accessibility-archive] detail read failed', { code: res.error?.code, status: res.status })
    throw new Error('accessibility archive detail read failed')
  }
  return res.data ? toAccessibilityDetail(res.data as unknown as Raw) : null
}
