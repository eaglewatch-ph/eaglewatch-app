import Link from 'next/link'
import { notFound, redirect } from 'next/navigation'
import { getAuthUser } from '@/lib/auth'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import AckChips from '@/components/beyond-12/AckChips'
import SendTextCard from '@/components/beyond-12/SendTextCard'
import { durationLabel } from '@/lib/beyond-12/clock'
import { BEYOND_12_LIST_PATH } from '@/lib/beyond-12/paths'
import { getBeyond12ForView, type DarHoursNote } from '@/lib/beyond-12/read'
import { beyond12Recipients } from '@/lib/beyond-12/recipients'
import { buildReportText } from '@/lib/beyond-12/text'
import { noGuardRecalled } from '@/lib/beyond-12/validate'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

export const metadata = { title: 'Beyond 12 Hours Report' }

export const dynamic = 'force-dynamic'

const DAR_HOURS_NOTE: Record<DarHoursNote, string> = {
  closed: 'The pay period for this day is closed. Acknowledging or reopening this report no longer changes the counted hours.',
  counted: 'The approved extra time is counted.',
  waiting: 'The extra time counts once Post Deployment and Manhour both acknowledge this report.',
  not_updated: 'These hours have not been updated yet. An admin can press Recalculate deviations on the Manpower Deviation page for this site.',
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <div><dt className="text-xs text-gray-500">{label}</dt><dd className="text-sm text-gray-900">{children}</dd></div>
}

const At = ({ value }: { value: string | null }) => (value ? <PhtDateTime value={value} preset="medium" /> : <>To follow</>)

