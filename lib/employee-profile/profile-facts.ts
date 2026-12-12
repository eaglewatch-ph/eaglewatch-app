import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { type GuardDoc201Record } from '@/lib/doc201/guard-summary'
import {
  DOC201_DOC_KEYS,
  DOC201_EXPIRING_WINDOW_DAYS,
  DOC201_GRID_KEYS,
  DOC201_LESC_KEY,
  DOC201_MEDICAL_KEYS,
  DOC201_PROFILE_DOC_RANK,
  classifyExpiry,
  type Doc201GridKey,
} from '@/lib/doc201/expiry'
import { diffDaysPHT } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { getDoc201PendingSubmissions, doc201WindowStartIso } from '@/lib/doc201/read'
import {
  EMPTY_PROFILE_FACTS,
  collapseDoc201Submissions,
  summarizeMedical,
  type MedicalDocStatus,
  type ProfileFacts,
} from './profile-facts-types'

// Re-exported so server callers have one import site; `'use client'` modules
// must import from ./profile-facts-types directly (this file is server-only).
export { EMPTY_PROFILE_FACTS }
export type { MedicalDocStatus, ProfileFacts }

// Fixed owner-specified order (see DOC201_PROFILE_DOC_RANK) — the card
// renders rows as-is; urgency lives in colour/badges/callout, not position.
// The array is static, so it's sorted once at module load, not per request.
const PROFILE_ORDERED_KEYS = [...DOC201_GRID_KEYS].sort(
  (a, b) => DOC201_PROFILE_DOC_RANK[a] - DOC201_PROFILE_DOC_RANK[b],
)

/**
 * The three remaining Overview / Guard-Profiling / Detailed-History rows that
 * rendered a permanent placeholder, resolved against the tables that actually
 * hold the data.
 *
 * Each one used to read an `employees` column left over from the Glide port:
 * `latest_uniform_release`, `supervisor_appraisal_score`, and (for the medical
 * row) nothing at all — a literal "—". All three columns are 0/11,211
 * populated in production and no form in the app writes them: the employee
 * edit form parses them (`employee-form-parse.ts`) but renders no input, so
 * `pickPresent` correctly drops them from every save. They can only ever be
 * blank. Meanwhile the real records live in `uniform_releases`,
 * `employee_appraisals`, and `employee_document_records` — each with its own
 * editor and its own profile tab — so the rows now read those and drill into
 * the tab that owns them, matching the Discipline Summary card.
 *
 * Read via the service-role client for the same reason `getDisciplineSummary`
 * does: the profile route is already HR-view-gated, and per-table RLS would
 * otherwise silently blank the values for some admin classifications — "no
 * medical records on file" is a materially different (and worse) claim than
 * "you can't see them".
 *
 * All five reads (the four above plus true open renewal submissions from
 * doc201_renewal_submissions — NOT pending_renewal_id off records, which
 * structurally misses LESC and first-time filings, see getProfileFacts
 * below) are issued in parallel, so this still costs one round-trip.
 */

