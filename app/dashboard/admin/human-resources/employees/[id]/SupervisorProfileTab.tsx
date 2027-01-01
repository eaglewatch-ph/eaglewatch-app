'use client'

import { startTransition, useActionState, useState } from 'react'
import Link from 'next/link'
import CollapsibleSection from '@/app/dashboard/supervisors-portal/roster/CollapsibleSection'
import { upsertSupervisorProfile } from './supervisor-profile-actions'
import { formatTenure } from '@/lib/tenure'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'
import { PhtDate } from '@/components/datetime/PhtDate'
import { Button } from '@/components/ui/button'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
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

export interface ComplianceStats {
  total: number
  disciplineCases: number
  rate: number
  /** Total biometric violations in the past 12 months for this supervisor's detachments. */
  crosscheckViolations?: number
  /** Biometric violations currently awaiting supervisor response. */
  crosscheckAwaiting?: number
  /** A count read did not come back trusted: the section says so instead of showing zeros. */
  failed?: boolean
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
  complianceStats?: ComplianceStats | null
  /** The supervisor_profiles or employee_training_entries read failed. The form (and its Save) is NOT shown: Save would
   *  blank the real profile (a failed profile read) or wipe the real trainings (delete-then-insert on a failed training read). */
  readFailed?: boolean
  /** The assigned-sites read failed: the Sites box says so and Promotion Order is off, instead of claiming there are no sites. */
  sitesFailed?: boolean
  /** Whether the viewer may edit the human-resources section. Mirrors the
   *  requireSectionEdit('human-resources') gate on upsertSupervisorProfile —
   *  without it a read-only admin sees a Save button that always fails. */
  canEdit?: boolean
  /** Server-computed PHT calendar date (todayPHT()) — reading the clock here
   *  during render would let the server HTML and the device clock disagree
   *  and fail hydration (#418). */
  today: string
}

const TEXT_INPUT = cn(TAP_MD, 'w-full rounded-lg border border-input bg-card px-3 py-2 text-base outline-none md:text-sm focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50')
const LABEL = 'mb-1 block text-xs font-medium text-muted-foreground'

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
    <div className="mt-1 space-y-0.5 text-xs text-muted-foreground" data-testid="supervisor-license-issue">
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

// A recovered read (Retry refreshes the props, not the mounted state) must re-seed the form, or its stale empty trainings
// would show over the real ones and Save would delete them: the key remounts the stateful form when readFailed flips.
export default function SupervisorProfileTab(props: Props) {
  return <SupervisorProfileTabForm key={props.readFailed ? 'read-failed' : 'read-ok'} {...props} />
}

