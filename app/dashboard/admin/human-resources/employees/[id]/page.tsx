import { notFound } from 'next/navigation'
import { Suspense } from 'react'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin, getAuthUser } from '@/lib/auth'
import EmployeeProfile, { type LinkedAccount, type ClaimCandidate } from './EmployeeProfile'
import type { UserRole } from '@/types/auth'
import { EMPLOYEE_INACTIVE_STATUSES, isPermanentOutStatus } from '@/lib/employee-statuses'
import SupervisorProfileAuditTimeline from './SupervisorProfileAuditTimeline'
import PositionHistory from './PositionHistory'
import EmployeeEditHistory from './EmployeeEditHistory'
import { readEmployeeEditHistory } from '@/lib/employees/edit-history'
import { lastEditOf, type LastEdit } from '@/lib/employees/edit-history-pure'
import AllowanceAcrossDetachmentsClient from './AllowanceAcrossDetachmentsClient'
import type { SupervisorProfile, AssignedSite, TrainingEntry, ComplianceStats } from './SupervisorProfileTab'
import { loadLicenseRecordFact, type LicenseRecordFact } from './license-record'
import DeviationsPanel, {
  defaultDeviationsPeriod,
} from '@/app/dashboard/employees/[id]/deviations/DeviationsPanel'
import DutyPatternPanel, {
  defaultDutyPatternFocusDate,
} from '@/app/dashboard/employees/[id]/consecutive-duty/DutyPatternPanel'
import MovementHistoryTab from './movement-history/MovementHistoryTab'
import DutyHistoryTab from './duty-history/DutyHistoryTab'
import SiteHistoryTab from './site-history/SiteHistoryTab'
import DisciplineInformationTab from './discipline-information/DisciplineInformationTab'
import WorkExperienceTab from './work-experience/WorkExperienceTab'
import AppraisalsTab from './appraisals/AppraisalsTab'
import BackgroundInvestigationTab from './background-investigation/BackgroundInvestigationTab'
import UniformReleasesTab from './uniform-releases/UniformReleasesTab'
import DocumentsTab from './documents/DocumentsTab'
import { getRosterHrefForEmployee } from '@/lib/detachments/dc-shared-roster'
import { loadEmployeeEpisodes } from '@/lib/episodes/load'
import { pickLastClosedDetachment } from '@/lib/episodes/effective-detachment'
import { getOpenArrivalOverlay } from '@/lib/deployment-soundoff/overlay'
import { loadHeadChipInfo } from '@/lib/sa-scope/head-chips'
import AwolCasesTab from './awol-cases/AwolCasesTab'
import AccessibilityTab, { type TravelSummary } from './accessibility/AccessibilityTab'
import { loadAddressCheckHistory } from '@/lib/accessibility/address-check/hr-loader'
import { haversineKm } from '@/lib/geo/haversine'
import { computedMinutes, parseTravelMinutes, type TravelGrade } from '@/lib/accessibility/travel-bands'
import {
  addressFingerprint, classifyVerification, isOverrideCurrent, resolveTravelGrade,
} from '@/lib/accessibility/travel-verify'
import { getEmployeeRecertSummary, getEmployeeCertifications, getEmployeeCurriculumCertifications } from '@/lib/training/recert-admin'
import { createAdminClient } from '@/lib/supabase/admin'
import { countPriorRealAwol } from '@/lib/awol/repeat-awol'
import { buildAllCaseHistories, collectResolverIds, anyOpenCaseBounced, type RawCase } from '@/lib/awol/profile-history'
import { mapIasRowsToLinks } from '@/lib/awol/discipline-link'
import { loadRehireFlags, isRehireContext } from '@/lib/awol/rehire-flag'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { loadProfileNames } from '@/lib/profiles/profile-names'
import OffensesTab from './offenses/OffensesTab'
import { serverTabSlugFromParam } from './profile-tabs'
import { accessibilityStatusFailed, readFailed } from './read-status'
import { getLastAction } from './last-action'
import { addDaysPHT } from '@/lib/datetime/pht'
import { listEmployeeOffenses } from './offenses/queries'
import { getDisciplineSummary } from '@/lib/employee-profile/discipline-summary'
import { getProfileFacts, EMPTY_PROFILE_FACTS } from '@/lib/employee-profile/profile-facts'
import { getAdminAccess, canEditSection, canViewSection } from '@/lib/admin-rbac/access'
import { passesSectionView } from '@/lib/admin-rbac/require'
import { canViewPromotionOrders } from '@/lib/promotion-order/access'
import EmployeeOrders from '@/components/promotion-order/EmployeeOrders'
import { listPriorEmployment } from './prior-employment/queries'
import type { PriorEmploymentRow } from '@/lib/experience/prior'
import { listServiceAwards } from './service-awards/queries'
import type { ServiceAwardRow } from '@/lib/experience/types'
import { DAYS_PER_YEAR } from '@/lib/experience/constants'
import { boomerangStint, type BoomerangStint } from '@/lib/experience/boomerang'
import { employeeNameForTitle } from '@/lib/page-titles'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'
import { shouldBeOffDuty } from '@/lib/doc201/licence-duty'
import { loadLicenceRenewalInReview } from '@/lib/doc201/licence-review'
import { linkedAccountAnchor } from '@/lib/account-links/user-buckets'
import { profileCoachingHrefs } from '@/lib/ai-grammar/coaching-href'
import { getCurrentAoMovementId } from '@/lib/movements/current-ao'

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const name = await employeeNameForTitle(id)
  return { title: name ?? 'Employee Profile' }
}


// Every public.employees column this page renders, derived mechanically from
// the `emp.<column>` reads in EmployeeProfile.tsx plus the `employee.<column>`
// reads in this file (the travel-grade chip and the home-geocode fields), not
// hand-listed. Replaces a `select('*')`.
//
// It still includes the 201-file columns — SSS, BIR TIN, PhilHealth, HDMF, the
// ATM fields and net worth — because the profile genuinely renders them. That
// is exactly why the NEXT PR moves this read to the service-role client behind
// the requireAdmin() gate already above: `authenticated` is one role shared by
// guards and admins, so these columns cannot be granted to the admin viewing
// this page without granting them to all 697 guard logins too.
//
// The `!detachment_id` FK disambiguation is load-bearing — see the comment at
// the call site — so the embed is preserved verbatim.
const EMPLOYEE_PROFILE_COLUMNS =
  'id, user_id, employee_type, guard_code, full_name, gender, ' +
  'birth_date, height_feet, height_inches, civil_status, religion, educational_attainment, ' +
  'employment_type, photo_url, contact_number, street, barangay, city, ' +
  'province, detachment_id, position, license_expiry_date, status, mode_of_transportation, ' +
  'travel_time, address_is_confirmed, temporary_residence, frequency_of_seeing_wife, father_name, father_occupation, ' +
  'mother_name, mother_occupation, sss_number, bir_tin, philhealth_prn, hdmf_id, ' +
  'atm_bank_name, atm_number, atm_card_number, start_date, end_date, net_worth, ' +
  'with_atm, pre_orientation_score, email, person_group_id, linked_user_ids, travel_time_to_detachment, ' +
  'language, skills, health, previous_guard_codes, awol_notice_sequence, latitude, ' +
  'longitude, geocode_precision, travel_grade_admin, travel_grade_admin_context, training_enrollment_synced_at, ' +
  'detachments!detachment_id(name, latitude, longitude)'

