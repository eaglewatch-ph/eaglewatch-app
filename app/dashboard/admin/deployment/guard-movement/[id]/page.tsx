import Link from 'next/link'
import { redirect } from 'next/navigation'
import { Printer, FileText } from 'lucide-react'
import { createClient } from '@/lib/supabase/server'
import { getAdminAccess, canEditDiscipline, canEditSection, canActOnAutoFiledResignation } from '@/lib/admin-rbac/access'
import { isPrintableRow, orderPrintLabel } from '@/lib/movements/format'
import { isAutoFiledResignation, isSystemFiledImportReturn } from '@/lib/movements/system-filed'
import { movementAttachmentHref } from '@/lib/movements/attachment-ref'
import AdminEditPanel from './AdminEditPanel'
import DeleteMovementButton from '@/components/movements/DeleteMovementButton'
import MovementChip from '@/components/movements/MovementChip'
import SystemFiledBadge from '@/components/movements/SystemFiledBadge'
import PendingClosedStoreChip from '@/components/movements/PendingClosedStoreChip'
import MovementStatusActions from '@/components/movements/MovementStatusActions'
import MovementTimeline from './MovementTimeline'
import MovementStatusHistory from './MovementStatusHistory'
import CopyLinkButton from '@/components/CopyLinkButton'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { cn } from '@/lib/utils'
import { DETAIL_PAGE } from '@/lib/ui/page-width'
import { resolveUserNames } from '@/lib/movements/resolve-user-names'
import { getRelatedAwolCaseForMovement, awolCaseHref, formatNoticeSequence } from '@/lib/awol/links'
import { movementGuardNameForTitle } from '@/lib/page-titles'
import { TAP_MD } from '@/lib/ui/tap-target'
import { getRequestNow } from '@/lib/datetime/request-now'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { ADMIN_TIER_ROLES } from '@/lib/roles'

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const name = await movementGuardNameForTitle(id)
  return { title: name ? `Movement — ${name}` : 'Guard Movement' }
}


export const dynamic = 'force-dynamic'

