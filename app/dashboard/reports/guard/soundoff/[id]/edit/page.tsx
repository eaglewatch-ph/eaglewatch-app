import Link from 'next/link'
import { notFound, redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser, activeRoles } from '@/lib/auth'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { getOwnSiteDetachmentIds } from '@/lib/soundoff/own-site-scope'
import EditGuardSoundoffForm from './EditGuardSoundoffForm'
import StaffSoundoffEditForm from './StaffSoundoffEditForm'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { isAdminRole } from '@/lib/roles'
import { guardSoundoffEditAccess } from '@/lib/soundoff/edit-access'
import { actionWriteDeps, directWriteRight, isStaffRoles, soundoffWriteRight } from '@/lib/soundoff/staff-write-access'
import { UUID_RE } from '@/lib/uuid'
import { loadOwnEmployeeIds } from '@/lib/sa-payroll/own-employees'
import { endEditAccess, endEditWindowEnd, type EndEditStatus } from '@/lib/soundoff/end-edit-window'
import { getPrescribedHoursMatrix, getStorePrescribedHours } from '@/lib/soundoff/prescribed-matrix-cache'
import { getRequestNow } from '@/lib/datetime/request-now'
import { anchorFromSnapshot, loadGuardStartEndRows } from '@/lib/soundoff/edit-lock'

// #3342: the fixed sentence shown when an End can no longer be changed from this form
const END_LOCK_NOTES: Partial<Record<EndEditStatus, string>> = {
  own_record_locked: "You can't change your own End of Duty. Ask another SA or admin.",
  end_locked: 'This End of Duty is locked. Ask your SA to correct it.',
  end_report_linked: 'This End of Duty already has a report. Ask your SA.',
  end_report_pending: "Review the guard's pending report first, then correct the hours.",
}

export const metadata = { title: 'Edit Sound-off' }


