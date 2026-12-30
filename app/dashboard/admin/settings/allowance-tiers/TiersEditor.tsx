// app/dashboard/admin/settings/allowance-tiers/TiersEditor.tsx
'use client'

import { Fragment, useRef, useState, useTransition } from 'react'
import { flushSync } from 'react-dom'
import { OctagonAlert, X } from 'lucide-react'
import { saveTierVersion, type SaveTierVersionInput } from './actions'
import TierRowsTable from './TierRowsTable'
import type { TierRow } from '@/lib/allowance/types'
import {
  TIER_FIELDS, checkTierDraft, tierChanges, tierVersionState,
  type TierDraftRow, type TierTimeline, type TierValues,
} from '@/lib/allowance/tier-draft'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { PhtDate } from '@/components/datetime/PhtDate'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { Panel } from '@/components/ui/panel'
import { StatusChip } from '@/components/ui/status-chip'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'
import { SOFT_DISABLED } from '@/lib/ui/soft-disabled'
import { cn } from '@/lib/utils'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

interface Props {
  /** null = the tiers read did not come back. */
  current: TierRow[] | null
  currentVersion: number | null
  /** The version in use and those set to start later: how far back a new start date may go, and what it replaces. */
  timeline: TierTimeline
  canEdit?: boolean
  /** Server-computed PHT calendar date (todayPHT()) — seeds the new-version
   *  date input. Reading Date.now() here during render could disagree
   *  between the SSR pass and the device clock and fail hydration (#418). */
  today: string
}

const NEW_ROW: TierDraftRow = { threshold: '', amount: '', per_guard_addl: '100' }
const HEADINGS = ['Guards (at least)', 'Amount (₱)', 'Extra per guard (₱)']
const DATE_ID = 'tiers-start'
const boxId = (i: number, key: string) => `tier-${i}-${key}`

function toEditable(r: TierRow): TierDraftRow {
  return { threshold: String(r.threshold), amount: String(r.amount), per_guard_addl: String(r.per_guard_addl) }
}

type FormProps = Omit<Props, 'current'> & { current: TierRow[] }

// The form stays mounted over a later read that does not come back, so the typed draft and the save's message survive; it
// never mounts before a first good read, where an empty form would offer v1 over the live schedule.
export default function TiersEditor({ current, currentVersion, ...rest }: Props) {
  const [last, setLast] = useState(current && { current, currentVersion })
  if (current && current !== last?.current) setLast({ current, currentVersion })
  const read = current ? { current, currentVersion } : last
  const alert = <LoadFailedAlert what="the allowance tiers" />
  if (!read) return alert
  return (
    <div className="space-y-3">
      {!current && alert}
      <TiersForm {...rest} {...read} />
    </div>
  )
}