export async function getProfileFacts(employeeId: string): Promise<ProfileFacts> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supabase: any = createAdminClient()

  const today = getRequestTodayPHT()
  // Same 30-day rejected window the Documents tab / supervisor portal use.
  const rejectedSinceIso = doc201WindowStartIso(DOC201_EXPIRING_WINDOW_DAYS)

  const [docsRes, uniformRes, appraisalRes, licenseRes, pendingSubs] = await Promise.all([
    // `document_types` is a single FK from employee_document_records, so the
    // bare embed is safe here (CLAUDE.md's PGRST201 trap needs 2+ FK edges).
    // !inner + the key filter pushes the 201-only narrowing into the query.
    // All 7 doc keys, not just the medical pair — the Overview's 201 card
    // renders every document, and the medical verdict filters its two keys
    // out of the same result set.
    supabase
      .from('employee_document_records')
      .select('expiry_date, pending_renewal_id, document_types!inner(key)')
      .eq('employee_id', employeeId)
      .in('document_types.key', DOC201_DOC_KEYS as unknown as string[])
      .not('expiry_date', 'is', null),
    supabase
      .from('uniform_releases')
      .select('issued_at', { count: 'exact' })
      .eq('employee_id', employeeId)
      .not('issued_at', 'is', null)
      .order('issued_at', { ascending: false })
      .limit(1),
    // Latest appraisal by the period it covers, not by created_at — a late-
    // encoded older review must not outrank the current one.
    supabase
      .from('employee_appraisals')
      .select('overall_rating, period_end', { count: 'exact' })
      .eq('employee_id', employeeId)
      .order('period_end', { ascending: false, nullsFirst: false })
      .limit(1),
    // LESC rides the employees row, not employee_document_records (see
    // lib/doc201/expiry.ts DOC201_LESC_KEY).
    supabase
      .from('employees')
      .select('license_expiry_date')
      .eq('id', employeeId)
      .maybeSingle(),
    // True open submissions from doc201_renewal_submissions — NOT
    // pending_renewal_id off the records read above, which structurally
    // misses LESC (security_license isn't a DOC201_DOC_KEY) and first-time
    // filings (stub rows have expiry NULL and are filtered out).
    getDoc201PendingSubmissions(supabase, [employeeId], rejectedSinceIso),
  ])

  const medicalRows = (docsRes.data ?? []) as {
    expiry_date: string
    pending_renewal_id: string | null
    document_types: { key: Doc201GridKey } | { key: Doc201GridKey }[]
  }[]
  const records: GuardDoc201Record[] = medicalRows.map((r) => ({
    // PostgREST returns a to-one embed as an object, but the generated types
    // and some client versions surface it as a 1-element array — normalise.
    docKey: (Array.isArray(r.document_types) ? r.document_types[0]?.key : r.document_types?.key) as Doc201GridKey,
    expiryDate: r.expiry_date,
    pendingRenewalId: r.pending_renewal_id,
  }))

  const uniformRow = (uniformRes.data ?? [])[0] as { issued_at: string } | undefined
  const appraisalRow = (appraisalRes.data ?? [])[0] as
    | { overall_rating: number | null; period_end: string | null }
    | undefined
  const licenseExpiry = (licenseRes.data as { license_expiry_date: string | null } | null)
    ?.license_expiry_date ?? null

  // Latest record wins on the rare duplicate-key rows the importer tolerates.
  const recordByKey = new Map<Doc201GridKey, GuardDoc201Record>()
  for (const r of records) {
    const prev = recordByKey.get(r.docKey)
    if (!prev || r.expiryDate > prev.expiryDate) recordByKey.set(r.docKey, r)
  }
  const submissionByKey = collapseDoc201Submissions(pendingSubs, today)
  const doc201 = PROFILE_ORDERED_KEYS.map((key) => {
    const expiryDate = key === DOC201_LESC_KEY ? licenseExpiry : (recordByKey.get(key)?.expiryDate ?? null)
    return {
      key,
      expiryDate,
      state: expiryDate ? classifyExpiry(expiryDate, today) : null,
      daysUntil: expiryDate ? diffDaysPHT(today, expiryDate) : null,
      submission: submissionByKey.get(key) ?? null,
    }
  })

  return {
    medical: summarizeMedical(records.filter((r) => (DOC201_MEDICAL_KEYS as readonly Doc201GridKey[]).includes(r.docKey)), today),
    doc201,
    uniformIssuedAt: uniformRow?.issued_at ?? null,
    uniformCount: uniformRes.count ?? 0,
    appraisalRating: appraisalRow?.overall_rating ?? null,
    appraisalPeriodEnd: appraisalRow?.period_end ?? null,
    appraisalCount: appraisalRes.count ?? 0,
  }
}