export default async function MovementDetail({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const { id } = await params
  const supabase = await createClient()

  const { data } = await (supabase as any)
    .from('guard_movement_reports').select('*').eq('id', id).maybeSingle()
  if (!data) return <div className="px-6 py-6 text-sm text-gray-500">Report not found.</div>

  const [{ data: detList }, { data: guardEmp }, access, relatedAwolCase, { count: transitionCount }] = await Promise.all([
    (supabase as any).from('detachments').select('id, name, status, end_date').order('name'),
    (supabase as any).from('employees').select('full_name, guard_code, position, status').eq('id', data.guard_id).maybeSingle(),
    getAdminAccess(),
    data.guard_id ? getRelatedAwolCaseForMovement(supabase, data.guard_id, id, new Date(getRequestNow())) : Promise.resolve(null),
    // Head-count only — tells MovementTimeline whether the Status History
    // strip will render (it suppresses review_status diffs only when it does).
    (supabase as any).from('guard_movement_transition_audit')
      .select('id', { count: 'exact', head: true }).eq('movement_id', id),
  ])
  // The admin layout already sends a signed-out visitor to /login; this narrows `access` for the edit panel's upload id.
  if (!access) redirect('/login')
  const isSuperAdmin = access.isSuperAdmin
  // Section C authority: delegates to the canonical canEditDiscipline helper
  // (lib/admin-rbac/access.ts) — single source of truth shared with requireDisciplineEditor.
  const canEditSectionCForPage = canEditDiscipline(access)
  // Deployment write authority — gates the AdminEditPanel render below
  // (affordance only; updateMovementReport/updateMovementTypedFields enforce
  // server-side). Same key the Queue/Tracker/Records/Borrowed pages use.
  const canEditDeployment = canEditSection(access, 'deployment')

  // Resolve names for the three audit user_ids (submitted_by, reviewer_id,
  // edited_by). Same fallback pattern as the queue: prefer the linked
  // employee's full_name; fall back to profile name; finally the email.
  const auditAuthIds = Array.from(new Set([data.submitted_by, data.reviewer_id, data.edited_by].filter(Boolean) as string[]))
  const userIdToName = await resolveUserNames(supabase as any, auditAuthIds)

  // Admin-role lookup for the role pill (Admin vs Supervisor).
  const { data: adminProfiles } = auditAuthIds.length
    ? await (supabase as any).from('profiles').select('id').overlaps('roles', [...ADMIN_TIER_ROLES]).in('id', auditAuthIds)
    : { data: [] }
  const adminUserIds = new Set<string>(((adminProfiles ?? []) as Array<{ id: string }>).map((p) => p.id))

  const detachments   = (detList ?? []) as { id: string; name: string; status: string | null; end_date: string | null }[]
  const detachmentName = data.detachment_id
    ? (detachments.find((d) => d.id === data.detachment_id)?.name ?? '—')
    : '—'
  // X3: a PENDING movement whose store has since closed gets a "Closed" chip beside the store (the same list the edit panel gets).
  const targetStore = data.detachment_id ? detachments.find((d) => d.id === data.detachment_id) : undefined

  const submittedByName = data.submitted_by ? (userIdToName.get(data.submitted_by) ?? '—') : '—'
  const reviewedByName  = data.reviewer_id  ? (userIdToName.get(data.reviewer_id)  ?? null) : null
  const editedByName    = data.edited_by    ? (userIdToName.get(data.edited_by)    ?? null) : null

  // [D7h] a roster-import return takes no status change or delete from the app (the server refuses them too).
  const importReturn = isSystemFiledImportReturn(data)
  // A Resignation the nightly run filed (#2607): Discipline / Deployment staff acknowledge or cancel it; nobody else gets a button (the row guard refuses them).
  const autoFiled = isAutoFiledResignation(data)
  const canActAutoFiled = canActOnAutoFiledResignation(access)

  return (
    <div className={cn(DETAIL_PAGE, 'py-6 space-y-5')}>
      <BreadcrumbName value={id} label={guardEmp?.full_name} />

      {/* Header */}
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <div className="flex flex-col items-start gap-1">
            <MovementChip type={data.movement_type} size="md" />
            <SystemFiledBadge row={data} />
          </div>
          <div>
            <h1 className="text-lg font-semibold text-gray-900">
              <Link
                href={`/dashboard/admin/human-resources/employees/${data.guard_id}`}
                className={cn(TAP_MD, 'inline-flex items-center md:inline text-blue-700 hover:text-blue-900 hover:underline')}
              >
                {guardEmp?.full_name ?? '—'}
              </Link>
            </h1>
            <p className="text-xs text-gray-500">
              {detachmentName}
              <span className="ml-1 align-middle"><PendingClosedStoreChip reviewStatus={data.review_status} store={targetStore} /></span>
              {" · "}submitted by {submittedByName} · <PhtDateTime value={data.created_at} preset="medium" />
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {/* Client-facing Assignment / Interview / OJT Order — the system-
              generated formal document (DDO firearms page 2 for AOs). Opens in
              a new tab to view + print. Gated on isPrintableForReview so it
              shows for live/deployed/pending orders but not void (cancelled/
              withdrawn) ones — distinct from the internal "Print record" sheet
              below. */}
          {isPrintableRow(data) && (
            <a
              href={`/dashboard/admin/deployment/guard-movement/${id}/print`}
              target="_blank"
              rel="noopener noreferrer"
              className={cn(TAP_MD, 'inline-flex items-center gap-1.5 rounded-md border border-blue-200 bg-blue-50 px-2.5 py-1 text-xs font-medium text-blue-700 hover:bg-blue-100 transition-colors')}
            >
              <FileText className="w-3.5 h-3.5" />
              {orderPrintLabel(data.movement_type)}
            </a>
          )}
          {/* Internal record sheet — movement summary + the full Status History
              timeline, for HR / AWOL / disciplinary files. Opens in a new tab
              and auto-prints (distinct from the client-facing AO printable). */}
          <a
            href={`/dashboard/admin/deployment/guard-movement/${id}/record-print`}
            target="_blank"
            rel="noopener noreferrer"
            className={cn(TAP_MD, 'inline-flex items-center gap-1.5 rounded-md border border-gray-300 bg-white px-2.5 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50 transition-colors')}
          >
            <Printer className="w-3.5 h-3.5" />
            Print record
          </a>
          <CopyLinkButton
            path={`/dashboard/admin/deployment/guard-movement/${id}`}
            label="Movement link"
          />
          {/* [D7h] a return the roster import filed is corrected on the roster sheet, never deleted here. */}
          {!importReturn && (
          <DeleteMovementButton
            id={id}
            guardName={guardEmp?.full_name}
            movementLabel={data.movement_type}
            size="md"
            redirectTo="/dashboard/admin/deployment/guard-movement/records"
            isSuperAdmin={isSuperAdmin}
          />
          )}
        </div>
      </div>

      {/* Related AWOL case callout — amber = open (needs attention), gray =
          closed history (informational only). */}
      {relatedAwolCase && data.guard_id && (
        <Link
          href={awolCaseHref(data.guard_id, { confirmedAt: relatedAwolCase.confirmedAt, closedAt: relatedAwolCase.closedAt })}
          className={cn(
            TAP_MD,
            'flex items-center justify-between gap-3 rounded-lg border px-4 py-3 text-sm transition-colors',
            relatedAwolCase.isClosed
              ? 'border-gray-200 bg-gray-50 text-gray-700 hover:bg-gray-100'
              : 'border-amber-200 bg-amber-50 text-amber-900 hover:bg-amber-100'
          )}
        >
          <span className="flex items-center gap-2">
            <span className="font-medium">
              {relatedAwolCase.isClosed ? 'AWOL case — auto-closed on return' : 'Open AWOL case'}
            </span>
            <span className={relatedAwolCase.isClosed ? 'text-gray-500' : 'text-amber-700'}>
              {relatedAwolCase.isClosed
                ? (relatedAwolCase.outcome ? `· ${relatedAwolCase.outcome}` : '')
                : (formatNoticeSequence(relatedAwolCase.sequence) ? `· ${formatNoticeSequence(relatedAwolCase.sequence)}` : '· not yet confirmed')}
            </span>
          </span>
          <span className="font-medium shrink-0">View case →</span>
        </Link>
      )}

      {/* Quick status actions — mirrors the View Sheet's widget so admins
          don't have to scroll into the Review section or use the dropdown
          for a one-click transition. Hidden for a read-only deployment
          classification: every transition it offers pairs
          requireSectionEdit('deployment'), so the buttons would only ever
          fail. The read-only callout below already names the reason, so the
          block is dropped rather than disabled. */}
      {canEditDeployment && !importReturn && (!autoFiled || canActAutoFiled) && (
        <div className="bg-white border border-gray-200 rounded-lg px-5 py-4">
          <MovementStatusActions
            rowId={id}
            status={data.review_status}
            movementType={data.movement_type}
            isDisciplineCase={data.rbtd_is_discipline_case ?? false}
            autoFiledResignation={autoFiled}
          />
        </div>
      )}

      {/* Editable detail. Read-only deployment classifications still see the
          full panel — forceReadOnly disables every input + hides Save
          (affordance only; updateMovementReport / updateMovementTypedFields
          enforce server-side). */}
      {!canEditDeployment && (
        <div className="bg-white border border-gray-200 rounded-lg px-5 py-4 text-sm text-gray-500">
          Your classification has read-only access to Deployment — fields below are view-only.
        </div>
      )}
      <AdminEditPanel
        id={id}
        forceReadOnly={!canEditDeployment}
        importReturn={importReturn}
        autoFiledResignation={autoFiled}
        canActOnAutoFiledResignation={canActAutoFiled}
        userId={access.userId}
        initial={{
          movement_type:     data.movement_type,
          detachment_id:     data.detachment_id ?? null,
          effective_date:    data.effective_date ?? null,
          expected_return:   data.expected_return ?? null,
          notes:             data.notes ?? null,
          reviewer_notes:    data.reviewer_notes ?? null,
          review_status:     data.review_status,
          applied_to_status: data.applied_to_status ?? false,
          reviewed_at:       data.reviewed_at ?? null,
          withdrawn_at:      data.withdrawn_at ?? null,
          withdrawn_by:      data.withdrawn_by ?? null,
          withdrawn_reason:  data.withdrawn_reason ?? null,
          rbtd_is_discipline_case:    data.rbtd_is_discipline_case ?? null,
          rbtd_violation_count:       data.rbtd_violation_count ?? null,
          rbtd_recommendation:        data.rbtd_recommendation ?? null,
          rbtd_return_to_office_at:   data.rbtd_return_to_office_at ?? null,
          rbtd_ias_record_id:         data.rbtd_ias_record_id ?? null,
          rbtd_guard_explanation_url: data.rbtd_guard_explanation_url ?? null,
          rbtd_eligible_hazard_pay:   data.rbtd_eligible_hazard_pay ?? null,
          rbtd_atd_attachment_url:    data.rbtd_atd_attachment_url ?? null,
        }}
        // Full row passed through so AdminEditPanel can hand it to the
        // matching typed form (SickLeaveForm, etc.) as the `initial` prop.
        // Includes every column the typed form might read (sl_*, vl_*, …).
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        fullRow={data as any}
        guardId={data.guard_id ?? undefined}
        detachments={detachments}
        guardMeta={{
          full_name:  guardEmp?.full_name ?? null,
          guard_code: guardEmp?.guard_code ?? null,
          position:   guardEmp?.position ?? null,
          status:     guardEmp?.status ?? null,
        }}
        supervisorName={submittedByName}
        createdAt={data.created_at}
        canEditSectionC={canEditSectionCForPage}
        audit={{
          submittedAt:        data.created_at,
          submittedByName,
          submittedByIsAdmin: data.submitted_by ? adminUserIds.has(data.submitted_by) : false,
          reviewedAt:         data.reviewed_at ?? null,
          reviewedByName,
          reviewedByIsAdmin:  data.reviewer_id  ? adminUserIds.has(data.reviewer_id)  : false,
          editedAt:           data.updated_at && data.updated_at !== data.created_at ? data.updated_at : null,
          editedByName,
          editedByIsAdmin:    data.edited_by    ? adminUserIds.has(data.edited_by)    : false,
        }}
      />

      {/* Photos */}
      {Array.isArray(data.photo_urls) && data.photo_urls.length > 0 && (
        <div className="bg-white border border-gray-200 rounded-lg px-5 py-4">
          <div className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-2">Photos</div>
          <div className="flex flex-wrap gap-2">
            {data.photo_urls.map((_url: string, i: number) => {
              // Private files: the route authorises, signs (60 s) and redirects; the stored value is never an src. A plain <img> because
              // next/image would proxy the redirect through the optimizer.
              const href = movementAttachmentHref(id, 'photo_urls', i)
              return (
                // tap-ok: the anchor's only content is a 112x112 thumbnail — already far larger than 44px
                <a key={i} href={href} target="_blank" rel="noopener noreferrer">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={href} alt="" width={112} height={112} className="w-28 h-28 object-cover rounded border border-gray-200 hover:opacity-90" loading="lazy" />
                </a>
              )
            })}
          </div>
        </div>
      )}

      <MovementStatusHistory movementId={id} />
      <MovementTimeline movementId={id} hasTransitions={(transitionCount ?? 0) > 0} />
    </div>
  )
}
