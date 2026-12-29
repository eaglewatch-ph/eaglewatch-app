'use server'

import { photoAlreadyUsed } from '@/lib/storage/media-duplicates'
import { retiredRefMessage } from '@/lib/storage/retired-ref-error'
import { redirect } from 'next/navigation'
import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { isDuplicateClientSubmission } from '@/lib/supabase/idempotency'
import { findEmployeeIdForUserRead, requireUser } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { canOpenSoundoffInspection, ROLE_CHECK_RETRY } from '@/lib/soundoff/soundoff-inspection-routes'
import { isAdminRole, activeRolesOf } from '@/lib/roles'

const LIST_PATH = '/dashboard/reports/securityassistant/inspection/other'
const PHOTO_REUSED_ERROR = 'This photo was already used for an earlier activity — take a new photo.'

const CATEGORIES = [
  'critical_incident_handling',
  'cctv_review',
  'store_opening',
  'guard_recruitment',
  'errand',
  'police_coordination',
  'dtr_encoding',
  'client_meeting_online',
  'client_meeting_face_to_face',
  'projection_monitoring_encoding',
  'manpower_handling',
  'other',
] as const
type Category = (typeof CATEGORIES)[number]

function str(fd: FormData, key: string): string | null {
  const v = (fd.get(key) as string)?.trim()
  return v || null
}