export default async function Beyond12HoursDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams?: Promise<{ sent?: string }>
}) {
  const { id } = await params
  const sent = (await searchParams)?.sent === '1'
  const user = await getAuthUser()
  if (!user) redirect('/login')

  const view = await getBeyond12ForView(id)
  if (!view) notFound()
  const { row } = view
  const legacy = row.filed_via === 'guard'
  const unmanned = row.report_type === 'unmanned_post'
  const acknowledged = row.review_status === 'acknowledged'
  // Same label as the list: an old guard row never went through Initial / Final, so it gets no stage colour.
  const stageBadge = legacy
    ? { label: 'Old guard report', cls: 'bg-gray-100 text-gray-700' }
    : acknowledged
    ? { label: 'Acknowledged', cls: 'bg-gray-100 text-gray-700' }
    : row.stage === 'final'
      ? { label: 'Final', cls: 'bg-green-100 text-green-800' }
      : { label: 'Initial', cls: 'bg-amber-100 text-amber-800' }
  const r = view.report
  const noRecall = row.stage === 'final' && noGuardRecalled(r)
  // The recalled guard's own fields; a Beyond 12 report with no recall has none to show.
  const showRecall = !unmanned && !noRecall
  const hours = view.darHours
  const oneDecimal = (n: number) => Math.round(n * 10) / 10

  return (
    <div className="p-6 max-w-2xl space-y-6">
      <BreadcrumbName value={id} label={view.guardName ?? undefined} />
      <div className="flex items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-gray-900">{unmanned ? 'Unmanned Post' : 'Beyond 12 Hours'}</h1>
          <p className="text-sm text-gray-500 mt-0.5">
            Submitted <PhtDateTime value={row.created_at} preset="medium" />
          </p>
        </div>
        <span data-testid="stage-badge" className={`rounded-full px-3 py-1 text-xs font-semibold ${stageBadge.cls}`}>{stageBadge.label}</span>
      </div>

      <div className="space-y-3">
        <AckChips
          reportId={id}
          updatedAt={view.updatedAt}
          legacy={legacy ? (acknowledged ? 'acknowledged' : 'pending') : null}
          stage={row.stage}
          deployment={{ at: row.deployment_ack_at, name: view.ackNames.deployment }}
          manhour={{ at: row.manhour_ack_at, name: view.ackNames.manhour }}
          canAck={view.canAck}
          canReopen={view.canReopen}
        />
        {row.updated_by && row.edited_at && (
          <p data-testid="last-edited" className="text-xs text-gray-500">
            Last edited by {view.audit.editedByName ?? 'someone'} · <PhtDateTime value={row.edited_at} preset="medium" />
          </p>
        )}
        {row.reopened_at && (
          <p data-testid="reopened-note" className="text-xs text-gray-600 whitespace-pre-wrap">
            Reopened by {view.audit.reopenedByName ?? 'someone'} · <PhtDateTime value={row.reopened_at} preset="medium" />
            {row.reopen_reason ? ': ' + row.reopen_reason : ''}
          </p>
        )}
        {view.canEdit && (
          <Link
            href={`${BEYOND_12_LIST_PATH}/${id}/edit`}
            className={`inline-flex items-center rounded-md border border-blue-600 px-3 py-1.5 text-sm font-medium text-blue-700 hover:bg-blue-50 ${TAP_ALWAYS}`}
          >
            {row.stage === 'initial' ? 'Complete as Final' : 'Edit'}
          </Link>
        )}
      </div>

      {legacy ? (
        <section className="space-y-3">
          <h2 className="text-sm font-semibold text-gray-700">Filed by the guard (old form)</h2>
          <dl className="grid grid-cols-2 gap-4 bg-white rounded-xl border border-gray-200 p-5">
            <Field label="Guard">{view.guardName ?? '—'}</Field>
            <Field label="Date">{row.incident_date}</Field>
            {row.start_time && <Field label="Start">{row.start_time}</Field>}
            {row.end_time && <Field label="End">{row.end_time}</Field>}
          </dl>
          {row.reason && (
            <div className="bg-white rounded-xl border border-gray-200 p-5">
              <p className="text-xs font-medium text-gray-500">Reason</p>
              <p className="text-sm text-gray-900 mt-1 whitespace-pre-wrap">{row.reason}</p>
            </div>
          )}
        </section>
      ) : (
        <dl className="grid grid-cols-2 gap-4 bg-white rounded-xl border border-gray-200 p-5">
          <Field label={unmanned ? 'Absent guard' : 'Guard'}>{view.guardName ?? '—'}</Field>
          <Field label="Detachment">{view.detachmentName ?? '—'}</Field>
          <Field label="Date">{row.incident_date}</Field>
          {!unmanned && <Field label="Shift">{row.shift === 'night' ? 'Night shift' : row.shift === 'day' ? 'Day shift' : 'To follow'}</Field>}
          <Field label="Post">{row.post_assigned ?? 'To follow'}</Field>
          {!unmanned && <Field label="End time of regular duty"><At value={row.regular_end_at} /></Field>}
          {!unmanned && <Field label="Time out"><At value={row.time_out_at} /></Field>}
          {!unmanned && <Field label="Time Extended">{durationLabel(row.regular_end_at, row.time_out_at) ?? 'To follow'}</Field>}
          <Field label={unmanned ? 'Covering guard' : 'Recalled guard'}>{noRecall ? 'No guard was recalled' : view.recalledGuardName ?? (unmanned && row.stage === 'final' && !row.recalled_guard_id ? 'None' : 'To follow')}</Field>
          {showRecall && <Field label="Time recalled by supervisor"><At value={row.recalled_at} /></Field>}
          {unmanned && <Field label="Unmanned from"><At value={row.unmanned_from_at} /></Field>}
          {!noRecall && <Field label={unmanned ? 'Covered at' : 'Time in'}><At value={row.recalled_time_in_at} /></Field>}
          {showRecall && <Field label="Recalled guard duty end"><At value={row.recalled_duty_end_at} /></Field>}
          {showRecall && <Field label="No. of Hours Duty">{durationLabel(row.recalled_time_in_at, row.recalled_duty_end_at) ?? 'To follow'}</Field>}
          {unmanned && <Field label="Hours Unmanned">{durationLabel(row.unmanned_from_at, row.recalled_time_in_at) ?? 'To follow'}</Field>}
          {hours && (
            <div className="col-span-2" data-testid="counted-hours">
              <dt className="text-xs text-muted-foreground">Hours counted</dt>
              <dd className="text-sm text-foreground">{oneDecimal(hours.counted)} h of {oneDecimal(hours.onDuty)} h on duty</dd>
              {hours.note && <dd className="text-xs text-muted-foreground mt-0.5">{DAR_HOURS_NOTE[hours.note]}</dd>}
            </div>
          )}
          {!unmanned && <Field label="Eligible for hazard pay">{row.hazard_pay === null ? 'To follow' : row.hazard_pay ? 'Yes' : 'No'}</Field>}
          <Field label="Reported by">{row.reported_by_name ?? 'To follow'}</Field>
          {row.reason && (
            <div className="col-span-2"><dt className="text-xs text-gray-500">Reason</dt><dd className="text-sm text-gray-900 whitespace-pre-wrap">{row.reason}</dd></div>
          )}
        </dl>
      )}

      {!legacy && <SendTextCard text={buildReportText(r)} recipients={beyond12Recipients()} initiallyOpen={sent} />}
    </div>
  )
}
