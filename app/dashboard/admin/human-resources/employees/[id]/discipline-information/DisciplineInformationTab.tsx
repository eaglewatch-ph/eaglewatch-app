// Discipline Information tab — server component.
//
// Renders:
//   1. Optional Issue form (gated by `?issue=1`)
//   2. Optional Upload memo form (gated by `?memo=1`) — memo wins when both flags set
//   3. List of disciplinary_records (the formal outcomes)
//   4. List of employee_memorandums (HR document trail)
//   5. List of for_discipline deviation_actions (the routing queue)

import { getGuardArrivalRecord, listDeviationActions, listDisciplinaryRecords, listIasRecordsForGuard, listMemorandums, DEVIATION_ACTIONS_CAP } from './queries'
import IssueDisciplineForm from './IssueDisciplineForm'
import UploadMemorandumForm from './UploadMemorandumForm'
import MemorandumsSection from './MemorandumsSection'
import AttachmentLink from '../_shared/AttachmentLink'
import { IasActionsMenu, type IasActionRow } from '@/components/ias/IasActionsMenu'
import { buildIasVoidWarning } from '@/lib/ias/void-warning'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { StatusChip } from '@/components/ui/status-chip'
import { PhtDate } from '@/components/datetime/PhtDate'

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

// One list read failing must not take the profile down (no boundary below the admin error page): that section shows its own alert, the rest renders.
async function readSection<T>(section: string, read: Promise<T>): Promise<T | null> {
  try {
    return await read
  } catch (e) {
    console.error('[discipline-tab] section read failed', { section, error: e })
    return null
  }
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <h3 className="text-sm font-medium text-foreground mb-1">{title}</h3>
      {children}
    </section>
  )
}