// authz-ok: self-scoped filer, cross-site target is INTENTIONAL — sa_id /
// submitted_by are derived server-side from the caller's own user.id and are
// never client-supplied. detachment_id IS client-supplied and deliberately NOT
// scope-checked: replaying a getAccessibleDetachmentIds intersection against
// production showed it would reject 100% of sa_inspections_det (35/35) and 40%
// of sa_other_activities (264/663). Five ACTIVE SAs filed those inspections,
// each supervising 11-20 sites, with ZERO overlap between the sites they
// supervise and the sites they inspect; three candidate scope relations
// (detachment_supervisors, sa_store_assignments->store, same-client) all give
// zero matches. Roving cross-site inspection is the workflow, not abuse.
// Restricting it is an ops policy change — it needs a site picker limited to
// the SA's own sites plus an assignment backfill, not a silent server-side
// rejection on a field phone. Measured 2026-08-17; re-measure before revisiting.
export async function submitSAOtherActivity(
  _prev: { error?: string },
  fd: FormData,
): Promise<{ error?: string; code?: string; retryAfter?: number }> {
  const supabase = await createClient()
  // Local JWT verification (getAuthUser via requireUser) instead of a
  // supabase.auth.getUser() network round-trip — this is a role-gated field
  // submission, exactly the class lib/auth.ts documents as safe for local
  // verification (only account edits / impersonation keep the full check).
  // No signed-in user: throw the signed-out Error, never redirect (Next would navigate the tab away and unmount the form, #2034).
  const user = await requireUser({ signedOut: 'throw' })

  const clientSubmissionId = (fd.get('client_submission_id') as string) || null

  // Employee lookup, idempotency probe and role read are independent reads — one
  // parallel round-trip instead of sequential ones (SAs submit from field phones;
  // every serial ~40ms Supabase hop is felt).
  const [employeeLink, existing, { data: profile, error: profileError }] = await Promise.all([
    findEmployeeIdForUserRead(supabase, user.id),
    clientSubmissionId
      ? (supabase as any)
          .from('sa_other_activities').select('id').eq('client_submission_id', clientSubmissionId).maybeSingle()
          .then((r: { data: { id: string } | null }) => r.data)
      : Promise.resolve(null),
    supabase.from('profiles').select('roles, status').eq('id', user.id).maybeSingle<{ roles: string[]; status: string }>(),
  ])
  // Owner decision 2026-10-07: filing an Other Activity is for SAs and the admin
  // tier (edit and delete stay admin-only). Checked BEFORE the replay short-circuit
  // so a refused caller never gets a success redirect, and before any rate-limit
  // spend or insert. Keyed on canOpenSoundoffInspection, never on "is a
  // supervisor": every real SA also carries `supervisor`. A failed profile read is
  // "could not verify", not a refusal: it carries retryAfter, the only result the
  // offline replay handler ('sa-other-activity') retries, so a transient error
  // never drops an SA's queued submission. A missing profile row stays fail-closed.
  if (profileError) return { ...ROLE_CHECK_RETRY }
  if (!canOpenSoundoffInspection(activeRolesOf(profile))) return { error: 'Not allowed.' }
  if (existing) { revalidatePath(LIST_PATH); redirect(`${LIST_PATH}?flash=sa_other_activity_submitted`) }
  // A failed employees read is "could not verify" (retryable), never "no employee linked": after the replay short-circuit, so a
  // submission that already landed stays a success (#2096).
  if (employeeLink.readFailed) return { ...ROLE_CHECK_RETRY }
  const saId = employeeLink.employeeId
  if (!saId) return { error: 'No employee record linked to your account. Ask an admin to link your account.' }
  const sa = { id: saId }

  // Photo-reuse backstop. The same report was filed 2-5 times in a row (195 rows on 65
  // photos in prod), each copy carrying the SAME photo_url but a fresh
  // client_submission_id, so the replay probe above could not see them. A photo belongs to
  // one activity: refuse it for a second one of the same SA. After the replay check on
  // purpose, so a retry of a submission that already landed stays a success no-op. No
  // retryAfter, so the offline replay handler ('sa-other-activity') treats it as permanent.
  // A failed probe is not a refusal: this is a backstop, so it fails open.
  const photoUrl: string | null = (fd.get('photo_url') as string)?.trim() || null
  if (photoUrl) {
    const usedPhoto = await photoAlreadyUsed(photoUrl, (pattern, from, to) => (supabase as any)
      .from('sa_other_activities').select('id, photo_url').eq('sa_id', saId).like('photo_url', pattern)
      .order('id', { ascending: true }).range(from, to))
    if (usedPhoto) return { error: PHOTO_REUSED_ERROR }
  }

  // Rate limit: 75/hr per SA, sharing the inspection bucket — this is the same
  // class of SA field submission as the det/SP inspection forms, filed from the
  // same portal on the same phone, and is likewise an offline replay handler
  // ('sa-other-activity' in lib/offline/register-handlers.ts). Gated after the
  // idempotency short-circuit so a replay stays a free no-op.
  const limit = await gate('inspection_submit', `user:${user.id}`, { userId: user.id })
  if (!limit.allowed) {
    // retryAfter: the offline replay handler keeps a queued submission only on a result carrying it (#2480).
    const refused = rateLimitError(limit, 'inspection_submit')
    return { error: refused.message, code: refused.error, retryAfter: refused.retryAfter }
  }

  const category = str(fd, 'category') as Category | null
  const activityDate = str(fd, 'activity_date')
  const endDate = str(fd, 'end_date') ?? activityDate
  const timeIn = str(fd, 'time_in')
  const timeOut = str(fd, 'time_out')
  if (!category || !CATEGORIES.includes(category)) return { error: 'Category is required.' }
  if (!activityDate) return { error: 'Activity date is required.' }
  if (!timeIn || !timeOut) return { error: 'Time in / time out are required.' }
  if (!endDate || endDate < activityDate) {
    return { error: 'End date cannot be before activity date.' }
  }
  // Same-day must have strictly positive duration; cross-day is fine.
  if (endDate === activityDate && timeIn >= timeOut) {
    return { error: 'For a same-day activity, Time End must be after Time Start. For an overnight activity, set End Date to the next day.' }
  }

  const submittedAtMs = Date.now()
  const startMs = new Date(`${activityDate}T${timeIn}:00+08:00`).getTime()
  const actualMins = Math.max(0, Math.round((submittedAtMs - startMs) / 60_000))

  const lat = fd.get('latitude') as string
  const lng = fd.get('longitude') as string
  const travelMins = fd.get('travel_time_mins') as string
  const spentMins  = fd.get('time_spent_mins') as string

  const { error } = await (supabase as any).from('sa_other_activities').insert({
    sa_id:                   (sa as { id: string }).id,
    submitted_by:            user.id,
    activity_date:           activityDate,
    end_date:                endDate,
    category,
    time_in:                 timeIn,
    time_out:                timeOut,
    detachment_id:           str(fd, 'detachment_id'),
    description:             str(fd, 'description'),
    findings:                str(fd, 'findings'),
    photo_url:               photoUrl,
    latitude:                lat ? Number(lat) : null,
    longitude:               lng ? Number(lng) : null,
    travel_time_mins:        travelMins ? Number(travelMins) : null,
    time_spent_mins:         spentMins ? Number(spentMins) : null,
    actual_time_spent_mins:  actualMins,
    client_submission_id:    clientSubmissionId,
  })

  if (error) {
    if (isDuplicateClientSubmission(error)) {
      revalidatePath(LIST_PATH)
      redirect(`${LIST_PATH}?flash=sa_other_activity_submitted`)
    }
    return { error: retiredRefMessage(error) ?? error.message }
  }
  revalidatePath(LIST_PATH)
  redirect(`${LIST_PATH}?flash=sa_other_activity_submitted`)
}