function TiersForm({ current, currentVersion, timeline, canEdit = true, today }: FormProps) {
  const [rows, setRows] = useState<TierDraftRow[]>(current.length ? current.map(toEditable) : [NEW_ROW])
  // What the draft rows were based on, pinned with them: a refresh brings newer props but leaves the draft as it was, so the
  // save's version check, the date check and the list of changes must compare with where the draft started, not the live props.
  const [base, setBase] = useState<{ version: number | null; start: string | null; rows: TierValues[] } & TierTimeline>(
    { version: currentVersion, start: current[0]?.effective_from ?? null, rows: current, ...timeline },
  )
  const [effectiveFrom, setEffectiveFrom] = useState<string>(today)
  const [showErrors, setShowErrors] = useState(false)
  // The confirm dialog's content; kept after it closes so it does not empty while animating out.
  const [plan, setPlan] = useState<SaveTierVersionInput | null>(null)
  const [confirmOpen, setConfirmOpen] = useState(false)
  // Taken by the first confirm press, so a second one (a button still on screen while the dialog closes) sends nothing.
  const unsent = useRef<SaveTierVersionInput | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [savedMsg, setSavedMsg] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()
  const safeRefresh = useSafeRefresh()

  const updateRow = (i: number, k: keyof TierDraftRow, v: string) => {
    setRows((rs) => rs.map((r, j) => (j === i ? { ...r, [k]: v } : r)))
  }
  const addRow = () => setRows((rs) => [...rs, NEW_ROW])
  const removeRow = (i: number) => setRows((rs) => rs.filter((_, j) => j !== i))

  const check = checkTierDraft({ rows, effectiveFrom, currentStart: base.inForce?.start ?? null, previousEnd: base.previousEnd })

  const handleSave = () => {
    if (isPending) return
    setError(null); setSavedMsg(null)
    if (!check.parsed) {
      flushSync(() => setShowErrors(true)) // the message is under the box before focus reaches it
      const badRow = check.rowErrors.findIndex((e) => Object.keys(e).length > 0)
      const badField = TIER_FIELDS.find(({ key }) => check.rowErrors[badRow]?.[key])
      const id = badField ? boxId(badRow, badField.key) : check.dateError ? DATE_ID : null
      if (id) document.getElementById(id)?.focus()
      return
    }
    setShowErrors(false)
    const next = { effectiveFrom, expectedVersion: base.version, rows: check.parsed }
    unsent.current = next
    setPlan(next)
    setConfirmOpen(true)
  }

  const handleConfirm = () => {
    const sent = unsent.current
    if (!sent) return
    unsent.current = null
    // Closed at once, so the answer (refused, did not arrive, saved) shows on the page; focus returns to the Save button,
    // which stays focusable (aria-disabled) while the save runs.
    setConfirmOpen(false)
    // saveTierVersion no longer revalidatePath: this handler is the one repaint. The save is one database
    // transaction, but a rejection (the answer lost on the way back) can follow a
    // committed write: repaint on those paths too, or the page shows a stale current version (a returned error repaints probed, in the finally; a
    // REJECTION repaints probed, h34, with the unsaved-edits wording).
    startTransition(async () => {
      let repaint = false
      try {
        const result = await saveTierVersion(sent)
        noteServerReached() // the server answered: drop a stale connection toast; every path below repaints (an owed refresh included)
        if ('error' in result) { setError(result.error); repaint = true; return }
        setSavedMsg(`Saved as version ${result.data.version}.`)
        // This editor's own save: the draft now IS that version, so the next save builds on it. The rows already hold
        // the saved values; they are not rewritten, so an edit typed while the save was in flight survives.
        // Versions set to start on or after its date are replaced by it.
        const mine = { version: result.data.version, start: sent.effectiveFrom }
        setBase({
          version: mine.version, start: mine.start, rows: sent.rows,
          ...(mine.start > today
            ? { inForce: base.inForce, previousEnd: base.previousEnd, upcoming: [...base.upcoming.filter((v) => v.start < mine.start), mine] }
            : { inForce: mine, upcoming: [] }),
        })
        await safeRefresh({ startTransition }) // awaited: the form stays locked until the refreshed page lands
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'allowance-tiers:save-tiers')
        setError(actionFailureText(e, 'Save failed — check your connection and try again. The new tier version may already be saved.'))
        // Awaited inside the transition: the form stays locked until the refresh is decided.
        if (!isSignedOutRejection(e)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
      } finally {
        // a returned error (the action answered): the form still holds the user's edits, so a failed probe says "your changes are still here"
        if (repaint) await safeRefresh({ startTransition, message: UNSAVED_EDITS_TOAST_TEXT })
      }
    })
  }

  // The heading names the newer of the version read and the version this form saved: a save whose re-read did not load must not
  // leave the old version "In use".
  const saved = base.version !== null && (currentVersion === null || base.version > currentVersion)
  const version = saved ? base.version : currentVersion
  const start = saved ? base.start : current[0]?.effective_from
  const scheduled = version !== null && Boolean(start)
    && tierVersionState({ effective_from: start as string, effective_to: null }, today) === 'scheduled'
  const title = version === null ? 'No tiers yet' : (
    <span className="flex flex-wrap items-center gap-2">
      Version {version}
      <StatusChip tone={scheduled ? 'info' : 'success'}>{scheduled ? 'Starts later' : 'In use'}</StatusChip>
      {start && (
        <span className="text-sm font-normal text-muted-foreground">
          {scheduled ? 'from' : 'since'} <PhtDate ymd={start} />
        </span>
      )}
    </span>
  )
  const extraNote = <p className="mt-2 text-xs text-muted-foreground">Extra per guard is kept for reference. No allowance adds it today.</p>

  if (!canEdit) {
    return (
      <Panel title={title}>
        {current.length > 0 && <><TierRowsTable rows={current} />{extraNote}</>}
      </Panel>
    )
  }

  const dateError = showErrors ? check.dateError : undefined
  const changes = plan ? tierChanges(base.rows, plan.rows) : []

  return (
    <Panel title={title}>
      <table className="w-full max-w-2xl table-fixed text-sm">
        <thead className="text-xs text-muted-foreground">
          <tr>
            {HEADINGS.map((h) => (
              // Right padding = the box's own (border + px-2) plus the cell's, so the heading ends where the number does.
              <th key={h} scope="col" className="pb-1 pl-1 pr-[13px] text-right align-bottom font-medium">{h}</th>
            ))}
            <th className="w-11"><span className="sr-only">Remove</span></th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => {
            const errors = showErrors ? check.rowErrors[i] : {}
            const messages = TIER_FIELDS.filter(({ key }) => errors[key])
            return (
              <Fragment key={i}>
                <tr>
                  {TIER_FIELDS.map(({ key, label }) => (
                    <td key={key} className="px-1 py-1">
                      <Input
                        id={boxId(i, key)}
                        aria-label={`${label} for tier ${i + 1}`}
                        aria-invalid={errors[key] ? true : undefined}
                        aria-describedby={errors[key] ? `${boxId(i, key)}-error` : undefined}
                        inputMode={key === 'threshold' ? 'numeric' : 'decimal'}
                        autoComplete="off"
                        value={r[key]}
                        onChange={(e) => updateRow(i, key, e.target.value)}
                        className={cn(TAP_MD, 'px-2 text-right tabular-nums')}
                      />
                    </td>
                  ))}
                  <td className="py-1 text-right">
                    <Button type="button" variant="ghost" size="icon" aria-label={`Remove tier ${i + 1}`} onClick={() => removeRow(i)} className={TAP_ICON_MD}>
                      <X aria-hidden="true" />
                    </Button>
                  </td>
                </tr>
                {messages.length > 0 && (
                  <tr>
                    <td colSpan={4} className="px-1 pb-2 text-sm text-danger-fg">
                      {messages.map(({ key }) => <p key={key} id={`${boxId(i, key)}-error`}>{errors[key]}</p>)}
                    </td>
                  </tr>
                )}
              </Fragment>
            )
          })}
        </tbody>
      </table>
      {extraNote}
      {showErrors && check.formError && <p role="alert" className="mt-2 text-sm text-danger-fg">{check.formError}</p>}

      <Button type="button" variant="outline" onClick={addRow} className={cn(TAP_MD, 'mt-3')}>Add tier</Button>

      <div className="mt-4 space-y-1">
        <Label htmlFor={DATE_ID}>Start date</Label>
        <Input
          id={DATE_ID}
          type="date"
          aria-invalid={dateError ? true : undefined}
          aria-describedby={dateError ? `${DATE_ID}-error` : undefined}
          value={effectiveFrom}
          onChange={(e) => setEffectiveFrom(e.target.value)}
          className={cn(TAP_MD, 'w-48')}
        />
        {dateError && <p id={`${DATE_ID}-error`} className="text-sm text-danger-fg">{dateError}</p>}
      </div>

      {error && (
        <Alert variant="destructive" className="mt-4">
          <OctagonAlert aria-hidden="true" />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {savedMsg && <p role="status" className="mt-4 text-sm text-success-fg">{savedMsg}</p>}

      <div className="mt-4">
        <Button type="button" onClick={handleSave} aria-disabled={isPending || undefined} className={cn(TAP_MD, isPending && SOFT_DISABLED)}>
          {isPending ? 'Saving…' : 'Save as new version'}
        </Button>
      </div>

      <ConfirmActionDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="Save these tiers as a new version?"
        description={plan && (
          <>
            <span className="block">
              They start on <PhtDate ymd={plan.effectiveFrom} />. A saved version cannot be edited or deleted, only replaced by a newer one.
            </span>
            {base.inForce && plan.effectiveFrom === base.inForce.start && (
              <span className="mt-2 block">Version {base.inForce.version} starts on the same day, so it will no longer be used on any date.</span>
            )}
            {base.upcoming.filter((v) => v.start >= plan.effectiveFrom).map((v) => (
              <span key={v.version} className="mt-2 block">
                Version {v.version} was set to start on <PhtDate ymd={v.start} />, so it will no longer be used on any date.
              </span>
            ))}
            {plan.effectiveFrom < today && (
              <span className="mt-2 block">This date has already passed, so allowances shown for dates since then will change.</span>
            )}
          </>
        )}
        confirmLabel="Save new version"
        onConfirm={handleConfirm}
      >
        {changes.length > 0 ? (
          <ul tabIndex={0} aria-label="Changes" className="max-h-[35dvh] space-y-1 overflow-y-auto text-sm">
            {changes.map((line) => <li key={line}>{line}</li>)}
          </ul>
        ) : (
          <p className="text-sm">
            The tiers are the same as version {base.version}.{plan?.effectiveFrom !== base.start && ' Only the start date changes.'}
          </p>
        )}
      </ConfirmActionDialog>
    </Panel>
  )
}