export default async function EmployeeProfilePage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams: Promise<{
    tab?: string
    periodStart?: string
    periodEnd?: string
    around?: string
    mh_year?: string
    dh_year?: string
    dh_page?: string
    issue?: string
    memo?: string
    add?: string
    edit?: string
  }>
}) {
  await requireAdmin()
  const { id } = await params
  const sp = await searchParams
  const supabase = await createClient()
  // Service-role client, for the columns the server reads: the employee PII read and
  // the account contact reads below. Every other query on this page stays on the
  // session client so RLS still applies to it.
  const admin = createAdminClient()
  const authUser = await getAuthUser()

  const twelveMonthsAgo = addDaysPHT(getRequestTodayPHT(), -365)

  const [
    { data: employee, error: employeeErr },
    dependentsRes,
    contactsRes,
    { data: tagsRaw, error: tagsErr },
    lastActionRes,
    disciplineCasesRes,
    trainingRes,
    disciplineSummary,
    profileFacts,
    editHistoryPage,
  ] = await Promise.all([
    // .maybeSingle() so a 0-row result returns { data: null, error: null }
    // (vs .single() which sets error=PGRST116). That lets us treat a true
    // "employee doesn't exist" as notFound() and a real query failure
    // (RLS, network, pool exhaustion) as a thrown error — instead of
    // silently 404-ing every transient blip the way .single() did.
    // Explicit FK disambiguation (!detachment_id) is required: 24+ junction
    // tables connect employees ↔ detachments (dar_entries, dtr_entries,
    // detachment_supervisors, etc.), so the bare embed `detachments(name)`
    // triggers PostgREST PGRST201 ("Could not embed because more than one
    // relationship was found"). That was the actual cause of the page's
    // intermittent 404s — the brittle .single()+notFound() pattern was
    // silently swallowing the error, fixed in cc7f96a + surfaced here.
    // The detachment coordinates ride along on this existing read (rather than
    // a second query) because the header travel-grade chip renders on EVERY
    // tab, not just ?tab=accessibility.
    //
    // Reads as service_role, NOT as the caller: EMPLOYEE_PROFILE_COLUMNS names
    // the 201-file columns (SSS/BIR TIN/PhilHealth/HDMF/ATM/net worth) that the
    // profile renders, and `authenticated` is ONE role shared by all 697 guard
    // logins — it cannot be granted those columns for an admin alone. The gate
    // is the requireAdmin() above, which runs before this client is built.
    // pii-read: service-role — admin-gated by requireAdmin() at the top of this component
    (admin as any).from('employees').select(EMPLOYEE_PROFILE_COLUMNS).eq('id', id).maybeSingle(),
    (supabase as any).from('employee_dependents').select('*').eq('employee_id', id).order('created_at'),
    (supabase as any).from('employee_contacts').select('*').eq('employee_id', id).order('created_at'),
    (supabase as any)
      .from('non_conforming_tags')
      // tagged_by references auth.users, not profiles: the tagger name is resolved by id below, not embedded.
      .select(`*,
        label:non_conforming_tag_labels(id, label)`)
      .eq('employee_id', id)
      .order('tag_date', { ascending: false }),
    getLastAction(supabase, id),
    (supabase as any)
      .from('guard_movement_reports')
      .select('id', { count: 'exact', head: true })
      .eq('guard_id', id)
      .eq('movement_type', 'request_back_to_duty')
      .eq('review_status', 'acknowledged')
      .eq('rbtd_is_discipline_case', true)
      .gte('effective_date', twelveMonthsAgo),
    // Training status — ONE ROW PER ENROLLMENT, not one per employee: a guard on
    // a client track (e.g. Foot Locker) is enrolled in that curriculum AND in
    // New Guard Onboarding. This was `.maybeSingle()`, which errors with
    // PGRST116 on a multi-row result; the error was discarded, so the tab read
    // "Not enrolled in training." for the 80 guards who have 2+ enrollments.
    // `curriculum_id` also carries the deep-link into the Training Dashboard.
    // Ordered for a stable render across requests.
    // Parallelized here to avoid a serial round-trip.
    (supabase as any)
      .from('v_training_required_complete')
      .select('curriculum_id, enrollment_status, overall_pct, required_complete, required_modules_complete, required_modules_total')
      .eq('employee_id', id)
      .order('curriculum_id'),
    // Overview "Discipline Summary" counts — five head-only counts, itself
    // parallel internally, so it costs one round-trip alongside the rest.
    getDisciplineSummary(id),
    // Overview / Guard Profiling / Detailed History rows that used to render a
    // permanent placeholder — latest uniform release, latest appraisal, and the
    // APE / Chest-PA medical verdict. Three parallel reads inside, so it costs
    // one round-trip alongside the rest. Additive rows: a transient failure
    // degrades to blanks rather than taking down the whole profile.
    getProfileFacts(id).catch((e: unknown) => {
      console.error('[employee-profile] profile-facts read failed', e)
      return EMPTY_PROFILE_FACTS
    }),
    // Edit history, first page of the entries a person made (NOT bookkeeping): the list AND the header's "Last edited by"
    // both read THIS page, so they cannot disagree. The reader runs its own admin gate first (h13) and returns { ok: false }
    // for a failed read, which the panel and the header show as "couldn't be loaded", never as empty.
    readEmployeeEditHistory(id),
  ])

  // Reads whose empty fallback would look like a real answer (no dependents, "Not enrolled in training", no discipline cases):
  // a failure is passed down as a flag and the panel shows a load-failed alert instead.
  const { data: dependents } = dependentsRes
  const { data: contacts } = contactsRes
  const { data: trainingRows } = trainingRes
  const { count: disciplineCases12mo } = disciplineCasesRes
  const { action: lastAction, failed: lastActionFailed } = lastActionRes
  const dependentsFailed = readFailed(dependentsRes)
  const contactsFailed = readFailed(contactsRes)
  const trainingFailed = readFailed(trainingRes)
  const disciplineCases12moFailed = readFailed(disciplineCasesRes)
  if (dependentsFailed) console.error('[employee-profile] dependents read failed', dependentsRes.error)
  if (contactsFailed) console.error('[employee-profile] contacts read failed', contactsRes.error)
  if (trainingFailed) console.error('[employee-profile] training enrollments read failed', trainingRes.error)
  if (disciplineCases12moFailed) console.error('[employee-profile] 12-month discipline count read failed', disciplineCasesRes.error)

  // Arrival overlay — fetched in parallel with the employeeErr check.
  // Returns null when no open obligation exists (guard confirmed, or
  // the feature is off / no enabled detachment). Single-guard fetch so
  // the obligation set is cheap to filter.
  const arrivalOverlayPromise = getOpenArrivalOverlay([id])
  // Recurring re-certification summary for the profile chip — kicked off in
  // parallel so it doesn't add a serial round-trip. Plain data crossing the
  // Server→Client boundary (all primitives → RSC-safe).
  const recertSummaryPromise = getEmployeeRecertSummary(id)
  // Per-module certification rows for the profile mini-section — same parallel
  // pattern + ancillary guard as the recert summary chip (plain data → RSC-safe).
  const certificationsPromise = getEmployeeCertifications(id)
  // Completed curricula for the Training-tab curriculum certificate links.
  const curriculumCertsPromise = getEmployeeCurriculumCertifications(id)
  // Curriculum names for the Training tab's per-enrollment blocks (the view
  // carries only curriculum_id). Tiny table — 1-5 rows.
  //
  // Promise.resolve() wraps it deliberately: a Supabase query builder is a
  // THENABLE, not a Promise — it has .then() but NO .catch(), so calling
  // .catch() on the builder directly throws "catch is not a function" and (via
  // the error boundary) takes down the whole profile page. `(supabase as any)`
  // means tsc can't see that. Same ancillary-failure contract as the sibling
  // promises below: a name lookup failure must not 500 the page.
  const curriculaPromise: Promise<{ id: string; name: string }[]> = Promise.resolve(
    (supabase as any).from('training_curricula').select('id, name'),
  )
    .then((r: { data: { id: string; name: string }[] | null }) => r.data ?? [])
    .catch((err: unknown) => {
      console.error('[employee-profile] curriculum names failed — track labels hidden', err)
      return []
    })
  // Current Assignment Order — the latest live (non-void) AO that deployed this
  // guard, for the header's "Print AO" shortcut. Null when the guard has no live
  // AO (new guard, or deployed via import without an AO row). Parallel fetch.
  const currentAoPromise = getCurrentAoMovementId(supabase, id)

  if (employeeErr) {
    console.error('[employee-profile] employees query failed', {
      id,
      code: employeeErr.code,
      message: employeeErr.message,
      details: employeeErr.details,
    })
    throw new Error(`Failed to load employee ${id}: ${employeeErr.message}`)
  }
  if (!employee) notFound()

  const arrivalOverlay = (await arrivalOverlayPromise).get(id) ?? null
  // Ancillary chip — never let a recert read failure 500 the whole profile page.
  const recertSummary = await recertSummaryPromise.catch((err) => {
    console.error('[employee-profile] recert summary failed — chip hidden', err)
    return null
  })
  const certifications = await certificationsPromise.catch((err) => {
    console.error('[employee-profile] certifications failed — section hidden', err)
    return []
  })
  const curriculumCerts = await curriculumCertsPromise.catch((err) => {
    console.error('[employee-profile] curriculum certs failed — links hidden', err)
    return []
  })
  const currentAoMovementId = await currentAoPromise

  const lastEdit: LastEdit = lastEditOf(editHistoryPage)

  // One entry per enrollment (a client-track guard has two). Names resolved
  // here so the client component receives plain data only.
  const curriculaNameById = new Map<string, string>(
    (await curriculaPromise).map((c) => [c.id, c.name]),
  )
  const trainings = ((trainingRows ?? []) as any[]).map((t) => ({
    curriculumId: t.curriculum_id as string,
    curriculumName: curriculaNameById.get(t.curriculum_id) ?? 'Training',
    enrollment_status: t.enrollment_status as string,
    overall_pct: t.overall_pct as number,
    required_complete: t.required_complete as boolean,
    required_modules_complete: t.required_modules_complete as number,
    required_modules_total: t.required_modules_total as number,
  }))

  // Reverse account-link: which auth account(s) can log in AS this employee.
  // The link lives on the employees side — employees.user_id (primary Google
  // account) + linked_user_ids[] (additional accounts of the same person) —
  // so resolve those uuids back to their profiles for email / status / roles.
  // Closes the loop with Manage Users, which already deep-links the other way.
  const linkedUserIds = Array.from(new Set([
    ...((employee.user_id as string | null) ? [employee.user_id as string] : []),
    ...(((employee.linked_user_ids as string[] | null) ?? [])),
  ]))
  let linkedAccounts: LinkedAccount[] = []
  if (linkedUserIds.length > 0) {
    const { data: linkedProfiles } = await admin
      .from('profiles')
      .select('id, email, status, roles')
      .in('id', linkedUserIds)
    linkedAccounts = ((linkedProfiles ?? []) as Array<{
      id: string; email: string | null; status: string | null; roles: string[] | null
    }>).map((p) => {
      const roles = (p.roles ?? []) as UserRole[]
      return {
        id: p.id,
        email: p.email ?? '—',
        status: (p.status ?? 'pending'),
        roles,
        isPrimary: p.id === (employee.user_id as string | null),
        // Manage Users buckets admin-tier accounts into their own section
        // (precedence admin > linked), so route the deep link to the section
        // the account actually lives in. A linked account is never "unlinked".
        anchor: linkedAccountAnchor(roles),
      }
    })
    // Primary first, then by email for a stable order.
    linkedAccounts.sort((a, b) =>
      (a.isPrimary === b.isPrimary ? a.email.localeCompare(b.email) : a.isPrimary ? -1 : 1))
  }

  // Claim candidates: profiles that self-reported THIS employee's guard code on
  // the sign-up form but were never linked to any employee. The reverse of
  // Manage Users' matchByGuardCode — surfaces a one-click Link right here. Only
  // when the employee can actually be linked (a terminal status would be
  // refused by linkEmployeeByGuardCode anyway, per the #142 offboard guard).
  let claimCandidates: ClaimCandidate[] = []
  const empGuardCode = ((employee.guard_code as string | null) ?? '').trim()
  const empTerminal = EMPLOYEE_INACTIVE_STATUSES.includes(
    (employee.status as string) as (typeof EMPLOYEE_INACTIVE_STATUSES)[number],
  )
  // One-way travel grade — computed here rather than inside the
  // ?tab=accessibility branch because the header chip renders on every tab.
  // Same resolution order as the Travel grades tab (admin override -> claimed
  // -> computed), reusing the identical pure helpers so a guard can never be
  // graded one way here and another way there.
  const travelDet = (employee.detachments ?? null) as { latitude: number | null; longitude: number | null } | null
  const travelClaimRaw = (employee.travel_time_to_detachment as string | null)
    ?? (employee.travel_time as string | null) ?? null
  const travelClaimedMinutes = parseTravelMinutes(travelClaimRaw)
  const empLat = employee.latitude as number | null
  const empLng = employee.longitude as number | null
  const travelKm = empLat !== null && empLng !== null
    && travelDet && travelDet.latitude !== null && travelDet.longitude !== null
    ? haversineKm(empLat, empLng, travelDet.latitude, travelDet.longitude)
    : null
  const travelEstMinutes = computedMinutes(travelKm)
  const travelOverrideCurrent = isOverrideCurrent(
    (employee.travel_grade_admin as TravelGrade | null) ?? null,
    (employee.travel_grade_admin_context as string | null) ?? null,
    addressFingerprint(
      employee.detachment_id as string | null,
      employee.street as string | null,
      employee.barangay as string | null,
      employee.city as string | null,
    ),
  )
  const travelResolved = resolveTravelGrade({
    adminGrade: (employee.travel_grade_admin as TravelGrade | null) ?? null,
    overrideCurrent: travelOverrideCurrent,
    claimedMinutes: travelClaimedMinutes,
    computedMinutes: travelEstMinutes,
  })
  const travelVerification = classifyVerification({
    adminGrade: (employee.travel_grade_admin as TravelGrade | null) ?? null,
    overrideCurrent: travelOverrideCurrent,
    homePrecision: (employee.geocode_precision as string | null) ?? null,
    claimedMinutes: travelClaimedMinutes,
    computedMinutes: travelEstMinutes,
  })
  const travel: TravelSummary = {
    grade: travelResolved.grade,
    gradeSource: travelResolved.source,
    claimRaw: travelClaimRaw,
    claimedMinutes: travelClaimedMinutes,
    km: travelKm === null ? null : Math.round(travelKm * 10) / 10,
    computedMinutes: travelEstMinutes,
    verification: travelVerification.state,
    verificationDetail: travelVerification.detail,
  }
  const headerTravelGrade = travel.grade
    ? {
        grade: travel.grade,
        href: `/dashboard/admin/deployment/accessibility?tab=travel&q=${encodeURIComponent(empGuardCode)}`,
        title: `One-way travel grade ${travel.grade} (${travel.gradeSource})`,
      }
    : null

  if (empGuardCode && !empTerminal) {
    const { data: claimers } = await admin
      .from('profiles')
      .select('id, email, status, guard_code_input, profile_form_submitted_at')
      .ilike('guard_code_input', empGuardCode)
    const claimerRows = ((claimers ?? []) as Array<{
      id: string; email: string | null; status: string | null; guard_code_input: string | null; profile_form_submitted_at: string | null
    }>).filter(
      (c) =>
        (c.guard_code_input ?? '').trim().toLowerCase() === empGuardCode.toLowerCase() &&
        !linkedUserIds.includes(c.id),
    )
    const candidateIds = claimerRows.map((c) => c.id)
    if (candidateIds.length > 0) {
      // Drop any that are already linked to some OTHER employee (primary or
      // alias) — they're not free to claim. candidateIds is tiny (claimants of
      // one code), so the .or() URL stays short.
      const { data: linkedElsewhere } = await (supabase as any)
        .from('employees')
        .select('user_id, linked_user_ids')
        .or(`user_id.in.(${candidateIds.join(',')}),linked_user_ids.ov.{${candidateIds.join(',')}}`)
      const taken = new Set<string>()
      for (const e of (linkedElsewhere ?? []) as Array<{ user_id: string | null; linked_user_ids: string[] | null }>) {
        if (e.user_id) taken.add(e.user_id)
        for (const u of e.linked_user_ids ?? []) taken.add(u)
      }
      claimCandidates = claimerRows
        .filter((c) => !taken.has(c.id))
        .map((c) => ({
          profileId: c.id,
          email: c.email ?? '—',
          status: c.status ?? 'pending',
          guardCode: empGuardCode,
          submittedAt: c.profile_form_submitted_at ?? null,
        }))
    }
  }

  // All employees in the same person_group_id (current + prior employments)
  // are shown in the Employment History card. Most rows are unique (every
  // row gets its own UUID by default), so this typically returns one row.
  // Also the latest accessibility report ("Last Profile Update" card) and the
  // head-SA chip for the header: a grant can sit on a non-SA (shown greyed), so look the employee up
  // whatever their type. One id, and loadHeadChipInfo never throws. All three reads are independent,
  // so they run together.
  const [{ data: history }, { data: lastReport }, headChipMap] = await Promise.all([
    (supabase as any)
      .from('employees')
      .select('id, employment_type, employee_type, guard_code, start_date, end_date, status, awol_notice_sequence')
      .eq('person_group_id', employee.person_group_id)
      .order('guard_code', { ascending: false, nullsFirst: false }),
    (supabase as any)
      .from('accessibility_reports')
      .select('id, submitted_at, had_changes')
      .eq('employee_id', id)
      .order('submitted_at', { ascending: false })
      .limit(1)
      .maybeSingle(),
    loadHeadChipInfo(supabase, [
      { id: employee.id as string, employeeType: employee.employee_type as string | null, status: employee.status as string | null },
    ]),
  ])
  const headChip = headChipMap[employee.id as string] ?? null

  // Supervisor-profile data: fetched for supervisors, SAs, AND guards.
  // All three share the same supervisor_profiles row shape (license,
  // allowance, training); only the Screening section is gated to
  // supervisor/SA. Guards typically appear in `detachment_supervisors`
  // only when supervisor-assigned; for guards-by-duty-history we still
  // surface their primary detachment via the employees row.
  const showProfile =
    employee.employee_type === 'supervisor' ||
    employee.employee_type === 'sa' ||
    employee.employee_type === 'guard'
  let supervisorProfile: SupervisorProfile | null = null
  let supervisorSites: AssignedSite[] = []
  let supervisorTrainings: TrainingEntry[] = []
  // Read-only issue date on the Supervisor Profile tab; unknown until the read below succeeds.
  let supervisorLicenseRecord: LicenseRecordFact = { known: false }
  // Compliance: RBTD filing pattern for this supervisor, past 12 months.
  // employees.user_id is the auth.users.id — the same value stored in
  // guard_movement_reports.submitted_by. Only populated when the employee
  // has a linked auth account (i.e. they can actually log in and file).
  let complianceStats: ComplianceStats | null = null
  // A failed profile / training read hides the form (its Save would blank the profile or wipe the trainings); a failed
  // assignments read says so in the Sites box.
  let supervisorReadFailed = false
  let supervisorSitesFailed = false
  if (showProfile) {
    const [profileRes, assignmentsRes, trainingsRes, licenseRecordFact] = await Promise.all([
      (supabase as any)
        .from('supervisor_profiles')
        .select('*')
        .eq('employee_id', id)
        .maybeSingle(),
      (supabase as any)
        .from('detachment_supervisors')
        .select('detachment_id, position, detachments!inner(name)')
        .eq('employee_id', id),
      (supabase as any)
        .from('employee_training_entries')
        .select('id, name, completed_date')
        .eq('employee_id', id)
        .order('sort_order', { ascending: true })
        .order('created_at', { ascending: true }),
      loadLicenseRecordFact(supabase as any, id),
    ])
    supervisorLicenseRecord = licenseRecordFact
    const profileReadFailed = readFailed(profileRes)
    const trainingsReadFailed = readFailed(trainingsRes)
    supervisorSitesFailed = readFailed(assignmentsRes)
    supervisorReadFailed = profileReadFailed || trainingsReadFailed
    if (profileReadFailed) console.error('[employee-profile] supervisor profile read failed', profileRes.error)
    if (trainingsReadFailed) console.error('[employee-profile] supervisor trainings read failed', trainingsRes.error)
    if (supervisorSitesFailed) console.error('[employee-profile] supervisor sites read failed', assignmentsRes.error)
    supervisorProfile = profileReadFailed ? null : ((profileRes.data ?? null) as SupervisorProfile | null)
    type AsgRow = {
      detachment_id: string
      position: string | null
      detachments: { name: string | null } | null
    }
    const asgRows = (supervisorSitesFailed ? [] : assignmentsRes.data ?? []) as AsgRow[]
    supervisorSites = asgRows.map((r) => ({
      detachment_id: r.detachment_id,
      detachment_name: r.detachments?.name ?? '—',
      position: r.position,
    }))
    // Fallback to employees.detachment_id for guards with no
    // supervisor-role assignment but still posted at a site.
    // Not on a failed read: that would claim a site the supervisor may no longer have.
    if (!supervisorSitesFailed && asgRows.length === 0 && (employee.detachment_id as string | null)) {
      supervisorSites = [{
        detachment_id: employee.detachment_id as string,
        detachment_name: employee.detachments?.name ?? '—',
        position: null,
      }]
    }
    supervisorTrainings = trainingsReadFailed ? [] : ((trainingsRes.data ?? []) as TrainingEntry[])

    // Compliance stats — only meaningful when the employee has an auth
    // account (user_id). Supervisors with no auth account have never filed
    // anything through the app, so the metric would always be 0/0.
    const userId = (employee as any).user_id as string | null
    if (userId) {
      const [totalRes, dcRes] = await Promise.all([
        (supabase as any)
          .from('guard_movement_reports')
          .select('id', { count: 'exact', head: true })
          .eq('submitted_by', userId)
          .eq('movement_type', 'request_back_to_duty')
          .gte('effective_date', twelveMonthsAgo),
        (supabase as any)
          .from('guard_movement_reports')
          .select('id', { count: 'exact', head: true })
          .eq('submitted_by', userId)
          .eq('movement_type', 'request_back_to_duty')
          .eq('rbtd_is_discipline_case', true)
          .gte('effective_date', twelveMonthsAgo),
      ])
      // A failed count is unknown, never 0: the section shows an alert instead of "0 RBTDs filed".
      const rbtdFailed =
        readFailed(totalRes) || readFailed(dcRes) || totalRes.count == null || dcRes.count == null
      if (rbtdFailed) console.error('[employee-profile] supervisor RBTD counts read failed', totalRes.error, dcRes.error)
      const total = (totalRes.count as number | null) ?? 0
      const disciplineCases = (dcRes.count as number | null) ?? 0
      complianceStats = {
        total,
        disciplineCases,
        rate: total > 0 ? Math.round((disciplineCases / total) * 100) : 0,
        ...(rbtdFailed ? { failed: true } : {}),
      }
    }

    // OOS②: Crosscheck counts — biometric violations in the supervisor's covered
    // detachments (past 12 months). Count-only queries (head: true) avoid shipping
    // full row payloads. Chunked at 50 to respect Vercel URL-length limits.
    const coveredDetachmentIds = supervisorSites.map((s) => s.detachment_id)
    if (coveredDetachmentIds.length > 0) {
      const chunks: string[][] = []
      for (let i = 0; i < coveredDetachmentIds.length; i += 50) {
        chunks.push(coveredDetachmentIds.slice(i, i + 50))
      }
      // Two parallel count queries per chunk:
      //   totalResults  — non-auto_resolved violations (what the scorecard counts)
      //   awaitingResults — pending + no supervisor_response (= awaiting_supervisor state)
      const [totalResults, awaitingResults] = await Promise.all([
        Promise.all(
          chunks.map((chunk) =>
            (supabase as any)
              .from('biometric_violations')
              .select('id', { count: 'exact', head: true })
              .in('detachment_id', chunk)
              .gte('work_date', twelveMonthsAgo)
              .neq('status', 'auto_resolved')
          )
        ),
        Promise.all(
          chunks.map((chunk) =>
            (supabase as any)
              .from('biometric_violations')
              .select('id', { count: 'exact', head: true })
              .in('detachment_id', chunk)
              .gte('work_date', twelveMonthsAgo)
              .eq('status', 'pending')
              .is('supervisor_response', null)
          )
        ),
      ])
      const crosscheckFailed = [...totalResults, ...awaitingResults].some((r: any) => readFailed(r) || r.count == null)
      if (crosscheckFailed) console.error('[employee-profile] supervisor crosscheck counts read failed')
      const crosscheckViolations = totalResults.reduce((sum: number, r: any) => sum + ((r.count as number | null) ?? 0), 0)
      const crosscheckAwaiting = awaitingResults.reduce((sum: number, r: any) => sum + ((r.count as number | null) ?? 0), 0)
      if (complianceStats) {
        complianceStats = { ...complianceStats, crosscheckViolations, crosscheckAwaiting, ...(crosscheckFailed ? { failed: true } : {}) }
      } else {
        // No auth account but still has coverage — still surface the crosscheck counts.
        complianceStats = { total: 0, disciplineCases: 0, rate: 0, crosscheckViolations, crosscheckAwaiting, ...(crosscheckFailed ? { failed: true } : {}) }
      }
    } else if (supervisorSitesFailed) {
      // The covered sites are unknown, so the crosscheck counts are too: say so rather than skip them silently.
      complianceStats = { ...(complianceStats ?? { total: 0, disciplineCases: 0, rate: 0 }), failed: true }
    }
  }

  if (tagsErr) console.error('[employee-profile] non-conforming tags read failed', tagsErr)
  const taggerNames = await loadProfileNames(supabase, ((tagsRaw ?? []) as any[]).map((t) => t.tagged_by as string | null))
  const nonConformingTags = ((tagsRaw ?? []) as any[]).map((t) => ({
    id: t.id as string,
    employee_id: t.employee_id as string,
    label_text: (t.label?.label as string) ?? '—',
    tag_date: t.tag_date as string,
    target_date: (t.target_date as string | null) ?? null,
    resolved_at: (t.resolved_at as string | null) ?? null,
    tagged_by_name: (t.tagged_by ? taggerNames.get(t.tagged_by as string) : null) ?? null,
    blocks_assignment_orders: !!t.blocks_assignment_orders,
  }))

  // Heavy panels (Deviations / Duty Pattern) load only when their tab is
  // active. The tab name on the client is "Deviations" / "Duty Pattern" so
  // we match either the spaced URL value (?tab=Duty+Pattern) or the slug
  // variant (?tab=duty-pattern). Tabs use client state for instant switching
  // among the other 10 in-place panels; these two go through `?tab=` because
  // their data load lives on the server.
  const tabParam = serverTabSlugFromParam(sp.tab)
  const isDeviationsTab = tabParam === 'deviations'
  const isDutyPatternTab = tabParam === 'duty-pattern'
  const isMovementHistoryTab = tabParam === 'movement-history'
  const isSiteHistoryTab = tabParam === 'site-history'
  const isDutyHistoryTab = tabParam === 'duty-history'
  const isDisciplineTab = tabParam === 'discipline-information'
  const isWorkExperienceTab = tabParam === 'work-experience'
  const isAppraisalsTab = tabParam === 'appraisals'
  const isBgInvestigationTab = tabParam === 'background-investigation'
  const isUniformReleasesTab = tabParam === 'uniform-releases'
  const isDocumentsTab = tabParam === 'documents'
  const isAwolCasesTab = tabParam === 'awol-cases'
  const isAccessibilityTab = tabParam === 'accessibility'
  const isOffensesTab = tabParam === 'offenses'

  // Each panel carries a constant key: EmployeeProfile renders these props among siblings, and React
  // warns about a missing key when one is still streaming (it cannot mark it as a static child).
  let deviationsPanel: React.ReactNode = null
  let dutyPatternPanel: React.ReactNode = null
  let movementHistoryPanel: React.ReactNode = null
  let siteHistoryPanel: React.ReactNode = null
  let dutyHistoryPanel: React.ReactNode = null
  let disciplinePanel: React.ReactNode = null
  let workExperiencePanel: React.ReactNode = null
  let appraisalsPanel: React.ReactNode = null
  let backgroundInvestigationPanel: React.ReactNode = null
  let uniformReleasesPanel: React.ReactNode = null
  let documentsPanel: React.ReactNode = null
  let awolPanel: React.ReactNode = null
  let accessibilityPanel: React.ReactNode = null
  let offensesPanel: React.ReactNode = null
  if (isDeviationsTab) {
    const { periodStart, periodEnd } = defaultDeviationsPeriod(sp)
    deviationsPanel = (
      <Suspense key="deviations" fallback={<PanelSkeleton lines={6} />}>
        <DeviationsPanel guardId={id} periodStart={periodStart} periodEnd={periodEnd} />
      </Suspense>
    )
  } else if (isDutyPatternTab) {
    const focusDate = defaultDutyPatternFocusDate(sp.around)
    dutyPatternPanel = (
      <Suspense key="duty-pattern" fallback={<PanelSkeleton lines={10} />}>
        <DutyPatternPanel guardId={id} focusDate={focusDate} isAdmin />
      </Suspense>
    )
  } else if (isMovementHistoryTab) {
    const yearNow = Number(getRequestTodayPHT().slice(0, 4))
    const selectedYear = Number.isFinite(Number(sp.mh_year)) ? Number(sp.mh_year) : yearNow
    const hrefForYear = (y: number) => `?tab=movement-history&mh_year=${y}`
    movementHistoryPanel = (
      <Suspense key="movement-history" fallback={<PanelSkeleton lines={8} />}>
        <MovementHistoryTab guardId={id} selectedYear={selectedYear} hrefForYear={hrefForYear} />
      </Suspense>
    )
  } else if (isSiteHistoryTab) {
    siteHistoryPanel = (
      <Suspense key="site-history" fallback={<PanelSkeleton lines={4} />}>
        <SiteHistoryTab guardId={id} />
      </Suspense>
    )
  } else if (isDutyHistoryTab) {
    const yearNow = Number(getRequestTodayPHT().slice(0, 4))
    const selectedYear = Number.isFinite(Number(sp.dh_year)) ? Number(sp.dh_year) : yearNow
    const requestedPage = Number(sp.dh_page)
    const selectedPage = Number.isFinite(requestedPage) && requestedPage >= 1 ? requestedPage : 1
    const hrefForYear = (y: number) => `?tab=duty-history&dh_year=${y}`
    const hrefForPage = (p: number) => `?tab=duty-history&dh_year=${selectedYear}&dh_page=${p}`
    dutyHistoryPanel = (
      <Suspense key="duty-history" fallback={<PanelSkeleton lines={8} />}>
        <DutyHistoryTab
          guardId={id}
          selectedYear={selectedYear}
          selectedPage={selectedPage}
          hrefForYear={hrefForYear}
          hrefForPage={hrefForPage}
        />
      </Suspense>
    )
  } else if (isDisciplineTab) {
    disciplinePanel = (
      <Suspense key="discipline" fallback={<PanelSkeleton lines={6} />}>
        <DisciplineInformationTab
          employeeId={id}
          showIssueForm={sp.issue === '1'}
          showMemoForm={sp.memo === '1'}
        />
      </Suspense>
    )
  } else if (isWorkExperienceTab) {
    workExperiencePanel = (
      <Suspense key="work-experience" fallback={<PanelSkeleton lines={6} />}>
        <WorkExperienceTab employeeId={id} currentEmployeeId={id} showForm={sp.add === '1'} />
      </Suspense>
    )
  } else if (isAppraisalsTab) {
    appraisalsPanel = (
      <Suspense key="appraisals" fallback={<PanelSkeleton lines={6} />}>
        <AppraisalsTab employeeId={id} showForm={sp.add === '1'} />
      </Suspense>
    )
  } else if (isBgInvestigationTab) {
    backgroundInvestigationPanel = (
      <Suspense key="background-investigation" fallback={<PanelSkeleton lines={6} />}>
        <BackgroundInvestigationTab employeeId={id} showForm={sp.add === '1'} />
      </Suspense>
    )
  } else if (isUniformReleasesTab) {
    uniformReleasesPanel = (
      <Suspense key="uniform-releases" fallback={<PanelSkeleton lines={6} />}>
        <UniformReleasesTab employeeId={id} showForm={sp.add === '1'} />
      </Suspense>
    )
  } else if (isDocumentsTab) {
    documentsPanel = (
      <Suspense key="documents" fallback={<PanelSkeleton lines={6} />}>
        <DocumentsTab employeeId={id} />
      </Suspense>
    )
  } else if (isAwolCasesTab) {
    // AWOL cases for this employee (read-only profile history block, PR9).
    const sbAwol: any = createAdminClient()
    const [awolCasesRes, awolAccess, iasLinkRes] = await Promise.all([
      sbAwol
        .from('awol_cases')
        .select(
          'id, current_notice_sequence, reason, reason_clause, last_duty_date, ao_control_no, detection_reason, hold_state, confirmed_at, closed_at, closing_movement_id, outcome, created_at, awol_notices(sequence, date_sent, registry_receipt_no, delivery_status, pdf_path, proof_path, address_snapshot, returned_at, returned_reason, returned_resolution, resolution_note, resolved_at, resolved_by, awol_notice_remails(id, batch_id, requested_at, remailed_at, registry_receipt_no, pdf_path, address_snapshot))',
        )
        .eq('employee_id', id)
        .order('created_at', { ascending: false }),
      getAdminAccess(),
      sbAwol.from('ias_records').select('id, blotter_case_no, source_id').eq('source_type', 'awol_case').eq('guard_id', id),
    ])
    // A failed read must not read as "No AWOL cases on record." (and must not drop the repeat-AWOL badge): the tab shows an alert instead.
    const awolLoadFailed = readFailed(awolCasesRes) || readFailed(iasLinkRes)
    const raw = (awolLoadFailed ? [] : awolCasesRes.data ?? []) as RawCase[]
    const awolPriorCount = countPriorRealAwol(raw as any)
    const canViewLetters = canViewSection(awolAccess, 'deployment')

    // Resolve write-off resolver UUIDs → display names (batched; a handful at most).
    const resolverIds = collectResolverIds(raw)
    const resolverNames: Record<string, string> = {}
    if (resolverIds.length > 0) {
      const rows = await selectInChunks<{ id: string; full_name: string | null }>(
        resolverIds,
        (chunk) => sbAwol.from('profiles').select('id, full_name').in('id', chunk),
      )
      for (const r of rows) if (r.full_name) resolverNames[r.id] = r.full_name
    }

    // Merge in linked discipline (IAS) records for this guard's AWOL-sourced cases.
    const iasByCase = mapIasRowsToLinks(
      (iasLinkRes.data ?? []) as { id: string; source_id: string | null; blotter_case_no: string | null }[],
    )
    const awolHistories = buildAllCaseHistories(raw).map((h) => ({ ...h, linkedIas: iasByCase.get(h.id) ?? null }))

    awolPanel = (
      <AwolCasesTab key="awol"
        cases={awolHistories}
        priorCount={awolPriorCount}
        guardId={id}
        resolverNames={resolverNames}
        canViewLetters={canViewLetters}
        loadFailed={awolLoadFailed}
      />
    )
  } else if (isAccessibilityTab) {
    // Accessibility read-only profile block (PR4, mirrors the AWOL block above).
    const sbA: any = createAdminClient() // eslint-disable-line @typescript-eslint/no-explicit-any
    const [empRes, countRes, addressHistory] = await Promise.all([
      sbA.from('employees').select('user_id, linked_user_ids, guard_code').eq('id', id).maybeSingle(),
      sbA.from('accessibility_reports').select('id', { count: 'exact', head: true }).eq('employee_id', id),
      // the address-check log (no address, no note): behind the requireAdmin() gate at the top of this page
      loadAddressCheckHistory(sbA, id),
    ])
    const emp = empRes.data
    const count = countRes.count
    // A failed read must not read as "Never confirmed · Overdue · 0 reports".
    // A head-count reply with no count is unavailable too (as in lib/accessibility/loader.ts), never a confirmed zero.
    let statusFailed = accessibilityStatusFailed(empRes, countRes)
    const userIds = [emp?.user_id, ...(emp?.linked_user_ids ?? [])].filter(Boolean)
    let lastAt: string | null = null
    if (userIds.length) {
      const profsRes = await sbA.from('profiles').select('last_accessibility_at').in('id', userIds)
      if (readFailed(profsRes)) statusFailed = true
      lastAt = ((profsRes.data ?? []) as Array<{ last_accessibility_at: string | null }>)
        .map((p) => p.last_accessibility_at).filter(Boolean).sort().at(-1) ?? null
    }
    accessibilityPanel = (
      <AccessibilityTab key="accessibility" lastAt={lastAt} reportCount={count ?? 0} guardCode={emp?.guard_code ?? null} travel={travel} addressHistory={addressHistory} statusFailed={statusFailed} />
    )
  } else if (isOffensesTab) {
    const [offenseRows, offensesAccess] = await Promise.all([
      listEmployeeOffenses(id),
      getAdminAccess(),
    ])
    const canEdit = canEditSection(offensesAccess, 'human-resources')
    const editRow = sp.edit ? (offenseRows?.find((r) => r.id === sp.edit) ?? null) : null
    offensesPanel = (
      <Suspense key="offenses" fallback={<PanelSkeleton lines={6} />}>
        <OffensesTab
          employeeId={id}
          rows={offenseRows}
          canEdit={canEdit}
          showForm={sp.add === '1'}
          editRow={editRow}
        />
      </Suspense>
    )
  }

  // Employment episodes timeline (joins through person_group_id so the
  // 3 typo-pair cases ([name removed]↔[name removed] etc.) render both records' episodes),
  // batched with the Guard-experience PR2 reads: prior-employment rows
  // (Employment-tab card) + this guard's interval-merged day-sums (header chip)
  // from v_guard_experience_days. Experience reads are guard-only — matches the
  // experience model's population. The view now exposes has_usable_start
  // directly (mirrors the experience-facts RPC's unknown-band verdict) so
  // there's no TS-side mirror of that rule to drift from the SQL.
  const isGuardEmployee = (employee.employee_type as string | null) === 'guard'
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sbExp: any = createAdminClient()
  const [episodes, priorEmployment, serviceAwards, hrAccess, expRes, coachingHrefs] = await Promise.all([
    loadEmployeeEpisodes(id),
    isGuardEmployee
      ? listPriorEmployment(id).catch((e: unknown) => {
          // Additive card — a transient read failure must not take down the
          // whole profile page. null = failed: the card says it couldn't load
          // (an empty list would read as "No previous employment on file").
          console.error('[employee-profile] prior-employment read failed', e)
          return null
        })
      : Promise.resolve([] as PriorEmploymentRow[]),
    isGuardEmployee
      ? listServiceAwards(id).catch((e: unknown) => {
          // Same additive-card contract as prior-employment above — a
          // transient read failure must not take down the whole profile.
          console.error('[employee-profile] service-awards read failed', e)
          return [] as ServiceAwardRow[]
        })
      : Promise.resolve([] as ServiceAwardRow[]),
    getAdminAccess(),
    isGuardEmployee
      ? sbExp.from('v_guard_experience_days').select('ew_days, outside_days, has_usable_start').eq('employee_id', id).maybeSingle()
      : Promise.resolve({ data: null }),
    // 'UIR AI coaching →' (a guard) and 'CI AI coaching →' (an SA) shortcuts for an eligible viewer only; started with the
    // rest, never throws, null hides the link. One tested function so the page's wiring is covered (coaching-href.test.ts).
    profileCoachingHrefs(employee.employee_type as string | null, id),
  ])
  const { coachingHref, ciCoachingHref } = coachingHrefs
  const canEditHr = canEditSection(hrAccess, 'human-resources')
  // The header status pill files a movement (adminSubmitMovement → requireSectionEdit('deployment')).
  const canFileMovement = canEditSection(hrAccess, 'deployment')
  // Separate key: the "Invite to training" shortcut calls sendTrainingInvite,
  // which gates on requireSectionEdit('training') — the key follows the
  // ACTION's own gate, not the page it renders on (the #890 ruling). Same
  // cached snapshot, so this costs nothing extra.
  const canEditTraining = canEditSection(hrAccess, 'training')
  // Mirrors changeEmployeeRole's second gate: a detachment slot from Change role also needs 'clients' edit.
  const canAddSlot = canEditSection(hrAccess, 'clients')
  let headerExperience: { ewYears: number; outsideYears: number } | null = null
  const expRow = (expRes as { data: { ew_days: number; outside_days: number; has_usable_start: boolean } | null }).data
  if (expRow && expRow.has_usable_start) {
    headerExperience = {
      ewYears: expRow.ew_days / DAYS_PER_YEAR,
      outsideYears: expRow.outside_days / DAYS_PER_YEAR,
    }
  }

  // Header "letter returned" marker (PR9): true when the guard's OPEN AWOL case
  // has an unresolved bounce. This runs UNCONDITIONALLY on every profile view
  // (any tab), so the select is trimmed to only the columns anyOpenCaseBounced →
  // caseBounced actually reads: the case's closed_at, and per notice sequence,
  // date_sent, delivery_status, returned_resolution, returned_at. (The AWOL tab
  // branch above fetches the full shape because it renders the whole history.)
  // If caseBounced ever reads a new field, add it here too or the header marker
  // will silently diverge from the tab's "address bounced" chip.
  let awolLetterReturned = false
  {
    const sbHdr: any = createAdminClient()
    const { data: openCaseRows } = await sbHdr
      .from('awol_cases')
      .select(
        'id, closed_at, awol_notices(sequence, date_sent, delivery_status, returned_resolution, returned_at)',
      )
      .eq('employee_id', id)
      .is('closed_at', null)
    awolLetterReturned = anyOpenCaseBounced((openCaseRows ?? []) as RawCase[])
  }

  // PR12 header chip: "Rehired after permanent AWOL" — derived, never stored.
  // Only for guards back in play (not in a terminal status).
  let rehiredAfterAwol = false
  let rehireChipHref: string | null = null
  try {
    if (isRehireContext(employee.status as string)) {
      const flags = await loadRehireFlags(createAdminClient(), [id])
      const f = flags.get(id)
      if (f?.flagged) {
        rehiredAfterAwol = true
        const latest = f.evidence[0]
        rehireChipHref = latest?.iasLink
          ? `/dashboard/admin/discipline-cases?case=${latest.iasLink.id}`
          : `/dashboard/admin/human-resources/employees/${id}?tab=awol-cases`
      }
    }
  } catch { /* advisory chip — never break the profile */ }

  // Header "boomerang" chip: the current stint began within 6 months of the
  // previous terminal exit (lib/experience/boomerang.ts — the Experience
  // page's KPI definition, applied to this one guard). Derived from the
  // already-loaded episode list (cross-person_group_id, so a return recorded
  // on a typo-pair sibling row still counts); guards only, and never for a
  // terminal status — a lingering open episode on a permanent-out row is a
  // data problem, not a return.
  const boomerangReturn: BoomerangStint | null =
    isGuardEmployee && !isPermanentOutStatus(employee.status as string) && episodes
      ? boomerangStint(episodes)
      : null

  // Effective detachment: current assignment, else last CLOSED episode's
  // detachment (Bug ③ Option-2 — terminal employees have detachment_id
  // cleared; episodes are the durable last-posting source). Restrict to THIS
  // employee's own episodes — loadEmployeeEpisodes also returns typo-pair
  // siblings' episodes via person_group_id.
  // A failed episodes read (null) leaves no last-posting fallback.
  const ownLastClosed = episodes ? pickLastClosedDetachment(episodes.filter((ep) => ep.employee_id === id)) : null
  const effectiveDetachmentId: string | null =
    (employee.detachment_id as string | null) ?? ownLastClosed?.detachment_id ?? null
  const effectiveDetachmentName: string =
    (employee.detachments?.name as string | undefined) ?? ownLastClosed?.detachment_name ?? ''

  // Roster shortcut href — resolves to the supervisors-portal/roster URL
  // for the employee's detachment, expanded to all detachments under the
  // same Detachment Commander (→ ?dets=<csv>). Effective: falls back to the
  // last closed episode's detachment for terminal employees.
  const rosterHref = await getRosterHrefForEmployee(supabase, effectiveDetachmentId)

  // Reclassification history (promote/demote events) for the profile timeline.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  // Supervisor records (role changes, position history) are for viewers of Clients or Human Resources.
  const canViewRecords = !!hrAccess?.isAdmin && (canViewSection(hrAccess, 'clients') || canViewSection(hrAccess, 'human-resources'))
  const reclassificationsRead = canViewRecords
    ? await (supabase as any)
      .from('employee_classification_changes')
      .select('id, from_type, to_type, direction, reason, changed_at')
      .eq('employee_id', id)
      .order('changed_at', { ascending: false })
    : { data: [], error: null }
  const reclassificationsFailed = readFailed(reclassificationsRead)
  if (reclassificationsFailed) console.error('[employee-profile] role changes read failed', { error: reclassificationsRead.error })
  const reclassificationsRaw = reclassificationsRead.data
  const reclassifications: Array<{
    id: string
    from_type: string
    to_type: string
    direction: string
    reason: string | null
    changed_at: string
  }> = reclassificationsRaw ?? []

  // The off-duty banner (spec 5.7) adds its waiting-for-HR note while a licence renewal is in review. Read only when the banner can show.
  const todayForBanner = getRequestTodayPHT()
  const licenceInReview = shouldBeOffDuty({ status: employee.status ?? '', licenceExpiryDate: employee.license_expiry_date ?? null, today: todayForBanner })
    ? await loadLicenceRenewalInReview(supabase as any, id)
    : false

  return (
    <div className="p-6">
      <span
        data-recent-label={employee.full_name ?? ''}
        className="hidden"
        aria-hidden="true"
      />
      <EmployeeProfile
        employee={employee}
        detachmentName={effectiveDetachmentName}
        effectiveDetachmentId={effectiveDetachmentId}
        rosterHref={rosterHref}
        dependents={dependents ?? []}
        contacts={contacts ?? []}
        dependentsFailed={dependentsFailed}
        contactsFailed={contactsFailed}
        employmentHistory={history ?? []}
        lastReport={lastReport ?? null}
        nonConformingTags={nonConformingTags}
        nonConformingTagsFailed={!!tagsErr}
        disciplineSummary={disciplineSummary}
        profileFacts={profileFacts}
        headChip={headChip}
        supervisorProfile={supervisorProfile}
        supervisorLicenseRecord={supervisorLicenseRecord}
        supervisorSites={supervisorSites}
        supervisorTrainings={supervisorTrainings}
        supervisorAuditTimeline={
          showProfile ? <SupervisorProfileAuditTimeline key="supervisor-audit" employeeId={id} /> : null
        }
        supervisorAllowanceSummary={
          showProfile ? <AllowanceAcrossDetachmentsClient key="supervisor-allowance" employeeId={id} /> : null
        }
        supervisorComplianceStats={complianceStats}
        supervisorReadFailed={supervisorReadFailed}
        supervisorSitesFailed={supervisorSitesFailed}
        initialTab={sp.tab ?? null}
        lastAction={lastAction}
        lastActionFailed={lastActionFailed}
        lastEdit={lastEdit}
        editHistoryPanel={<EmployeeEditHistory key="edit-history" employeeId={id} page={editHistoryPage} />}
        currentAoMovementId={currentAoMovementId}
        coachingHref={coachingHref}
        ciCoachingHref={ciCoachingHref}
        deviationsPanel={deviationsPanel}
        dutyPatternPanel={dutyPatternPanel}
        movementHistoryPanel={movementHistoryPanel}
        siteHistoryPanel={siteHistoryPanel}
        dutyHistoryPanel={dutyHistoryPanel}
        disciplinePanel={disciplinePanel}
        workExperiencePanel={workExperiencePanel}
        appraisalsPanel={appraisalsPanel}
        backgroundInvestigationPanel={backgroundInvestigationPanel}
        uniformReleasesPanel={uniformReleasesPanel}
        documentsPanel={documentsPanel}
        awolPanel={awolPanel}
        accessibilityPanel={accessibilityPanel}
        awolLetterReturned={awolLetterReturned}
        rehiredAfterAwol={rehiredAfterAwol}
        rehireChipHref={rehireChipHref}
        boomerangReturn={boomerangReturn}
        offensesPanel={offensesPanel}
        disciplineCases12mo={disciplineCases12mo ?? 0}
        disciplineCases12moFailed={disciplineCases12moFailed}
        episodes={episodes}
        reclassifications={reclassifications}
        reclassificationsFailed={reclassificationsFailed}
        positionHistory={showProfile && canViewRecords ? (
          <PositionHistory
            key="position-history"
            employeeId={id}
            joinedOn={(employee.start_date as string | null) ?? null}
            today={todayForBanner}
            supervisorRecord={employee.employee_type === 'supervisor' || employee.employee_type === 'sa'}
            canEdit={canEditHr}
          />
        ) : null}
        promotionOrders={showProfile && canViewPromotionOrders(hrAccess) ? (
          <EmployeeOrders
            key="promotion-orders"
            employeeId={id}
            materialsView={!!hrAccess && passesSectionView(hrAccess, 'materials')}
          />
        ) : null}
        priorEmployment={priorEmployment}
        serviceAwards={serviceAwards}
        canEditHr={canEditHr}
        canFileMovement={canFileMovement}
        canEditTraining={canEditTraining}
        canAddSlot={canAddSlot}
        isSuperAdmin={!!hrAccess?.isSuperAdmin}
        headerExperience={headerExperience}
        headerTravelGrade={headerTravelGrade}
        linkedAccounts={linkedAccounts}
        claimCandidates={claimCandidates}
        arrivalOverlay={arrivalOverlay}
        trainings={trainings}
        trainingFailed={trainingFailed}
        recert={recertSummary}
        certifications={certifications}
        curriculumCerts={curriculumCerts}
        userId={authUser?.id}
        // Server-computed — never derive from Date.now() inside a client
        // component (ProfileHeaderCard's tenure line), or the server HTML
        // and the device clock can disagree and fail hydration.
        nowMs={getRequestNow()}
        // Server-computed PHT calendar date — Years of Service / Age / tenure
        // computations thread this down rather than reading the clock during
        // render (same hydration-safety reason as nowMs above).
        today={todayForBanner}
        licenceInReview={licenceInReview}
      />
    </div>
  )
}

function PanelSkeleton({ lines }: { lines: number }) {
  return (
    <div className="bg-white rounded-lg border border-gray-200 p-6 space-y-3 animate-pulse">
      <div className="h-5 w-48 bg-gray-200 rounded" />
      {Array.from({ length: lines }).map((_, i) => (
        <div key={i} className="h-4 w-full bg-gray-100 rounded" />
      ))}
    </div>
  )
}
