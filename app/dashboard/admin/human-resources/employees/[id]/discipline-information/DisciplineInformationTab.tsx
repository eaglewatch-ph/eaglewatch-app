// Discipline Information tab — server component.
//
// Renders:
//   1. Optional Issue form (gated by `?issue=1`)
//   2. Optional Upload memo form (gated by `?memo=1`) — memo wins when both flags set
//   3. List of disciplinary_records (the formal outcomes)
//   4. List of employee_memorandums (HR document trail)
//   5. List of for_discipline deviation_actions (the routing queue)

import { getGuardArrivalRecord, listDeviationActions, listDisciplinaryRecords, listIasRecordsForGuard, listMemorandums } from './queries'
import IssueDisciplineForm from './IssueDisciplineForm'
import UploadMemorandumForm from './UploadMemorandumForm'
import MemorandumsSection from './MemorandumsSection'
import AttachmentLink from '../_shared/AttachmentLink'
import { IasActionsMenu, type IasActionRow } from '@/components/ias/IasActionsMenu'
import { buildIasVoidWarning } from '@/lib/ias/void-warning'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

// evidence_url can be either an http(s) URL (legacy paste-URL rows) or a
// path inside the hr-documents bucket (new direct uploads). Detect by the
// http(s)// prefix and render accordingly.
function isExternalUrl(s: string): boolean {
  return /^https?:\/\//i.test(s)
}

const OUTCOME_LABEL: Record<string, string> = {
  verbal_warning:      'Verbal warning',
  written_warning:     'Written warning',
  suspension:          'Suspension',
  demotion:            'Demotion',
  termination:         'Termination',
  dismissed_no_action: 'Dismissed — no action',
}

type Props = {
  employeeId: string
  showIssueForm: boolean
  showMemoForm: boolean
}

