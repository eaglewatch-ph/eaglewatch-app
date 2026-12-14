'use client'

import { useEffect, useState, useTransition } from 'react'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { TriangleAlert } from 'lucide-react'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import {
  changeEmployeeRole,
  getSupervisorAssignmentsForEmployee,
  type RoleChangeData,
  type SupervisorAssignmentLite,
} from '@/lib/employees/reclassify'
import {
  RECLASSIFY_TYPE_LABEL,
  RECLASSIFY_UNCONFIRMED_MESSAGE,
  SLOT_REMOVAL_WARNING,
  SUPERVISOR_SLOT_TITLES,
  currentSlotsText,
  reasonRequired,
  reclassifyDirectionLabel,
  roleTargetOptions,
  skipReasonText,
  slotsRemovedText,
  type ReclassifiableType,
} from '@/lib/employees/reclassify-pure'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

export type ChangeRoleAccount = { id: string; email: string; status: string; isPrimary: boolean }

export default function ChangeRoleDialog({
  open, onOpenChange, employeeId, employeeName, employeeType, status, accounts, canAddSlot,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  employeeId: string
  employeeName: string
  employeeType: string
  status: string | null
  accounts: ChangeRoleAccount[]
  /** Viewer also has Clients edit: changeEmployeeRole refuses a detachment slot without it. */
  canAddSlot: boolean
}) {
  const safeRefresh = useSafeRefresh()
  const options = roleTargetOptions(employeeType, status)
  const firstEnabled = options.find((o) => !o.disabledReason)?.type ?? null
  const [target, setTarget] = useState<ReclassifiableType | null>(firstEnabled)
  const [reason, setReason] = useState('')
  const [updateLogin, setUpdateLogin] = useState(accounts.length > 0)
  const [detachmentId, setDetachmentId] = useState('')
  const [slotTitle, setSlotTitle] = useState<string>('Supervisor')
  const [assignments, setAssignments] = useState<SupervisorAssignmentLite[]>([])
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<RoleChangeData | null>(null)
  const [pending, startTransition] = useTransition()

  // Slots are listed so the warning names what will be removed; advisory, so a
  // failed read just leaves the generic warning.
  useEffect(() => {
    if (!open) return
    let live = true
    getSupervisorAssignmentsForEmployee(employeeId).then((a) => { if (live) setAssignments(a) }).catch(() => {})
    return () => { live = false }
  }, [open, employeeId])

  // The employee's type changes after a successful save (the page re-renders):
  // keep the selection valid for the new list.
  useEffect(() => {
    if (!options.some((o) => o.type === target && !o.disabledReason)) setTarget(firstEnabled)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [employeeType, status])

  const chosen = options.find((o) => o.type === target) ?? null
  const needsReason = chosen ? reasonRequired(chosen.direction) : false
  const slotTarget = target === 'supervisor' || target === 'sa'
  const slotAllowed = slotTarget && canAddSlot
  const canReview = !!chosen && !chosen.disabledReason && (!needsReason || reason.trim().length > 0)
    && (!detachmentId || target !== 'supervisor' || !!slotTitle)

  // DetachmentPicker seeds its selection only from defaultValue, so it shows nothing chosen every time it mounts. Whenever it is not on
  // screen (target switched to Guard, result panel, dialog closed) drop the stored slot too, or run() would submit a detachment the form
  // no longer shows.
  const pickerShown = open && !result && options.length > 0 && slotAllowed
  useEffect(() => {
    if (!pickerShown) { setDetachmentId(''); setSlotTitle('Supervisor') }
  }, [pickerShown])

  function close(next: boolean) {
    if (!next) { setResult(null); setError(null); setReason(''); setDetachmentId(''); setSlotTitle('Supervisor') }
    onOpenChange(next)
  }

  function run() {
    if (!chosen || !target) return
    setError(null)
    startTransition(async () => {
      try {
        const res = await changeEmployeeRole({
          employeeId,
          toType: target,
          reason: reason.trim() || null,
          detachmentId: slotAllowed && detachmentId ? detachmentId : null,
          slotPosition: slotAllowed && detachmentId ? (target === 'sa' ? 'Security Assistant' : slotTitle) : null,
          updateLoginAccess: updateLogin && accounts.length > 0,
        })
        // The server answered (ok or a returned error): drop a stale connection-lost toast. An ok revalidates the profile, so only a returned error can owe a refresh.
        const refreshOwed = noteServerReached()
        setConfirmOpen(false)
        if ('error' in res) {
          setError(res.error)
          // An uncertain failure may follow a committed change: repaint once so the page shows the truth.
          if (res.uncertain || refreshOwed) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT, startTransition })
          return
        }
        setResult(res.data)
      } catch (e) {
        if ((e as { digest?: string } | null)?.digest?.startsWith('NEXT_REDIRECT')) throw e
        addBreadcrumbLazy('action.rejected', 'employee-profile:change-role')
        setConfirmOpen(false)
        setError(actionFailureText(e, RECLASSIFY_UNCONFIRMED_MESSAGE))
        // Inside the transition that locks the form: the lock holds until the probe decides.
        if (!isSignedOutRejection(e)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT, startTransition })
      }
    })
  }

  const fromLabel = RECLASSIFY_TYPE_LABEL[employeeType as ReclassifiableType] ?? employeeType

  return (
    <>
      <Dialog open={open} onOpenChange={close}>
        <DialogContent className="sm:max-w-lg max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Change role for {employeeName}</DialogTitle>
            <DialogDescription>
              Moves them between Guard, Supervisor and Security Assistant in one step: their record, history,
              login access and detachment slots stay in step.
            </DialogDescription>
          </DialogHeader>

          {options.length === 0 ? (
            <p className="text-sm text-muted-foreground">This record cannot change role from here (office records are not supported).</p>
          ) : result ? (
            <div className="space-y-3 text-sm" role="status">
              <p className="font-medium text-success-fg">
                {reclassifyDirectionLabel(result.direction)}: {RECLASSIFY_TYPE_LABEL[result.fromType as ReclassifiableType] ?? result.fromType}
                {' → '}{RECLASSIFY_TYPE_LABEL[result.toType as ReclassifiableType] ?? result.toType}
              </p>
              <ul className="list-disc pl-5 text-foreground space-y-1">
                <li>{slotsRemovedText(result.slotsRemoved.length)}</li>
                {result.slotAdded && <li>Added to the new detachment as {result.slotAdded.position}.</li>}
                {!result.loginAccessRequested && <li>Login access was left unchanged.</li>}
                {result.accounts.map((a) => (
                  <li key={a.accountId}>
                    {a.email ?? 'A login account'}:{' '}
                    {a.status === 'updated'
                      ? `roles updated (${(a.after ?? []).join(', ')}).`
                      : `left unchanged — it ${skipReasonText(a.reason ?? '')}.`}
                  </li>
                ))}
              </ul>
              <DialogFooter>
                <Button type="button" className={TAP_MD} onClick={() => close(false)}>Done</Button>
              </DialogFooter>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="space-y-1">
                <Label htmlFor="change-role-target">Change from {fromLabel} to</Label>
                <select
                  id="change-role-target"
                  value={target ?? ''}
                  onChange={(e) => setTarget(e.target.value as ReclassifiableType)}
                  className={cn(TAP_SELECT_MD, 'w-full border border-input rounded-md px-2 text-base md:text-sm')}
                >
                  {options.map((o) => (
                    <option key={o.type} value={o.type} disabled={!!o.disabledReason}>
                      {o.label}{o.disabledReason ? ' (not available)' : ''}
                    </option>
                  ))}
                </select>
                {options.filter((o) => o.disabledReason).map((o) => (
                  <p key={o.type} className="text-xs text-muted-foreground">{o.label}: {o.disabledReason}</p>
                ))}
              </div>

              <div className="space-y-1">
                <Label htmlFor="change-role-reason">Reason{needsReason ? ' (required)' : ' (optional)'}</Label>
                <Textarea id="change-role-reason" rows={2} value={reason} onChange={(e) => setReason(e.target.value)} />
              </div>

              {/* role="note": a standing warning, not a failure announcement (the error line below is the alert). */}
              <Alert role="note" className="border-warning-border bg-warning-surface px-3 py-2 text-xs text-warning-fg-strong">
                <TriangleAlert aria-hidden="true" />
                <AlertDescription className="text-xs text-warning-fg-strong">
                  <p>
                    {SLOT_REMOVAL_WARNING}
                    {assignments.length > 0 && <> {currentSlotsText(assignments)}</>}
                  </p>
                </AlertDescription>
              </Alert>

              {slotTarget && !canAddSlot && (
                <p className="text-xs text-muted-foreground">
                  Adding to a detachment needs Clients edit access; use the detachment&apos;s Supervisors tab.
                </p>
              )}

              {slotAllowed && (
                <div className="space-y-2">
                  <Label htmlFor="change-role-detachment">Add to a detachment (optional)</Label>
                  <DetachmentPicker
                    name="detachment_id"
                    onChange={(d) => setDetachmentId(d?.id ?? '')}
                    placeholder="Search detachment by name…"
                  />
                  {detachmentId && (target === 'sa' ? (
                    <p className="text-xs text-muted-foreground">Slot title: Security Assistant.</p>
                  ) : (
                    <div className="space-y-1">
                      <Label htmlFor="change-role-slot-title">Slot title</Label>
                      <select
                        id="change-role-slot-title"
                        value={slotTitle}
                        onChange={(e) => setSlotTitle(e.target.value)}
                        className={cn(TAP_SELECT_MD, 'w-full border border-input rounded-md px-2 text-base md:text-sm')}
                      >
                        {SUPERVISOR_SLOT_TITLES.map((t) => <option key={t} value={t}>{t}</option>)}
                      </select>
                    </div>
                  ))}
                </div>
              )}

              {accounts.length > 0 ? (
                <div className="space-y-1">
                  <label className={cn(TAP_MD, 'flex items-start gap-2 text-sm')}>
                    {/* tap-ok: the wrapping label (TAP_MD) is the real tap target */}
                    <input
                      type="checkbox"
                      className="mt-1"
                      checked={updateLogin}
                      onChange={(e) => setUpdateLogin(e.target.checked)}
                    />
                    <span>
                      Also update their login access
                      <span className="block text-xs text-muted-foreground">
                        Sets the Guard / Supervisor / SA roles on: {accounts.map((a) => a.email).join(', ')}.
                        Admin accounts, deactivated accounts and accounts shared with another employee are left alone and reported.
                      </span>
                    </span>
                  </label>
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">No login account is linked, so there is no login access to update.</p>
              )}

              {error && <p className="text-sm text-danger-fg" role="alert">{error}</p>}

              <DialogFooter>
                <Button type="button" variant="outline" className={TAP_MD} onClick={() => close(false)}>Cancel</Button>
                <Button type="button" className={TAP_MD} disabled={!canReview || pending} onClick={() => setConfirmOpen(true)}>
                  Review change
                </Button>
              </DialogFooter>
            </div>
          )}
        </DialogContent>
      </Dialog>

      <ConfirmActionDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={`Change ${employeeName} to ${target ? RECLASSIFY_TYPE_LABEL[target] : ''}?`}
        description={
          <>
            This changes their record from {fromLabel} to {target ? RECLASSIFY_TYPE_LABEL[target] : ''}, removes all
            current detachment slots
            {updateLogin && accounts.length > 0 ? ' and updates their login roles' : ' and leaves their login roles unchanged'}.
            It is recorded in their history.
          </>
        }
        confirmLabel="Change role"
        pendingLabel="Changing…"
        pending={pending}
        onConfirm={run}
      />
    </>
  )
}
