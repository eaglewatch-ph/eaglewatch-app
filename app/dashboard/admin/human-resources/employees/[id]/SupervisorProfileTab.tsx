'use client'

import { startTransition, useActionState, useState } from 'react'
import Link from 'next/link'
import CollapsibleSection from '@/app/dashboard/supervisors-portal/roster/CollapsibleSection'
import { upsertSupervisorProfile } from './supervisor-profile-actions'
import { formatTenure } from '@/lib/tenure'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'
import { PhtDate } from '@/components/datetime/PhtDate'
import type { LicenseRecordFact } from './license-record'
import { licenseFieldAfterResult, licenseOriginalAfterResult } from './license-touched'

export interface SupervisorProfile {
  employee_id: string
  license_type: string | null
  screening_start_date: string | null
  screening_date: string | null
  start_date: string | null
  promotion_order_date: string | null
  screening_remarks: string | null
}

export interface TrainingEntry {
  id?: string
  name: string
  completed_date: string | null
}

export interface AssignedSite {
  detachment_id: string
  detachment_name: string
  position: string | null
}

interface Props {
  employeeId: string
  licenseExpiryDate: string | null
  /** Security License record dates (read-only context under the expiry field). Absent/unknown = nothing is shown. */
  licenseRecord?: LicenseRecordFact
  profile: SupervisorProfile | null
  /** Detachment ID for the Promotion Order button. NULL = no current assignment. */
  detachmentId: string | null
  /** Pre-rendered audit timeline (server-rendered). */
  auditTimeline?: React.ReactNode
  /** All current detachment assignments for this employee. */
  sites?: AssignedSite[]
  /** Whether to render the supervisor/SA-only Screening section. */
  showScreening?: boolean
  /** Existing training entries (free-form list). */
  trainings?: TrainingEntry[]
  /** Pre-rendered cross-detachment allowance summary (server-rendered). */
  allowanceSummary?: React.ReactNode
  /** RBTD filing-quality stats, past 12 months. Null if not a registered
   *  supervisor (no linked auth account → never filed via the app). */
  complianceStats?: {
    total: number
    disciplineCases: number
    rate: number
    /** Total biometric violations in the past 12 months for this supervisor's detachments. */
    crosscheckViolations?: number
    /** Biometric violations currently awaiting supervisor response. */
    crosscheckAwaiting?: number
  } | null
  /** Whether the viewer may edit the human-resources section. Mirrors the
   *  requireSectionEdit('human-resources') gate on upsertSupervisorProfile —
   *  without it a read-only admin sees a Save button that always fails. */
  canEdit?: boolean
  /** Server-computed PHT calendar date (todayPHT()) — reading the clock here
   *  during render would let the server HTML and the device clock disagree
   *  and fail hydration (#418). */
  today: string
}