export default async function EditGuardSoundoffPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')
  const { id } = await params

  const { data } = await supabase
    .from('guard_soundoffs')
    .select(`
      id, submitted_by, filed_on_behalf, guard_id, type, shift, hours_rendered, detachment_id, submitted_at, updated_at,
      employees!guard_id(full_name)
    `)
    .eq('id', id)
    .is('deleted_at', null)
    .single()

  if (!data) notFound()

  const record = data as unknown as {
    id: string
    submitted_by: string
    filed_on_behalf: boolean | null
    guard_id: string
    type: string
    shift: string | null
    hours_rendered: number | null
    detachment_id: string | null
    submitted_at: string
    updated_at: string | null
    employees: { full_name: string | null } | null
  }

  const { data: profile } = await supabase
    .from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>()
  // Active roles only: an inactive profile has no right over any row.
  const roles = activeRoles(profile)
  const active = profile?.status === 'active'
  // The write right (admin / own report / own site / cover) is the ONE rule the actions enforce. The cheap rights need no
  // read; a staff-derived one reads the anchor with the service role. No service role = no staff right (fail closed).
  const ownSiteIds = active && !isAdminRole(roles) && isStaffRoles(roles)
    ? ((await getOwnSiteDetachmentIds(supabase, false)) ?? [])
    : []
  const identity = { userId: user.id, active, roles, ownSiteIds }
  const direct = directWriteRight(identity, record)
  const right = direct ?? (hasAdminClient()
    ? await soundoffWriteRight(identity, record, actionWriteDeps(supabase, createAdminClient()), 'edit')
    : null)
  // canSave mirrors updateGuardSoundoff exactly (admin tier / own report); canStaffEdit is the reason form
  // (editGuardSoundoffWithReason); supervisors with neither are admitted to VIEW only (see the helper).
  const { canSave, canStaffEdit, canView } = guardSoundoffEditAccess(roles, right === 'own-report', right)

  if (!canView) {
    return (
      <div className="p-6 max-w-md">
        <h1 className="text-xl font-bold text-gray-900 mb-2">Not allowed</h1>
        <p className="text-sm text-gray-500 mb-4">
          You don't have access to change this sound-off.
        </p>
        <Link
          href="/dashboard/reports/guard/soundoff"
          className={`inline-flex items-center text-sm text-blue-600 hover:text-blue-800 font-medium ${TAP_ALWAYS}`}
        >
          ← Back to history
        </Link>
      </div>
    )
  }

  // Detachments — for the picker (excluded terminated, except the record's own store: an auto-closed store still takes
  // corrections for the dates it was served, and the save refuses a date it was not). The duty_* columns let
  // the shift radios show each store's real window, so whoever is correcting a
  // sound-off can see that e.g. a 2PM–12AM post is the NIGHT shift.
  let detQuery = supabase
    .from('detachments')
    .select('id, name, status, duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end')
  detQuery = record.detachment_id && UUID_RE.test(record.detachment_id)
    ? detQuery.or(`status.neq.terminated,id.eq.${record.detachment_id}`)
    : detQuery.neq('status', 'terminated' as never)
  const { data: detRows } = await detQuery.order('name')
  const detachments = (detRows ?? []) as {
    id: string
    name: string
    status?: string
    duty_ds_start: string | null
    duty_ds_end: string | null
    duty_ns_start: string | null
    duty_ns_end: string | null
  }[]

  // Audit history — every prior snapshot of this soundoff, newest first.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: auditRows } = await (supabase as any)
    .from('guard_soundoff_audit')
    .select('id, audited_at, type, shift, hours_rendered, edit_reason_code, edit_reason_detail, last_edited_by, updated_at')
    .eq('soundoff_id', id)
    .order('audited_at', { ascending: false })
  type AuditEntry = {
    id: string; audited_at: string; type: string | null; shift: string | null
    hours_rendered: number | null; edit_reason_code: string | null
    edit_reason_detail: string | null; last_edited_by: string | null
    updated_at: string | null
  }
  const audits: AuditEntry[] = (auditRows ?? []) as AuditEntry[]

  // Resolve editor names.
  const editorIds = Array.from(new Set(audits.map((a) => a.last_edited_by).filter((x): x is string => !!x)))
  const editorNames: Record<string, string> = {}
  if (editorIds.length > 0) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: empRows } = await (supabase as any)
      .from('employees')
      .select('user_id, full_name')
      .in('user_id', editorIds)
    for (const r of (empRows ?? []) as Array<{ user_id: string; full_name: string | null }>) {
      if (r.user_id) editorNames[r.user_id] = r.full_name ?? ''
    }
  }
  const auditHistory = audits.map((a) => ({
    id: a.id,
    auditedAt: a.audited_at,
    priorType: a.type,
    priorShift: a.shift,
    priorHours: a.hours_rendered,
    reasonCode: a.edit_reason_code,
    reasonDetail: a.edit_reason_detail,
    editorName: a.last_edited_by ? editorNames[a.last_edited_by] ?? null : null,
  }))

  // #3342: an End's lock state, from fresh service-role reads (the database re-judges on save). An unreadable answer fails closed.
  let endLock: EndEditStatus | null = null
  let windowEndsAt: string | null = null
  let formDetachments: (typeof detachments[number] & { prescribed_ds?: number | null; prescribed_ns?: number | null })[] = detachments
  if (record.type === 'end' && canSave && direct) {
    if (!hasAdminClient()) {
      endLock = 'end_locked'
    } else {
      const admin = createAdminClient()
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const adminAny = admin as any
      const [own, ext, und] = await Promise.all([
        loadOwnEmployeeIds(admin, user.id),
        adminAny.from('duty_extensions').select('review_status').eq('soundoff_id', id),
        adminAny.from('undertime_reports').select('review_status').eq('soundoff_id', id),
      ])
      if (!own.ok || ext.error || und.error) {
        endLock = 'end_locked'
      } else {
        const statuses = [...(ext.data ?? []), ...(und.data ?? [])].map((r: { review_status: string }) => r.review_status)
        const linkedReports = statuses.some((st: string) => st === 'pending') ? 'pending' : statuses.length > 0 ? 'decided' : 'none'
        const submittedAtMs = Date.parse(record.submitted_at)
        const access = endEditAccess({
          right: direct, material: true, ownsRecord: own.ids.has(record.guard_id), submittedAtMs, nowMs: getRequestNow(),
          linkedReports, storeId: 'any-store', hasReason: true,
        })
        endLock = access === 'ok' ? null : access
        if (endLock === null && direct === 'own-report') {
          windowEndsAt = new Date(endEditWindowEnd(submittedAtMs)).toISOString()
          // The prescribed hours are those of the End's ANCHORED work date (its open Start's day, as the action and the database judge it), not the End's own day: an overnight End can fall on the other side of a post's start / end date.
          const anchor = anchorFromSnapshot(await loadGuardStartEndRows(admin, record.guard_id, record.submitted_at), record)
          if (!anchor) endLock = 'end_locked'
          const matrix = anchor ? await getPrescribedHoursMatrix(adminAny, anchor.workDate) : []
          const byDet = new Map<string, { DS: number | null; NS: number | null }>()
          for (const r of matrix) {
            const cur = byDet.get(r.detachment_id) ?? { DS: null, NS: null }
            if (r.shift === 'DS') cur.DS = Number(r.hours)
            else if (r.shift === 'NS') cur.NS = Number(r.hours)
            byDet.set(r.detachment_id, cur)
          }
          if (anchor) {
            formDetachments = detachments.map((d) => ({ ...d, prescribed_ds: byDet.get(d.id)?.DS ?? null, prescribed_ns: byDet.get(d.id)?.NS ?? null }))
            // The matrix leaves closed stores out, but the save judges this End on its closed store's hours all the same.
            const closedId = detachments.find((d) => d.id === record.detachment_id && d.status === 'terminated')?.id
            if (closedId) {
              const hours = await getStorePrescribedHours(adminAny, closedId, anchor.workDate)
              formDetachments = formDetachments.map((d) => (d.id === closedId ? { ...d, ...hours } : d))
            }
          }
        }
      }
    }
  }

  const recordDetachment = detachments.find((d) => d.id === record.detachment_id)
  const breadcrumbLabel = recordDetachment
    ? `${recordDetachment.name} · ${new Date(record.submitted_at).toLocaleDateString('en-PH', { dateStyle: 'medium', timeZone: 'Asia/Manila' })}`
    : record.employees?.full_name ?? null

  return (
    <div className="p-6 max-w-2xl">
      <BreadcrumbName value={id} label={breadcrumbLabel} />
      <div className="flex items-center gap-1.5 text-xs text-gray-400 mb-4">
        <Link href="/dashboard/reports/guard/soundoff" className={`inline-flex items-center hover:text-gray-600 ${TAP_ALWAYS}`}>
          Sound-off History
        </Link>
        <span>›</span>
        <span className="text-gray-600">{canSave || canStaffEdit ? 'Edit' : 'View'}</span>
      </div>

      <h1 className="text-xl font-bold text-gray-900 mb-1">{canSave || canStaffEdit ? 'Edit Sound-off' : 'Sound-off'}</h1>
      <p className="text-sm text-gray-500 mb-6">
        {canSave
          ? 'Update type, shift, hours, and detachment. The submission timestamp, photo, and GPS coordinates stay as originally captured.'
          : canStaffEdit
            ? 'Correct the shift and hours with a reason. The submission timestamp, photo, and GPS coordinates stay as originally captured.'
            : 'The type, shift, hours, and detachment as submitted, with its edit history.'}
      </p>

      {canStaffEdit && (right === 'own-site' || right === 'cover') ? (
        <StaffSoundoffEditForm
          id={record.id}
          type={record.type}
          initialShift={record.shift ?? ''}
          initialHours={record.hours_rendered ?? null}
          submittedAt={record.submitted_at}
          updatedAt={record.updated_at}
          guardName={record.employees?.full_name ?? null}
          detachmentName={recordDetachment?.name ?? null}
          right={right}
          auditHistory={auditHistory}
        />
      ) : (
      <EditGuardSoundoffForm
        id={record.id}
        initialType={record.type}
        initialShift={record.shift ?? ''}
        initialHours={record.hours_rendered ?? null}
        initialDetachmentId={record.detachment_id ?? ''}
        submittedAt={record.submitted_at}
        updatedAt={record.updated_at}
        guardName={record.employees?.full_name ?? null}
        detachments={formDetachments}
        auditHistory={auditHistory}
        canEditType={isAdminRole(roles)}
        readOnly={!canSave || endLock !== null}
        windowEndsAt={windowEndsAt}
        lockNote={endLock ? END_LOCK_NOTES[endLock] ?? null : null}
      />
      )}
    </div>
  )
}