export default async function DisciplineInformationTab({ employeeId, showIssueForm, showMemoForm }: Props) {
  const [deviations, records, memos, iasRecords, arrivalRecord, access] = await Promise.all([
    readSection('deviation-actions', listDeviationActions(employeeId)),
    readSection('disciplinary-records', listDisciplinaryRecords(employeeId)),
    readSection('memorandums', listMemorandums(employeeId)),
    readSection('ias-records', listIasRecordsForGuard(employeeId)),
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
  // The memo form's link picker needs the records list: while that read failed the records alert explains why it is missing.
  const showMemo = showMemoForm && canEdit && records !== null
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

      <Section title="Disciplinary records">
        {records === null ? (
          <LoadFailedAlert what="the disciplinary records" />
        ) : records.length === 0 ? (
          <p className="text-sm text-muted-foreground">No disciplinary records on file.</p>
        ) : (
          <ul className="space-y-2">
            {records.map((r) => (
              <li key={r.id} id={`disc-${r.id}`} className="rounded border border-border bg-card p-3 text-sm">
                <div className="flex justify-between items-baseline gap-2">
                  <strong className="text-foreground">{OUTCOME_LABEL[r.outcome] ?? r.outcome}</strong>
                  <span className="text-xs text-muted-foreground"><PhtDate instant={r.issued_at} /> · by {r.issued_by_name}</span>
                </div>
                {r.notes && <p className="text-foreground mt-1">{r.notes}</p>}
                {r.resolution_date && <p className="text-xs text-muted-foreground mt-1">Resolved <PhtDate ymd={r.resolution_date} /></p>}
                {r.evidence_url && (
                  isExternalUrl(r.evidence_url)
                    ? <a href={r.evidence_url} className={cn('text-xs text-link hover:underline inline-flex items-center', TAP_MD)} target="_blank" rel="noopener noreferrer">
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
      </Section>

      {memos === null ? (
        <Section title="Memorandums">
          <LoadFailedAlert what="the memorandums" />
        </Section>
      ) : (
        <MemorandumsSection employeeId={employeeId} memos={memos} />
      )}

      <Section title="Investigation action slips (IAS)">
        {iasRecords === null ? (
          <LoadFailedAlert what="the IAS records" />
        ) : iasRecords.length === 0 ? (
          <p className="text-sm text-muted-foreground">No IAS records on file.</p>
        ) : (
          <ul className="space-y-2">
            {iasRecords.map((r) => (
              <li key={r.id} className={`rounded border border-border bg-card p-3 text-sm${r.voided_at ? ' bg-muted/70' : ''}`}>
                <div className="flex items-baseline gap-2">
                  <strong className={`text-foreground${r.voided_at ? ' line-through' : ''}`}>
                    {r.blotter_case_no ?? `IAS ${r.id.slice(0, 8)}…`}
                  </strong>
                  {r.voided_at && (
                    <span title={r.void_reason ?? ''}><StatusChip tone="neutral">Voided</StatusChip></span>
                  )}
                  {r.commander_signed_at && <StatusChip tone="success">Signed</StatusChip>}
                  <span className="ml-auto text-xs text-muted-foreground">
                    <PhtDate instant={r.created_at} />
                  </span>
                  <IasActionsMenu ias={r as IasActionRow} relatedWarning={buildIasVoidWarning(r)} />
                </div>
                {r.offense && (
                  <p className={`mt-1 text-foreground${r.voided_at ? ' line-through' : ''}`}>{r.offense}</p>
                )}
                <div className="mt-1 text-xs text-muted-foreground flex flex-wrap gap-2">
                  {r.demerits_offense != null && (
                    <span>Demerits: {r.demerits_offense}</span>
                  )}
                  {r.demerits_total_6mo != null && (
                    <span>· 6mo total: {r.demerits_total_6mo}</span>
                  )}
                  {r.action_taken && <StatusChip tone="neutral">{r.action_taken}</StatusChip>}
                  {r.parent_movement_id && (
                    <a
                      href={`/dashboard/admin/deployment/guard-movement/${r.parent_movement_id}`}
                      className={cn('ml-auto text-link hover:underline inline-flex items-center', TAP_MD)}
                    >
                      Open RBTD →
                    </a>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </Section>

      {arrivalRecord === 'unavailable' && (
        <Section title="Arrival record">
          <p role="alert" className="text-sm text-muted-foreground">Couldn&apos;t load the arrival record. Reload the page to try again.</p>
        </Section>
      )}

      {arrivalRecord && arrivalRecord !== 'unavailable' && (
        <Section title={`Arrival record (last ${arrivalRecord.windowDays} days)`}>
          <div className="rounded border border-border bg-card p-3 text-sm flex flex-wrap gap-4">
            <span className="text-danger-fg font-semibold">{arrivalRecord.missed} missed</span>
            <span className="text-warning-fg">{arrivalRecord.late} late</span>
            <span className="text-success-fg">{arrivalRecord.onTime} on time</span>
            <span className="text-muted-foreground">of {arrivalRecord.total} obligations</span>
            {arrivalRecord.recentMissedDates.length > 0 && (
              <span className="w-full text-xs text-muted-foreground">
                Recent missed: {arrivalRecord.recentMissedDates.join(' · ')}
              </span>
            )}
          </div>
        </Section>
      )}

      <Section title="Routed-for-discipline events (from deviations)">
        {deviations === null ? (
          <LoadFailedAlert what="the routed-for-discipline events" />
        ) : deviations.rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">No deviation actions routed for discipline.</p>
        ) : (
          <>
            <ul className="text-sm space-y-1">
              {deviations.rows.map((d) => {
                const label = d.deviation_kind ?? d.deviation_category ?? d.action_type
                return (
                  <li key={d.id} className="rounded border border-border bg-muted p-2">
                    <span className="text-xs text-muted-foreground"><PhtDate instant={d.submitted_at} /></span>
                    {' · '}
                    <span className="text-foreground">{label}</span>
                    {d.reason && <span className="text-xs text-muted-foreground"> · {d.reason}</span>}
                  </li>
                )
              })}
            </ul>
            {deviations.truncated && (
              <p className="mt-1 text-xs text-muted-foreground">Showing the newest {DEVIATION_ACTIONS_CAP} events.</p>
            )}
          </>
        )}
      </Section>
    </div>
  )
}