export default async function DisciplineInformationTab({ employeeId, showIssueForm, showMemoForm }: Props) {
  const [deviationActions, records, memos, iasRecords, arrivalRecord, access] = await Promise.all([
    listDeviationActions(employeeId),
    listDisciplinaryRecords(employeeId),
    listMemorandums(employeeId),
    listIasRecordsForGuard(employeeId),
    getGuardArrivalRecord(employeeId),
    getAdminAccess(),
  ])
  // Mirrors issueDisciplineRecord / uploadMemorandum's own
  // requireSectionEdit('human-resources') gate (actions.ts) — this tab's only
  // caller is the admin employee profile page (requireAdmin already applied),
  // so the classification axis alone determines whether these forms render.
  const canEdit = canEditSection(access, 'human-resources')

  // Mutually exclusive in v1: memo wins when both flags set. Both are gated
  // on canEdit — the URL flags alone (?issue=1 / ?memo=1) must not surface a
  // form that always fails on submit for a read-only admin.
  const showMemo = showMemoForm && canEdit
  const showIssue = !showMemo && showIssueForm && canEdit

  return (
    <div className="space-y-4">
      {showIssue && <IssueDisciplineForm employeeId={employeeId} />}
      {showMemo && (
        <UploadMemorandumForm
          employeeId={employeeId}
          disciplinaryRecords={records.map((r) => ({
            id: r.id, outcome: r.outcome, issued_at: r.issued_at,
          }))}
        />
      )}

      <section>
        <h3 className="text-sm font-medium text-gray-700 mb-1">Disciplinary records</h3>
        {records.length === 0 ? (
          <p className="text-sm text-gray-500">No disciplinary records on file.</p>
        ) : (
          <ul className="space-y-2">
            {records.map((r) => (
              <li key={r.id} id={`disc-${r.id}`} className="rounded border border-gray-200 bg-white p-3 text-sm">
                <div className="flex justify-between items-baseline gap-2">
                  <strong className="text-gray-900">{OUTCOME_LABEL[r.outcome] ?? r.outcome}</strong>
                  <span className="text-xs text-gray-500">{r.issued_at.slice(0, 10)} · by {r.issued_by_name}</span>
                </div>
                {r.notes && <p className="text-gray-700 mt-1">{r.notes}</p>}
                {r.resolution_date && <p className="text-xs text-gray-500 mt-1">Resolved {r.resolution_date}</p>}
                {r.evidence_url && (
                  isExternalUrl(r.evidence_url)
                    ? <a href={r.evidence_url} className={cn('text-xs text-blue-600 hover:underline inline-flex items-center', TAP_MD)} target="_blank" rel="noopener noreferrer">
                        View evidence
                      </a>
                    : <AttachmentLink area="discipline" employeeId={employeeId} path={r.evidence_url} ariaLabel="Open discipline evidence">
                        View evidence
                      </AttachmentLink>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <MemorandumsSection employeeId={employeeId} memos={memos} />

      <section>
        <h3 className="text-sm font-medium text-gray-700 mb-1">Investigation Action Slips (IAS)</h3>
        {iasRecords.length === 0 ? (
          <p className="text-sm text-gray-500">No IAS records on file.</p>
        ) : (
          <ul className="space-y-2">
            {iasRecords.map((r) => (
              <li key={r.id} className={`rounded border border-gray-200 bg-white p-3 text-sm${r.voided_at ? ' bg-gray-50/70' : ''}`}>
                <div className="flex items-baseline gap-2">
                  <strong className={`text-gray-900${r.voided_at ? ' line-through' : ''}`}>
                    {r.blotter_case_no ?? `IAS ${r.id.slice(0, 8)}…`}
                  </strong>
                  {r.voided_at && (
                    <span title={r.void_reason ?? ''} className="ml-2 rounded-full border border-rose-200 bg-rose-50 px-2 py-0.5 text-[10px] font-semibold text-rose-700">Voided</span>
                  )}
                  {r.commander_signed_at && (
                    <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700">
                      Signed
                    </span>
                  )}
                  <span className="ml-auto text-xs text-gray-500">
                    {new Date(r.created_at).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila' })}
                  </span>
                  <IasActionsMenu ias={r as IasActionRow} relatedWarning={buildIasVoidWarning(r)} />
                </div>
                {r.offense && (
                  <p className={`mt-1 text-gray-700${r.voided_at ? ' line-through' : ''}`}>{r.offense}</p>
                )}
                <div className="mt-1 text-xs text-gray-500 flex flex-wrap gap-2">
                  {r.demerits_offense != null && (
                    <span>Demerits: {r.demerits_offense}</span>
                  )}
                  {r.demerits_total_6mo != null && (
                    <span>· 6mo total: {r.demerits_total_6mo}</span>
                  )}
                  {r.action_taken && (
                    <span className="rounded bg-gray-200 px-2 py-0.5">{r.action_taken}</span>
                  )}
                  {r.parent_movement_id && (
                    <a
                      href={`/dashboard/admin/deployment/guard-movement/${r.parent_movement_id}`}
                      className={cn('ml-auto text-blue-600 hover:underline inline-flex items-center', TAP_MD)}
                    >
                      Open RBTD →
                    </a>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      {arrivalRecord === 'unavailable' && (
        <section>
          <h3 className="text-sm font-medium text-foreground mb-1">Arrival record</h3>
          <p role="alert" className="text-sm text-muted-foreground">Couldn&apos;t load the arrival record. Reload the page to try again.</p>
        </section>
      )}

      {arrivalRecord && arrivalRecord !== 'unavailable' && (
        <section>
          <h3 className="text-sm font-medium text-gray-700 mb-1">Arrival record (last {arrivalRecord.windowDays} days)</h3>
          <div className="rounded border border-gray-200 bg-white p-3 text-sm flex flex-wrap gap-4">
            <span className="text-red-600 font-semibold">{arrivalRecord.missed} missed</span>
            <span className="text-amber-600">{arrivalRecord.late} late</span>
            <span className="text-emerald-600">{arrivalRecord.onTime} on time</span>
            <span className="text-gray-500">of {arrivalRecord.total} obligations</span>
            {arrivalRecord.recentMissedDates.length > 0 && (
              <span className="w-full text-[11px] text-gray-400">
                Recent missed: {arrivalRecord.recentMissedDates.join(' · ')}
              </span>
            )}
          </div>
        </section>
      )}

      <section>
        <h3 className="text-sm font-medium text-gray-700 mb-1">Routed-for-discipline events (from deviations)</h3>
        {deviationActions.length === 0 ? (
          <p className="text-sm text-gray-500">No deviation actions routed for discipline.</p>
        ) : (
          <ul className="text-sm space-y-1">
            {deviationActions.map((d) => {
              const label = d.deviation_kind ?? d.deviation_category ?? d.action_type
              return (
                <li key={d.id} className="rounded border border-gray-100 bg-gray-50 p-2">
                  <span className="text-xs text-gray-500">{d.submitted_at.slice(0, 10)}</span>
                  {' · '}
                  <span className="text-gray-800">{label}</span>
                  {d.reason && <span className="text-xs text-gray-500"> · {d.reason}</span>}
                </li>
              )
            })}
          </ul>
        )}
      </section>
    </div>
  )
}
