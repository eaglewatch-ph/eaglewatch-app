'use client'

import { IasActionsMenu, type IasActionRow } from '@/components/ias/IasActionsMenu'
import { RecordActionForm } from './RecordActionForm'
import { FileIasButton } from './FileIasButton'
import { NudgeButton } from './NudgeButton'
import { isStalled } from '@/lib/dashboard/anomalies/rules/stalled-discipline-predicate'
import type { DrawerCase } from './CaseDrawer'
import type { DeviationCaseRow, NudgeInfo } from './lib/types'
import { NudgedAgoChip } from './NudgedAgoChip'
import { formatCaseDate } from './lib/case-status'
import { formatPhtTimeIso } from '@/lib/datetime/pht'
import { PhtTime } from '@/components/datetime/PhtTime'

function toIasActionRow(r: DeviationCaseRow): IasActionRow {
  return {
    id: r.iasId!,
    blotter_case_no: r.blotterCaseNo,
    deviation: r.deviation,
    incident_who: r.incidentWho,
    incident_what: r.incidentWhat,
    incident_where: r.incidentWhere,
    incident_when: r.incidentWhen,
    incident_why: r.incidentWhy,
    time_observed: r.timeObserved,
    voided_at: r.voidedAt,
    discipline_officer_signed_at: r.disciplineOfficerSignedAt,
  }
}

/** Drawer action box: chooses Record-action / File-IAS / actioned-summary by case
 *  state. `today` (PHT) drives the stalled check that gates the Nudge button;
 *  `canEdit` hides the write affordances (File-IAS / Record-action / Nudge) from
 *  read-only discipline viewers — matching the GuardExplanationUpload canEdit gate
 *  in the drawer body. Nudge notifies and emails the discipline team, so its
 *  actions require Discipline EDIT (requireDisciplineEditor). IasActionsMenu is the shared kebab (its own dialogs server-gate; it also carries
 *  the read-only "View history" item). */
export function DrawerActionSlot(active: DrawerCase, today: string, canEdit: boolean, nudgeMap?: Record<string, NudgeInfo>): React.ReactNode {
  if (active.tab !== 'deviation') return null
  const r = active.row
  if (r.kind === 'flagged') return canEdit ? <div className="px-4 pb-6"><FileIasButton deviationActionId={r.id} /></div> : null
  if (r.voidedAt) return null
  if (r.actionTaken?.trim()) {
    return (
      <div className="px-4 pb-6 space-y-2">
        <div className="rounded-lg border border-emerald-300 bg-emerald-50 p-3 text-sm text-emerald-800">Action recorded: {r.actionTaken}</div>
        <IasActionsMenu ias={toIasActionRow(r)} />
      </div>
    )
  }
  // Unactioned IAS — show the Nudge button only once the case has actually stalled
  // (no action > 2 days), agreeing byte-for-byte with the KPI / anomaly / filter.
  const stalled = r.iasId ? isStalled(r.filedAt, r.actionTaken, today) : false
  const info = r.iasId ? nudgeMap?.[r.iasId] : undefined
  return (
    <div className="px-4 pb-6 space-y-2">
      {canEdit && <RecordActionForm iasId={r.iasId!} />}
      {canEdit && stalled && <NudgeButton iasId={r.iasId!} />}
      {info && (
        <div className="rounded-md border border-amber-200 bg-amber-50/60 px-3 py-2 text-xs text-amber-800">
          <div className="font-medium">
            Nudged {info.count}× · last by {info.by ?? '—'} <NudgedAgoChip at={info.at} title={`${formatCaseDate(info.at)} ${formatPhtTimeIso(info.at)}`} />
          </div>
          {info.recent.length > 1 && (
            <ul className="mt-1 space-y-0.5 text-amber-700">
              {info.recent.map((n, i) => (
                <li key={i}>· {n.by ?? '—'} — {formatCaseDate(n.at)} <PhtTime value={n.at} /></li>
              ))}
            </ul>
          )}
        </div>
      )}
      <IasActionsMenu ias={toIasActionRow(r)} />
    </div>
  )
}

/** Row kebab: IasActionsMenu for IAS-backed deviation rows only. */
export function RowKebab(r: DeviationCaseRow): React.ReactNode {
  if (r.kind !== 'ias' || !r.iasId) return null
  return <IasActionsMenu ias={toIasActionRow(r)} />
}