const TEXT_INPUT = cn(TAP_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')
const LABEL = 'block text-xs font-medium text-gray-600 mb-1'

/** Read-only licence issue date, from the Security License record (edited on HR Documents, not here). Props only, no clock. */
function LicenseIssueLine({
  employeeId,
  licenseExpiryDate,
  licenseRecord,
}: {
  employeeId: string
  licenseExpiryDate: string | null
  licenseRecord: LicenseRecordFact
}) {
  if (!licenseRecord.known) return null
  const record = licenseRecord.record
  const documentsHref = `/dashboard/admin/human-resources/employees/${employeeId}?tab=documents`
  const recordExpiry = record?.expiryDate ?? null
  const mismatch = recordExpiry !== null && licenseExpiryDate !== null && recordExpiry !== licenseExpiryDate
  return (
    <div className="mt-1 space-y-0.5 text-xs text-gray-500" data-testid="supervisor-license-issue">
      <p>
        {!record ? (
          'No Security License record on file'
        ) : record.issueDate ? (
          <>Issued <PhtDate ymd={record.issueDate} /></>
        ) : (
          'No issue date on the Security License record'
        )}
        {' · '}
        <Link href={documentsHref} className={cn(TAP_MD, 'inline-flex items-center underline')}>HR Documents</Link>
      </p>
      {mismatch && (
        <p data-testid="supervisor-license-mismatch">
          The record says <PhtDate ymd={recordExpiry} /> — use “Sync licence from this record” on{' '}
          {/* tap-ok: inline prose link mid-sentence; the standalone "HR Documents" link above is the tap target */}
          <Link href={documentsHref} className="underline">HR Documents</Link>
        </p>
      )}
    </div>
  )
}

export default function SupervisorProfileTab({
  employeeId,
  licenseExpiryDate,
  licenseRecord = { known: false },
  profile,
  detachmentId,
  auditTimeline,
  sites = [],
  showScreening = true,
  trainings = [],
  allowanceSummary,
  complianceStats,
  canEdit = false,
  today,
}: Props) {
  const action = upsertSupervisorProfile.bind(null, employeeId)
  const [state, formAction, isPending] = useActionState(action, {})
  const p = profile
  // The licence expiry this form was mounted with, sent as the compare-and-swap baseline. FROZEN: captured once and never
  // re-derived from the prop, so a server refresh that changes the prop cannot move the baseline under a stale typed
  // value. It advances ONLY from an action result that reports the value now on file (`licenseBaseline`, present on
  // success and when a later write failed after the licence was written) — adjusted during render, the documented
  // way to derive state from a changed value, so the very next submit already carries it.
  const [licenseOriginal, setLicenseOriginal] = useState<string>(() => licenseExpiryDate ?? '')
  // `license_touched` (#1693): the date input was edited since the last confirmed baseline. Sent so the server can skip the
  // licence write on a trainings-only save. The server decides the skip (touched !== '1' AND value === original); this
  // flag only reports. It clears ONLY when a result brings a baseline AND the input already shows it: the form stays
  // editable while a save is pending, so "a save finished" is not enough (see license-touched.ts). The input is
  // uncontrolled, so its current value is mirrored in `licenseValue`; `licenseKey` re-mounts it when a licence moved
  // elsewhere must be repainted (defaultValue alone never updates a field the user has touched).
  const [licenseTouched, setLicenseTouched] = useState(false)
  const [licenseValue, setLicenseValue] = useState<string>(() => licenseExpiryDate ?? '')
  const [licenseDefault, setLicenseDefault] = useState<string>(() => licenseExpiryDate ?? '')
  const [licenseKey, setLicenseKey] = useState(0)
  // The last result was a read-only refresh (the licence moved elsewhere) and a different typed date was kept: the
  // original stayed frozen, so the notice must not claim the field shows the on-file value.
  const [typedKept, setTypedKept] = useState(false)
  const [seenState, setSeenState] = useState(state)
  if (state !== seenState) {
    setSeenState(state)
    setTypedKept(false)
    if (state?.licenseBaseline !== undefined) {
      const adopted = licenseOriginalAfterResult(
        { touched: licenseTouched, value: licenseValue }, licenseOriginal, state.licenseBaseline, state.licenseChangedElsewhere,
      )
      setLicenseOriginal(adopted.original)
      setTypedKept(adopted.typedKept)
      const next = licenseFieldAfterResult({ touched: licenseTouched, value: licenseValue }, state.licenseBaseline)
      setLicenseTouched(next.touched)
      if (next.repaint) {
        setLicenseValue(next.value)
        setLicenseDefault(next.value)
        setLicenseKey((k) => k + 1)
      }
    }
  }
  const [trainingRows, setTrainingRows] = useState<TrainingEntry[]>(
    trainings.length > 0 ? trainings : []
  )

  function updateTraining(i: number, patch: Partial<TrainingEntry>) {
    setTrainingRows((prev) => prev.map((r, idx) => idx === i ? { ...r, ...patch } : r))
  }
  function addTraining() {
    setTrainingRows((prev) => [...prev, { name: '', completed_date: null }])
  }
  function removeTraining(i: number) {
    setTrainingRows((prev) => prev.filter((_, idx) => idx !== i))
  }

  function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const fd = new FormData(e.currentTarget)
    startTransition(() => { formAction(fd) })
  }

  const promotionOrderHref = detachmentId
    ? `/dashboard/admin/human-resources/employees/${employeeId}/promotion-order`
    : null

  return (
    <form onSubmit={handleSubmit} className="space-y-5">
      {/* `contents` so the wrapper disables every control without altering
          layout — same idiom as the settings forms (CiSharingSettingsForm et al). */}
      <fieldset disabled={!canEdit} className="contents space-y-5">
      {sites.length > 0 && (
        <div className="rounded-lg border border-slate-200 bg-slate-50 px-4 py-3">
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="text-xs uppercase tracking-wide font-semibold text-slate-500">
                Sites covered ({sites.length})
              </p>
              <p className="text-[11px] text-slate-500 mt-0.5">
                Training changes apply to this person across all sites.
              </p>
            </div>
          </div>
          <ul className="mt-2 flex flex-wrap gap-x-3 gap-y-1.5">
            {sites.map((s) => (
              <li key={s.detachment_id}>
                <Link
                  href={`/dashboard/admin/clients/detachments/${s.detachment_id}`}
                  className={cn(TAP_MD, 'inline-flex items-center gap-1.5 text-xs px-2 py-0.5 rounded-full bg-white border border-slate-200 text-slate-700 hover:border-blue-300 hover:text-blue-700 transition-colors')}
                  title={s.position ?? undefined}
                >
                  {s.detachment_name}
                  {s.position && (
                    <span className="text-[10px] text-slate-400 normal-case">
                      · {s.position}
                    </span>
                  )}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Always-visible top row */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label className={LABEL}>License Type</label>
          <input type="text" name="license_type"
            defaultValue={p?.license_type ?? ''}
            placeholder="e.g. Security Officer License Type II"
            className={TEXT_INPUT} />
        </div>
        <div>
          <label className={LABEL}>Date of Expiry</label>
          <input type="date" name="license_expiry_date" key={licenseKey}
            defaultValue={licenseDefault}
            onChange={(e) => { setLicenseValue(e.target.value); setLicenseTouched(true) }}
            className={TEXT_INPUT} />
          <input type="hidden" name="license_expiry_date_original" value={licenseOriginal} />
          <input type="hidden" name="license_touched" value={licenseTouched ? '1' : '0'} />
          <LicenseIssueLine employeeId={employeeId} licenseExpiryDate={licenseExpiryDate} licenseRecord={licenseRecord} />
        </div>
      </div>

      {showScreening && (
      <CollapsibleSection id="sp.screening" title="Screening">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2">
          <div>
            <label className={LABEL}>Date Start</label>
            <input type="date" name="screening_start_date"
              defaultValue={p?.screening_start_date ?? ''}
              className={TEXT_INPUT} />
          </div>
          <div>
            <label className={LABEL}>Screening Date</label>
            <input type="date" name="screening_date"
              defaultValue={p?.screening_date ?? ''}
              className={TEXT_INPUT} />
          </div>
          <div>
            <label className={LABEL}>Start Date</label>
            <input type="date" name="start_date"
              defaultValue={p?.start_date ?? ''}
              className={TEXT_INPUT} />
            {(() => {
              const t = formatTenure(p?.start_date, today)
              return t ? <p className="mt-1 text-[11px] text-gray-400">Tenure: {t}</p> : null
            })()}
          </div>
          <div>
            <label className={LABEL}>Promotion Order Creation Date</label>
            <div className="flex gap-2">
              <input type="date" name="promotion_order_date"
                defaultValue={p?.promotion_order_date ?? ''}
                className={TEXT_INPUT} />
              {promotionOrderHref ? (
                <a
                  href={promotionOrderHref}
                  target="_blank"
                  rel="noreferrer"
                  className={cn(TAP_MD, 'shrink-0 px-3 py-2 bg-green-600 text-white text-xs font-semibold rounded-lg hover:bg-green-700 inline-flex items-center')}
                >
                  Promotion Order
                </a>
              ) : (
                <span
                  title="Assign this supervisor to a detachment first"
                  className="shrink-0 px-3 py-2 bg-gray-200 text-gray-500 text-xs font-semibold rounded-lg cursor-not-allowed inline-flex items-center"
                >
                  Promotion Order
                </span>
              )}
            </div>
          </div>
          <div className="sm:col-span-2">
            <label className={LABEL}>Remarks</label>
            <textarea name="screening_remarks" rows={3}
              defaultValue={p?.screening_remarks ?? ''}
              className={TEXT_INPUT} />
          </div>
        </div>
      </CollapsibleSection>
      )}

      {allowanceSummary}

      {complianceStats && (
        <CollapsibleSection id="sp.compliance" title="Compliance · RBTDs filed (past 12mo)">
          <div className="grid grid-cols-3 gap-3 text-sm pt-2">
            <div className="rounded border border-gray-200 bg-gray-50 p-3">
              <div className="text-xs font-medium text-gray-600 uppercase tracking-wide">RBTDs Filed</div>
              <div className="mt-1 text-2xl font-bold text-gray-900">{complianceStats.total}</div>
            </div>
            <div className="rounded border border-amber-200 bg-amber-50 p-3">
              <div className="text-xs font-medium text-amber-700 uppercase tracking-wide">Discipline Cases</div>
              <div className="mt-1 text-2xl font-bold text-amber-900">{complianceStats.disciplineCases}</div>
            </div>
            <div className="rounded border border-blue-200 bg-blue-50 p-3">
              <div className="text-xs font-medium text-blue-700 uppercase tracking-wide">Discipline Rate</div>
              <div className="mt-1 text-2xl font-bold text-blue-900">
                {complianceStats.total > 0 ? `${complianceStats.rate}%` : '—'}
              </div>
            </div>
            {complianceStats.crosscheckViolations !== undefined && (
              <div className="rounded border border-rose-200 bg-rose-50 p-3">
                <div className="text-xs font-medium text-rose-700 uppercase tracking-wide">Crosscheck Violations</div>
                <div className="mt-1 text-2xl font-bold text-rose-900">{complianceStats.crosscheckViolations}</div>
                <div className="text-[10px] text-rose-500 mt-0.5">past 12 months</div>
              </div>
            )}
            {complianceStats.crosscheckAwaiting !== undefined && (
              <div className={`rounded border p-3 ${complianceStats.crosscheckAwaiting > 0 ? 'border-amber-200 bg-amber-50' : 'border-gray-200 bg-gray-50'}`}>
                <div className={`text-xs font-medium uppercase tracking-wide ${complianceStats.crosscheckAwaiting > 0 ? 'text-amber-700' : 'text-gray-600'}`}>Awaiting Response</div>
                <div className={`mt-1 text-2xl font-bold ${complianceStats.crosscheckAwaiting > 0 ? 'text-amber-900' : 'text-gray-900'}`}>{complianceStats.crosscheckAwaiting}</div>
                <div className={`text-[10px] mt-0.5 ${complianceStats.crosscheckAwaiting > 0 ? 'text-amber-500' : 'text-gray-400'}`}>pending justification</div>
              </div>
            )}
          </div>
          {complianceStats.total === 0 && (
            <p className="mt-2 text-xs text-gray-500">
              No RBTDs filed in the past 12 months.
            </p>
          )}
          {complianceStats.total > 0 && complianceStats.rate < 20 && (
            <p className="mt-2 text-xs text-gray-600">
              Most of this supervisor&apos;s RBTD filings are clean — they&apos;re catching few violations.
            </p>
          )}
          {complianceStats.total > 0 && complianceStats.rate > 60 && (
            <p className="mt-2 text-xs text-gray-600">
              High discipline-case rate — likely a problem detachment, or this supervisor is filing RBTDs only when violations are present.
            </p>
          )}
        </CollapsibleSection>
      )}

      <CollapsibleSection id="sp.training" title="Training">
        <div className="space-y-2 pt-2">
          {trainingRows.length === 0 && (
            <p className="text-xs text-slate-400 italic">
              No training records yet. Click &ldquo;+ Add training&rdquo; to log a course or
              certification (e.g. EWI Training D1, BSCC, CSP, First Aid, Firearms
              Cert&hellip;).
            </p>
          )}
          {trainingRows.map((row, i) => (
            <div key={i} className="grid grid-cols-[1fr_180px_auto] gap-2 items-center">
              <input
                type="text"
                value={row.name}
                onChange={(e) => updateTraining(i, { name: e.target.value })}
                placeholder="Training name"
                className={TEXT_INPUT}
              />
              <input
                type="date"
                value={row.completed_date ?? ''}
                onChange={(e) => updateTraining(i, { completed_date: e.target.value || null })}
                className={TEXT_INPUT}
              />
              <input type="hidden" name="training_names" value={row.name} />
              <input type="hidden" name="training_dates" value={row.completed_date ?? ''} />
              <button
                type="button"
                onClick={() => removeTraining(i)}
                className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center text-slate-400 hover:text-red-500 text-xl px-2')}
                aria-label="Remove training"
              >
                ×
              </button>
            </div>
          ))}
          <button
            type="button"
            onClick={addTraining}
            className={cn(TAP_MD, 'text-sm text-blue-600 hover:text-blue-800 font-medium')}
          >
            + Add training
          </button>
        </div>
      </CollapsibleSection>

      {state?.error && (
        <p className="text-sm text-red-600">{state.error}</p>
      )}
      {state?.ok && (
        <p className="text-sm text-green-600">Saved.</p>
      )}
      {state?.licenseChangedElsewhere && (
        <p role="status" className="text-sm text-amber-700">
          {typedKept ? 'The licence expiry was changed elsewhere to' : 'The licence expiry was changed elsewhere — it now shows'}{' '}
          {state.licenseBaseline ? <PhtDate ymd={state.licenseBaseline} /> : 'no date'}
          {typedKept ? '; your typed date was kept and will need a refresh to save.' : '.'}
        </p>
      )}

      <div className="flex gap-3 pt-4 border-t border-gray-100">
        <button type="submit" disabled={isPending}
          className={cn(TAP_MD, 'px-4 py-2 bg-blue-600 text-white text-sm font-medium rounded-lg hover:bg-blue-700 disabled:opacity-50')}>
          {isPending ? 'Saving…' : 'Save Supervisor Profile'}
        </button>
      </div>
      </fieldset>

      {/* Outside the fieldset: read-only history, and it may contain links a
          disabled fieldset would make unclickable. */}
      {auditTimeline && <div className="pt-2">{auditTimeline}</div>}
    </form>
  )
}