async function requireAdmin(supabase: Awaited<ReturnType<typeof createClient>>, userId: string) {
  const { data: profile } = await supabase
    .from('profiles').select('roles, status').eq('id', userId).single<{ roles: string[]; status: string }>()
  // Tier, not the literal role: the backing RLS policy is still literal until the RLS admin-tier batch; profiles_elevated_implies_admin keeps them equal meanwhile.
  if (!isAdminRole(activeRolesOf(profile))) throw new Error('Admin only.')
}

export async function deleteOtherActivity(id: string): Promise<{ error?: string }> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')
  try { await requireAdmin(supabase, user.id) } catch { return { error: 'Admin only.' } }
  // requireAdmin() above proves the role; requireSectionEdit is the
  // classification axis on top — it returns { ok: true } for every non-admin,
  // so it only narrows an admin whose classification is read-only on
  // 'reports-sa', the section this page (inspection/other) lives under.
  const sectionGate = await requireSectionEdit('reports-sa')
  if (!sectionGate.ok) return { error: sectionGate.error }

  const { error } = await (supabase as any).from('sa_other_activities').delete().eq('id', id)
  if (error) return { error: error.message }
  revalidatePath(LIST_PATH)
  return {}
}

export async function updateOtherActivity(
  id: string,
  _prev: { error?: string },
  fd: FormData,
): Promise<{ error?: string }> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')
  try { await requireAdmin(supabase, user.id) } catch { return { error: 'Admin only.' } }
  // See deleteOtherActivity for why this pairing and this section key.
  const sectionGate = await requireSectionEdit('reports-sa')
  if (!sectionGate.ok) return { error: sectionGate.error }

  const category = str(fd, 'category') as Category | null
  const activityDate = str(fd, 'activity_date')
  const endDate = str(fd, 'end_date') ?? activityDate
  const timeIn = str(fd, 'time_in')
  const timeOut = str(fd, 'time_out')
  if (!category || !CATEGORIES.includes(category)) return { error: 'Category is required.' }
  if (!activityDate) return { error: 'Activity date is required.' }
  if (!timeIn || !timeOut) return { error: 'Time in / time out are required.' }
  if (!endDate || endDate < activityDate) {
    return { error: 'End date cannot be before activity date.' }
  }
  if (endDate === activityDate && timeIn >= timeOut) {
    return { error: 'For a same-day activity, Time End must be after Time Start.' }
  }

  const travelMins = fd.get('travel_time_mins') as string
  const spentMins  = fd.get('time_spent_mins') as string

  const { error } = await (supabase as any).from('sa_other_activities').update({
    activity_date:    activityDate,
    end_date:         endDate,
    category,
    time_in:          timeIn,
    time_out:         timeOut,
    detachment_id:    str(fd, 'detachment_id'),
    description:      str(fd, 'description'),
    findings:         str(fd, 'findings'),
    travel_time_mins: travelMins ? Number(travelMins) : null,
    time_spent_mins:  spentMins  ? Number(spentMins)  : null,
  }).eq('id', id)

  if (error) return { error: error.message }
  revalidatePath(LIST_PATH)
  redirect(`${LIST_PATH}/${id}`)
}