function SupervisorProfileTabForm({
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
  readFailed = false,
  sitesFailed = false,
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
  // The two dates as this form was opened, or as it last saved them: only a change from these is written.
  const [sinceOriginal, setSinceOriginal] = useState(() => p?.start_date ?? '')
  const [orderDateOriginal, setOrderDateOriginal] = useState(() => p?.promotion_order_date ?? '')
  const [seenState, setSeenState] = useState(state)
  if (state !== seenState) {
    setSeenState(state)
    setTypedKept(false)
    if (state?.sinceBaseline !== undefined) setSinceOriginal(state.sinceBaseline ?? '')
    if (state?.orderDateBaseline !== undefined) setOrderDateOriginal(state.orderDateBaseline ?? '')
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

  // The Promotion Order link needs a known assignment; a failed sites read says so instead of "assign first".
  const promotionOrderHref = !sitesFailed && detachmentId
    ? `/dashboard/admin/human-resources/employees/${employeeId}/promotion-order`
    : null
  const promotionOrderOffWhy = sitesFailed ? "Couldn't load the assigned sites" : 'Assign this supervisor to a detachment first'

  const sitesBox = sitesFailed ? (
    <LoadFailedAlert what="the assigned sites" />
  ) : sites.length > 0 ? (
    <div className="rounded-lg border bg-muted/50 px-4 py-3">
      <p className="text-xs font-semibold text-muted-foreground">
        Sites covered ({sites.length})
      </p>
      <p className="mt-0.5 text-xs text-muted-foreground">
        Training changes apply to this person across all sites.
      </p>
      <ul className="mt-2 flex flex-wrap gap-x-3 gap-y-2">
        {sites.map((s) => (
          <li key={s.detachment_id}>
            <Link
              href={`/dashboard/admin/clients/detachments/${s.detachment_id}`}
              className={cn(TAP_MD, 'inline-flex min-w-0 items-center gap-1.5 break-words rounded-full border bg-card px-2 py-0.5 text-xs text-foreground transition-colors hover:border-link hover:text-link')}
              title={s.position ?? undefined}
            >
              {s.detachment_name}
              {s.position && (
                <span className="text-xs text-muted-foreground">
                  · {s.position}
                </span>
              )}
            </Link>
          </li>
        ))}
      </ul>
    </div>
  ) : null

  // Outside the write-gate fieldset: a Try again / Retry button inside it would be disabled for a view-only admin.
  const complianceSection = complianceStats && (
    <CollapsibleSection id="sp.compliance" title="Compliance · RBTDs filed (past 12mo)">
      {complianceStats.failed ? (
        <div className="pt-2"><LoadFailedAlert what="the compliance counts" /></div>
      ) : (
        <>
          <div className="grid grid-cols-3 gap-3 pt-2 text-sm">
            <div className="rounded border bg-muted/50 p-3">
              <div className="text-xs font-medium text-muted-foreground">RBTDs filed</div>
              <div className="mt-1 text-2xl font-bold text-foreground">{complianceStats.total}</div>
            </div>
            <div className="rounded border border-warning-border bg-warning-surface p-3">
              <div className="text-xs font-medium text-warning-fg">Discipline cases</div>
              <div className="mt-1 text-2xl font-bold text-warning-fg-strong">{complianceStats.disciplineCases}</div>
            </div>
            <div className="rounded border border-info-fg/20 bg-info-bg p-3">
              <div className="text-xs font-medium text-info-fg">Discipline rate</div>
              <div className="mt-1 text-2xl font-bold text-info-fg">
                {complianceStats.total > 0 ? `${complianceStats.rate}%` : '—'}
              </div>
            </div>
            {complianceStats.crosscheckViolations !== undefined && (
              <div className="rounded border border-danger-fg/20 bg-danger-bg/50 p-3">
                <div className="text-xs font-medium text-danger-fg">Crosscheck violations</div>
                <div className="mt-1 text-2xl font-bold text-danger-fg">{complianceStats.crosscheckViolations}</div>
                <div className="mt-0.5 text-xs text-danger-fg">past 12 months</div>
              </div>
            )}
            {complianceStats.crosscheckAwaiting !== undefined && (
              <div className={cn('rounded border p-3', complianceStats.crosscheckAwaiting > 0 ? 'border-warning-border bg-warning-surface' : 'bg-muted/50')}>
                <div className={cn('text-xs font-medium', complianceStats.crosscheckAwaiting > 0 ? 'text-warning-fg' : 'text-muted-foreground')}>Awaiting response</div>
                <div className={cn('mt-1 text-2xl font-bold', complianceStats.crosscheckAwaiting > 0 ? 'text-warning-fg-strong' : 'text-foreground')}>{complianceStats.crosscheckAwaiting}</div>
                <div className={cn('mt-0.5 text-xs', complianceStats.crosscheckAwaiting > 0 ? 'text-warning-fg' : 'text-muted-foreground')}>pending justification</div>
              </div>
            )}
          </div>
          {complianceStats.total === 0 && (
            <p className="mt-2 text-xs text-muted-foreground">
              No RBTDs filed in the past 12 months.
            </p>
          )}
          {complianceStats.total > 0 && complianceStats.rate < 20 && (
            <p className="mt-2 text-xs text-muted-foreground">
              Most of this supervisor&apos;s RBTD filings are clean — they&apos;re catching few violations.
            </p>
          )}
          {complianceStats.total > 0 && complianceStats.rate > 60 && (
            <p className="mt-2 text-xs text-muted-foreground">
              High discipline-case rate — likely a problem detachment, or this supervisor is filing RBTDs only when violations are present.
            </p>
          )}
        </>
      )}
    </CollapsibleSection>
  )

  // A failed profile / training read: no form at all. Rendering it would put a Save in front of a blank profile or an
  // empty training list, and Save writes exactly that (blanks over the profile; delete-then-insert over the trainings).
  if (readFailed) {
    return (
      <div className="flex flex-col gap-5">
        <LoadFailedAlert what="the supervisor profile" />
        {sitesBox}
        {allowanceSummary}
        {complianceSection}
        {auditTimeline}
      </div>
    )
  }

  return (
    // Three segments in one form: the write gate (a disabled fieldset, `contents` so it does not alter layout; same idiom as the
    // settings forms) covers the inputs, and the read-only blocks between them stay outside it so their buttons keep working.
    <form onSubmit={handleSubmit} className="flex flex-col gap-5">
      {sitesBox}

      <fieldset disabled={!canEdit} className="contents">
        {/* Always-visible top row */}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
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
          <div className="grid grid-cols-1 gap-4 pt-2 sm:grid-cols-2">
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
              <label className={LABEL}>Supervisor since</label>
              <input type="hidden" name="start_date_original" value={sinceOriginal} />
              <input type="date" name="start_date"
                defaultValue={p?.start_date ?? ''}
                className={TEXT_INPUT} />
              {(() => {
                const t = formatTenure(p?.start_date, today)
                return t ? <p className="mt-1 text-xs text-muted-foreground">Tenure: {t}</p> : null
              })()}
            </div>
            <div>
              <label className={LABEL}>Promotion Order Creation Date</label>
              <div className="flex gap-2">
                <input type="hidden" name="promotion_order_date_original" value={orderDateOriginal} />
                <input type="date" name="promotion_order_date"
                  defaultValue={p?.promotion_order_date ?? ''}
                  className={TEXT_INPUT} />
                {promotionOrderHref ? (
                  <Button asChild variant="outline" className={TAP_MD}>
                    <a href={promotionOrderHref} target="_blank" rel="noreferrer" className={TAP_MD}>Promotion Order</a>
                  </Button>
                ) : (
                  <Button type="button" variant="outline" disabled className={TAP_MD}>Promotion Order</Button>
                )}
              </div>
              {!promotionOrderHref && (
                <p className="mt-1 text-xs text-muted-foreground">{promotionOrderOffWhy}</p>
              )}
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
      </fieldset>

      {allowanceSummary}

      {complianceSection}

      <fieldset disabled={!canEdit} className="contents">
        <CollapsibleSection id="sp.training" title="Training">
          <div className="space-y-2 pt-2">
            {trainingRows.length === 0 && (
              <p className="text-xs italic text-muted-foreground">
                No training records yet. Click &ldquo;+ Add training&rdquo; to log a course or
                certification (e.g. EWI Training D1, BSCC, CSP, First Aid, Firearms
                Cert&hellip;).
              </p>
            )}
            {trainingRows.map((row, i) => (
              <div key={i} className="grid grid-cols-[1fr_auto] items-center gap-2 sm:grid-cols-[1fr_180px_auto]">
                <input
                  type="text"
                  value={row.name}
                  onChange={(e) => updateTraining(i, { name: e.target.value })}
                  placeholder="Training name"
                  className={cn(TEXT_INPUT, 'col-span-2 sm:col-span-1')}
                />
                <input
                  type="date"
                  value={row.completed_date ?? ''}
                  onChange={(e) => updateTraining(i, { completed_date: e.target.value || null })}
                  className={TEXT_INPUT}
                />
                <input type="hidden" name="training_names" value={row.name} />
                <input type="hidden" name="training_dates" value={row.completed_date ?? ''} />
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => removeTraining(i)}
                  className={cn(TAP_ICON_MD, 'px-2 text-xl text-muted-foreground hover:text-danger-fg')}
                  aria-label="Remove training"
                >
                  ×
                </Button>
              </div>
            ))}
            <Button
              type="button"
              variant="link"
              onClick={addTraining}
              className={TAP_MD}
            >
              + Add training
            </Button>
          </div>
        </CollapsibleSection>

        {state?.error && (
          <p className="text-sm text-danger-fg">{state.error}</p>
        )}
        {state?.ok && (
          <p className="text-sm text-success-fg">Saved.</p>
        )}
        {state?.licenseChangedElsewhere && (
          <p role="status" className="text-sm text-warning-fg">
            {typedKept ? 'The licence expiry was changed elsewhere to' : 'The licence expiry was changed elsewhere — it now shows'}{' '}
            {state.licenseBaseline ? <PhtDate ymd={state.licenseBaseline} /> : 'no date'}
            {typedKept ? '; your typed date was kept and will need a refresh to save.' : '.'}
          </p>
        )}

        <div className="flex gap-3 border-t pt-4">
          <Button type="submit" disabled={isPending} className={TAP_MD}>
            {isPending ? 'Saving…' : 'Save Supervisor Profile'}
          </Button>
        </div>
      </fieldset>

      {/* Outside the fieldsets: read-only history, and it may contain links a
          disabled fieldset would make unclickable. */}
      {auditTimeline && <div className="pt-2">{auditTimeline}</div>}
    </form>
  )
}
