'use server'

import { isCanonicalMediaLink, parseMediaRef } from '@/lib/storage/media-ref'
import { retiredRefMessage } from '@/lib/storage/retired-ref-error'
import { safeExtension } from '@/lib/storage/safe-extension'
import { createClient } from '@/lib/supabase/server'
import { revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'
import { notifyFiledAfterWrite } from '@/lib/augmentation/notify'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { activeRoles, getMyProfileRead, requireSupervisorOrAdmin, assertDetachmentAccess } from '@/lib/auth'
import { isAdminRole } from '@/lib/roles'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { throwSignedOut, isSignedOutRejection } from '@/lib/auth/signed-out'
import { validateTenantName, validateJrfSignedOn } from '@/lib/augmentation/tenant-jrf'
import { PORTAL_BASE, portalScopeHref, readPortalScope } from '@/components/nav/portal-nav-config'
import { ROLE_CHECK_RETRY } from '@/lib/soundoff/soundoff-inspection-routes'
import { isOwnStorageUrl } from '@/lib/storage/own-storage-url'

const FORBIDDEN = 'Forbidden: supervisor or admin role required' // the message requireSupervisorOrAdmin throws

async function uploadPhotos(
  supabase: any,
  userId: string,
  files: File[],
): Promise<string[]> {
  const urls: string[] = []
  for (const file of files) {
    if (!file || file.size === 0) continue
    const ext = safeExtension(file, 'jpg')
    const path = `daily-reports/${userId}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`
    const { error } = await supabase.storage.from('photos').upload(path, file, { contentType: file.type })
    if (error) continue
    const { data } = supabase.storage.from('photos').getPublicUrl(path)
    if (data?.publicUrl) urls.push(data.publicUrl)
  }
  return urls
}

// Redirect target after a successful (or idempotently-replayed) submit —
// `filed=1` + the just-filed range flags the "file another for this site"
// banner on the hub page and lets it prefill a quick repeat.
//
// It takes the portal scope because the scope LIVES in the URL: a hand-built
// `?det=…` here silently dropped the supervisor / client / view-as axes and
// the header came back blank after every filing.
function filedRedirectUrl(
  scope: Record<string, string | undefined>,
  detachmentId: string,
  reportDate?: string | null,
  endDate?: string | null,
): string {
  return portalScopeHref(`${PORTAL_BASE}/daily-reports`, scope, {
    det: detachmentId,
    filed: '1',
    start: reportDate ?? undefined,
    end: endDate ?? undefined,
  })
}

export async function submitAugmentationReport(formData: FormData) {
  // Role gate: this 'use server' export is its own POST endpoint, and until
  // now it only checked auth.getUser() ("is signed in"), not role. Any
  // signed-in account — including a plain guard — could insert an
  // augmentation_reports row for any detachmentId / augmentingGuardId /
  // coveredGuardId with arbitrary hours: a fabricated overtime claim that
  // lands in the admin review queue and fires a real admin notification
  // (notifyFiledAfterWrite below). Same idiom as submitGuardMovement /
  // justifyViolation.
  //
  // Detachment-scope check (below, once `detachmentId` is parsed): the role
  // gate alone only proves "supervisor or admin", not "supervisor of THIS
  // site" — a signed-in supervisor could still file an augmentation report
  // (and the real notification it fires) against any detachmentId sent in
  // the FormData, for a site outside their own detachment_supervisors
  // assignments. Closed via assertDetachmentAccess, which admits admins
  // unconditionally.
  //
  // The role is decided from ONE profile read this action holds (mirrors callerGate in lib/beyond-12/actions.ts): a failed read is
  // "could not verify" (retryable: the offline replay keeps the item), never a Forbidden the replay would file as permanent (#2196).
  // The signed-in check comes first: with no verified user the profile read answers { profile: null, readFailed: false }, which is a
  // sign-out for the offline replay (retryable), not a Forbidden it would file as permanent (#2196, same order as fileBeyond12).
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) throwSignedOut() // offline form: the queue keeps the item and retries after sign-in (#2053)
  const { profile, readFailed: profileReadFailed } = await getMyProfileRead()
  if (profileReadFailed) return { ok: false, ...ROLE_CHECK_RETRY }
  const roles = activeRoles(profile)
  if (!isAdminRole(roles) && !roles.includes('supervisor')) throw new Error(FORBIDDEN)
  let access: Awaited<ReturnType<typeof requireSupervisorOrAdmin>>
  try {
    access = await requireSupervisorOrAdmin()
  } catch (error) {
    // The role was just confirmed, so a Forbidden here is its own re-read failing (or the role revoked in between): retry decides again.
    if (error instanceof Error && error.message === FORBIDDEN) return { ok: false, ...ROLE_CHECK_RETRY }
    throw error
  }

  // RBAC v2: requireSupervisorOrAdmin proves the role; requireSectionEdit
  // narrows WHICH admin (reports-supervisor is this page's section key).
  // Supervisors pass through requireSectionEdit untouched — this constrains
  // admins only. A failed profile read comes back with retryAfter; a thrown
  // failure of the restrictions read is a failed read too, so it is retryable.
  let rbacGate: Awaited<ReturnType<typeof requireSectionEdit>>
  try {
    rbacGate = await requireSectionEdit('reports-supervisor')
  } catch (error) {
    if (isSignedOutRejection(error)) throw error
    console.error('[augmentation] section gate read failed', { error })
    return { ok: false, ...ROLE_CHECK_RETRY }
  }
  if (!rbacGate.ok) return { ok: false, error: rbacGate.error, retryAfter: rbacGate.retryAfter }


  const detachmentId = (formData.get('detachmentId') as string) || ''
  const scope = readPortalScope(formData)
  // A failed scope read leaves detachmentIds [] — "could not verify" (retryable: the offline replay keeps the item), never "not assigned" (#2196).
  if (access.readFailed) return { ok: false, ...ROLE_CHECK_RETRY }
  if (!(await assertDetachmentAccess(access, detachmentId))) {
    return { ok: false, error: 'You are not assigned to this detachment.' }
  }

  const clientSubmissionId = (formData.get('client_submission_id') as string) || null
  if (clientSubmissionId) {
    const { data: existing } = await (supabase as any)
      .from('augmentation_reports').select('id, report_date, end_date').eq('client_submission_id', clientSubmissionId).maybeSingle()
    if (existing) {
      revalidatePath('/dashboard/supervisors-portal/daily-reports')
      redirect(filedRedirectUrl(scope, detachmentId, existing.report_date, existing.end_date))
    }
  }

  // Rate limit: 75/hr per supervisor. Filed from the field and registered as the
  // 'augmentation' offline replay handler (lib/offline/register-handlers.ts), so
  // a reconnecting phone can drain a queued burst. Shares the exception-report
  // bucket with Beyond-12-Hours (see field_report_submit in
  // lib/rate-limit/limits.ts) rather than a payroll-critical one. Gated after the
  // idempotency short-circuit so a replay stays a free no-op, and before the
  // photo upload below so a rejected submit doesn't waste storage.
  const limit = await gate('field_report_submit', `user:${user.id}`, { userId: user.id })
  if (!limit.allowed) {
    // code + retryAfter: the offline replay keeps a rate-limited report queued and holds the rest of its backlog (#304); the form shows only `error`.
    const refused = rateLimitError(limit, 'field_report_submit')
    return { ok: false, error: refused.message, code: refused.error, retryAfter: refused.retryAfter }
  }

  const reportDate = String(formData.get('reportDate') ?? '')
  const endDateRaw = String(formData.get('endDate') ?? '')
  const endDate = endDateRaw || reportDate
  const shift = String(formData.get('shift') ?? 'day')
  const augmentingGuardId = String(formData.get('augmentingGuardId') ?? '')
  const coveredGuardId = String(formData.get('coveredGuardId') ?? '')
  const reason = String(formData.get('reason') ?? '')
  const hoursRaw = String(formData.get('hours') ?? '')
  const guardsCountRaw = String(formData.get('guards_count') ?? '')
  const guardsCount = guardsCountRaw ? Number(guardsCountRaw) : 1
  const reportKind = String(formData.get('report_kind') ?? 'augmentation')
  const isReduction = reportKind === 'temporary_reduction'
  const photos = formData.getAll('photos') as File[]

  if (reportKind !== 'augmentation' && reportKind !== 'temporary_reduction') {
    return { ok: false, error: 'Invalid report kind' }
  }
  // A temporary reduction has no augmenting guard (guards_count = posts to reduce);
  // only the augmentation kind requires an augmenting guard.
  if (!detachmentId || !reportDate || !reason || (!isReduction && !augmentingGuardId)) {
    return { ok: false, error: 'Missing fields' }
  }
  if (endDate < reportDate) return { ok: false, error: 'End date cannot be before the start date' }
  if (!Number.isFinite(guardsCount) || guardsCount < 1) return { ok: false, error: 'Invalid guards count' }
  const hours = hoursRaw ? Number(hoursRaw) : null
  // Mirrors augmentation_reports_hours_check (20260924120000): approval copies
  // this into idof_entries.hours_per_day, so a per-guard day outside (0, 24] is
  // never real.
  if (hours !== null && (!Number.isFinite(hours) || hours <= 0 || hours > 24)) {
    return { ok: false, error: 'Hours must be more than 0 and at most 24' }
  }

  // Tenant / JRF (20260925100000) — both optional, mirrors the DB CHECKs.
  // Blank is normal (not every detachment uses JRFs); never required here.
  const tenantResult = validateTenantName(formData.get('tenantName') as string | null)
  if (!tenantResult.ok) return { ok: false, error: tenantResult.error }
  const jrfResult = validateJrfSignedOn(formData.get('jrfSignedOn') as string | null, reportDate)
  if (!jrfResult.ok) return { ok: false, error: jrfResult.error }

  // Photos: prefer browser-direct URLs (`photo_urls` JSON array). Fall back
  // to legacy server-side multipart upload if the form still ships files.
  let photoUrls: string[] = []
  const photoUrlsJson = formData.get('photo_urls') as string | null
  if (photoUrlsJson) {
    // Browser-direct uploads hand us the url, so it is client input: keep only
    // objects on our own Storage. An admin's evidence-PDF export later fetches
    // these server-side (lib/ddo/pdf/images.ts) — anything else would be SSRF.
    try { const arr = JSON.parse(photoUrlsJson); if (Array.isArray(arr)) photoUrls = arr.filter((s: unknown): s is string => typeof s === 'string' && ((isOwnStorageUrl(s) && s.includes('/object/public/') && parseMediaRef(s) !== null) || isCanonicalMediaLink(s))) } catch { /* fall through */ }
  }
  if (photoUrls.length === 0) photoUrls = await uploadPhotos(supabase, user.id, photos)

  const { data: inserted, error } = await (supabase as any).from('augmentation_reports').insert({
    submitted_by: user.id,
    detachment_id: detachmentId,
    report_date: reportDate,
    end_date: endDate,
    shift,
    augmenting_guard_id: isReduction ? null : (augmentingGuardId || null),
    covered_guard_id: isReduction ? null : (coveredGuardId || null),
    reason,
    hours,
    guards_count: guardsCount,
    report_kind: reportKind,
    photo_urls: photoUrls,
    client_submission_id: clientSubmissionId,
    tenant_name: tenantResult.value,
    jrf_signed_on: jrfResult.value,
  }).select('id').single()
  if (error) {
    if ((error as { code?: string }).code === '23505') {
      revalidatePath('/dashboard/supervisors-portal/daily-reports')
      redirect(filedRedirectUrl(scope, detachmentId, reportDate, endDate))
    }
    return { ok: false, error: retiredRefMessage(error) ?? error.message }
  }

  // Fire-and-forget "filed" notice to admins — cheaply thread the detachment
  // + guard names for the notification body. Never blocks the redirect.
  // A reduction has no augmenting guard; label it by the post count instead.
  const [{ data: detRow }, { data: guardRow }] = await Promise.all([
    (supabase as any).from('detachments').select('name').eq('id', detachmentId).maybeSingle(),
    isReduction
      ? Promise.resolve({ data: null })
      : (supabase as any).from('employees').select('full_name').eq('id', augmentingGuardId).maybeSingle(),
  ])
  void notifyFiledAfterWrite({
    reportId: (inserted as { id: string }).id,
    detachmentId,
    detachmentName: (detRow as { name: string } | null)?.name ?? 'Unknown site',
    guardName: isReduction
      ? `Reduction of ${guardsCount} post${guardsCount === 1 ? '' : 's'}`
      : ((guardRow as { full_name: string } | null)?.full_name ?? 'Guard'),
    tenantName: tenantResult.value,
    jrfSignedOn: jrfResult.value,
  })

  revalidatePath('/dashboard/supervisors-portal/daily-reports')
  redirect(filedRedirectUrl(scope, detachmentId, reportDate, endDate))
}
