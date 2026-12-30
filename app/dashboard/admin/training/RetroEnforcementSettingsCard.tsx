'use client'

import { useState, useTransition } from 'react'
import Link from 'next/link'
import { toast } from 'sonner'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { Info } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Panel } from '@/components/ui/panel'
import { SegmentedToggle } from '@/components/ui/segmented-toggle'
import { setRetroEnforcementMode, setCurriculumRetroEnforced, setRetroGraceDays, setRetroScheduledHardAt, previewRetroLock } from './actions'
import { RetroExemptionsPanel, type ExemptionRow, type EnforcedCurriculumOption } from './RetroExemptionsPanel'
import { RetroLockPreviewPanel } from './RetroLockPreviewPanel'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { PhtDate } from '@/components/datetime/PhtDate'

type Mode = 'off' | 'soft' | 'hard'
type Result = { ok: true } | { ok: false; error: string }

const MODES: { value: Mode; label: string; hint: string }[] = [
  { value: 'off', label: 'Off', hint: 'No re-certification nudges or locks on any curriculum.' },
  { value: 'soft', label: 'Soft', hint: 'Banner when an enforced curriculum is incomplete or its refresher is overdue. Never blocks.' },
  { value: 'hard', label: 'Hard', hint: 'After the grace period, restricts dashboard access (duty surfaces always reachable) until they comply.' },
]

// A change waiting on its confirm box, with what the server says it would lock.
type LockChange = { kind: 'curriculum'; id: string; name: string } | { kind: 'grace'; days: number }
type PendingLock = LockChange & { locked: number; newlyLocked: number }

const PREVIEW_MSG = 'The number of guards could not be checked, so nothing was changed. Please try again.'
const dayCount = (n: number) => `${n} day${n === 1 ? '' : 's'}`

function lockSummary({ locked, newlyLocked }: PendingLock) {
  if (newlyLocked === 0) return `Nobody more is restricted today (${locked} guard${locked === 1 ? '' : 's'} restricted in total).`
  return `${newlyLocked} more guard${newlyLocked === 1 ? '' : 's'} will be restricted at once, ${locked} in total.`
}

export interface RetroCurriculumRow { id: string; name: string; isDefault: boolean; retroEnforced: boolean }
export interface RetroImpactView {
  locked: number; withinGrace: number; compliant: number
  lockedGuards: { employeeId: string; fullName: string; guardCode: string | null; detachmentName: string | null; reason: string | null; curriculumName: string | null; graceEndsAt: string | null }[]
}

export function RetroEnforcementSettingsCard({
  mode, graceDays, curricula, impact, exemptions, enforcedCurricula, scheduledHardAt,
}: { mode: Mode; graceDays: number; curricula: RetroCurriculumRow[]; impact: RetroImpactView; exemptions: ExemptionRow[]; enforcedCurricula: EnforcedCurriculumOption[]; scheduledHardAt: string | null }) {
  const safeRefresh = useSafeRefresh()
  const [current, setCurrent] = useState<Mode>(mode)
  const [grace, setGrace] = useState<number>(graceDays)
  const [schedDate, setSchedDate] = useState(scheduledHardAt ? scheduledHardAt.slice(0, 10) : '')
  const savedSchedDate = scheduledHardAt ? scheduledHardAt.slice(0, 10) : ''
  const [pendingHard, setPendingHard] = useState(false)
  const [pendingSchedule, setPendingSchedule] = useState(false)
  const [pendingLock, setPendingLock] = useState<PendingLock | null>(null)
  const [isChecking, setIsChecking] = useState(false)
  const [isSaving, startTransition] = useTransition()
  const busy = isSaving || isChecking
  // A refresh after a rejected-but-landed write hands the card the server's mode; follow it
  // (adjust state when a prop changes — render-time, no effect) and close the confirm panel.
  const [seenMode, setSeenMode] = useState<Mode>(mode)
  if (mode !== seenMode) {
    setSeenMode(mode)
    setCurrent(mode)
    setPendingHard(false)
    setPendingSchedule(false)
    setPendingLock(null)
  }
  const enforcedCount = curricula.filter((c) => c.retroEnforced).length

  // One settlement shape for every write on this card (rule S): success → onOk + one refresh;
  // returned failure → the server's error, no refresh (unless an earlier rejected save left one owed);
  // rejection → breadcrumb + message + one refresh through useSafeRefresh, awaited inside the transition
  // (`isSaving` locks the card until the probe is decided). `typed`: the grace / schedule field keeps what
  // the admin typed, so an unreachable server says "your changes are still here". A confirm box closes once the write has settled.
  function save(label: string, call: () => Promise<Result>, onOk: () => void, typed = false) {
    startTransition(async () => {
      let repaint = false
      try {
        const res = await call()
        const refreshOwed = noteServerReached() // no write on this card revalidates: an ok is followed by the refresh below
        if (res.ok) { onOk(); await safeRefresh({ startTransition }) } else { toast.error(res.error); repaint = refreshOwed }
      } catch (e) {
        addBreadcrumbLazy('action.rejected', `training:${label}`)
        toast.error(actionFailureText(e, 'Save failed — check your connection and try again. The setting may already be saved.'))
        if (!isSignedOutRejection(e)) repaint = true
      } finally {
        if (repaint) await safeRefresh({ ...(typed ? { message: UNSAVED_EDITS_TOAST_TEXT } : {}), startTransition })
        // Closed inside the transition: the box stays up, locked, until the new values land.
        startTransition(() => { setPendingHard(false); setPendingSchedule(false); setPendingLock(null) })
      }
    })
  }
  function applyMode(next: Mode) {
    save('retro-mode', () => setRetroEnforcementMode(next), () => {
      setCurrent(next); toast.success(`Re-certification enforcement set to ${next}.`)
    })
  }
  function onSelect(next: Mode) {
    if (next === current) return
    if (next === 'hard') { setPendingHard(true); return }
    setPendingHard(false); applyMode(next)
  }
  // In hard mode, one more enforced curriculum or a shorter grace period can lock guards on their next request: count
  // them first. A count that does not load writes nothing.
  async function askFirst(change: LockChange) {
    setIsChecking(true)
    try {
      const res = await previewRetroLock(change.kind === 'curriculum' ? { enforceCurriculumId: change.id } : { graceDays: change.days })
      if (res.ok) setPendingLock({ ...change, locked: res.locked, newlyLocked: res.newlyLocked })
      else toast.error(res.error)
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'training:retro-preview')
      toast.error(actionFailureText(e, PREVIEW_MSG))
    } finally {
      setIsChecking(false)
    }
  }
  function writeCurriculum(id: string, enabled: boolean) {
    save('retro-curriculum', () => setCurriculumRetroEnforced(id, enabled), () => {
      toast.success(enabled ? 'Curriculum enforced.' : 'Curriculum no longer enforced.')
    })
  }
  function toggleCurriculum({ id, name }: RetroCurriculumRow, enabled: boolean) {
    if (enabled && current === 'hard') void askFirst({ kind: 'curriculum', id, name })
    else writeCurriculum(id, enabled)
  }
  function writeGrace(days: number) {
    save('retro-grace', () => setRetroGraceDays(days), () => {
      toast.success(`Grace set to ${dayCount(days)}.`)
    }, true)
  }
  function saveGrace() {
    if (current === 'hard' && grace < graceDays) void askFirst({ kind: 'grace', days: grace })
    else writeGrace(grace)
  }
  function saveSchedule() {
    const iso = schedDate ? new Date(`${schedDate}T00:00:00.000Z`).toISOString() : null
    save('retro-schedule', () => setRetroScheduledHardAt(iso), () => {
      toast.success(iso ? 'Automatic switch scheduled.' : 'Schedule cleared.')
    }, true)
  }
  // A date leads to hard mode, so it is confirmed; saving an emptied field only clears the schedule.
  function onSaveSchedule() {
    if (schedDate) setPendingSchedule(true)
    else saveSchedule()
  }
  function clearSchedule() {
    setSchedDate('')
    save('retro-schedule-clear', () => setRetroScheduledHardAt(null), () => { toast.success('Schedule cleared.') })
  }

  return (
    <Panel title="Re-certification enforcement">
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">
        Independently enforces selected curricula on <strong>all active guards</strong> (including deployed) — an
        incomplete enrolment or an overdue refresher nudges (soft) or, after the grace period, restricts access
        (hard). Duty surfaces — sound-off, DTR, settings, notifications, training — are never blocked.
      </p>

      {enforcedCount === 0 && (
        <div className="flex items-start gap-2 rounded-lg bg-warning-bg p-2.5 text-xs text-warning-fg">
          <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          <span>No curriculum is enforced yet — this gate is inactive regardless of the mode below.</span>
        </div>
      )}

      {/* Mode */}
      <fieldset disabled={busy} className="min-w-0 border-0 p-0">
        <SegmentedToggle label="Re-certification enforcement mode" options={MODES} value={current} onChange={onSelect} />
      </fieldset>
      <p className="text-xs text-muted-foreground">{MODES.find((m) => m.value === current)?.hint}</p>

      {/* Enforced curricula checklist */}
      <div className="space-y-1.5">
        <div className="text-xs font-medium">Enforced curricula</div>
        {curricula.map((c) => (
          <label key={c.id} className={cn('flex items-center gap-2 text-sm', TAP_MD)}>
            {/* tap-ok: native checkbox — the wrapping <label> carries TAP_MD and forwards the tap */}
            <input type="checkbox" checked={c.retroEnforced} disabled={busy}
              onChange={(e) => toggleCurriculum(c, e.target.checked)} className="h-4 w-4" />
            <span className="min-w-0 break-words">{c.name}{c.isDefault && <span className="ml-1 text-xs text-muted-foreground">(default)</span>}</span>
          </label>
        ))}
      </div>

      {/* Grace */}
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-xs font-medium">
          Grace period (days)
          <input type="number" min={0} max={365} value={grace} disabled={busy}
            onChange={(e) => setGrace(Math.max(0, Math.min(365, Number.parseInt(e.target.value || '0', 10))))}
            className={cn('mt-1 block w-24 rounded-md border border-input bg-background px-2 py-1.5 text-base font-normal md:text-sm', TAP_MD)} />
        </label>
        <Button type="button" variant="outline" disabled={busy || grace === graceDays} onClick={saveGrace} className={TAP_MD}>Save</Button>
      </div>

      {/* Scheduled automatic switch */}
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-xs font-medium">
          Automatic switch to hard on
          <input type="date" value={schedDate} disabled={busy} onChange={(e) => setSchedDate(e.target.value)} className={cn('mt-1 block rounded-md border border-input bg-background px-2 py-1.5 text-base font-normal md:text-sm', TAP_MD)} />
        </label>
        <Button type="button" variant="outline" disabled={busy || schedDate === savedSchedDate} onClick={onSaveSchedule} className={TAP_MD}>Save</Button>
        {scheduledHardAt && (
          <Button type="button" variant="ghost" disabled={busy} onClick={clearSchedule} className={TAP_MD}>Clear</Button>
        )}
      </div>

      {/* The saved value is 8:00 AM Manila of the day; the sweep that acts on it runs daily at 11:00 AM (vercel.json). */}
      <p className="text-xs text-muted-foreground">
        Switches to hard around 11:00 AM (Manila time) on that date. It only switches from Soft.
        {current === 'off' && ' The mode is Off now, so nothing will switch until you choose Soft.'}
      </p>

      {/* Exemptions */}
      <RetroExemptionsPanel exemptions={exemptions} enforcedCurricula={enforcedCurricula} mode={current} />

      {/* Impact counts */}
      <div className="grid grid-cols-3 gap-3 text-sm">
        <div className="min-w-0 rounded-lg bg-danger-bg p-3 text-danger-fg"><div className="text-2xl font-semibold">{impact.locked}</div><div className="text-xs">would be locked (hard)</div></div>
        <div className="min-w-0 rounded-lg bg-warning-bg p-3 text-warning-fg"><div className="text-2xl font-semibold">{impact.withinGrace}</div><div className="text-xs">within grace (warned)</div></div>
        <div className="min-w-0 rounded-lg bg-muted p-3"><div className="text-2xl font-semibold">{impact.compliant}</div><div className="text-xs text-muted-foreground">compliant</div></div>
      </div>
      <Link href="/dashboard/admin/training/refreshers" className={cn('text-xs font-medium text-link hover:underline', TAP_MD, 'inline-flex items-center md:inline')}>View overdue refreshers →</Link>

      {/* Named dry-run — search / curriculum / reason / sort / CSV live in the
          panel, which also surfaces the server-side roster cap honestly. */}
      <RetroLockPreviewPanel lockedGuards={impact.lockedGuards} lockedTotal={impact.locked} />

      <ConfirmActionDialog
        open={pendingHard} onOpenChange={setPendingHard}
        title="Turn on hard enforcement?"
        description={<>
          {impact.locked} guard{impact.locked === 1 ? ' is' : 's are'} already past the {graceDays}-day grace period and will be
          restricted at once: everything except sound-off, DTR, settings, notifications, and training is blocked until they comply.
        </>}
        confirmLabel="Turn on hard enforcement" confirmVariant="destructive" pending={isSaving} pendingLabel="Applying…"
        onConfirm={() => applyMode('hard')}
      />
      {pendingSchedule && (
        <ConfirmActionDialog
          open onOpenChange={setPendingSchedule}
          title="Schedule the switch to hard?"
          description={<>
            Enforcement switches to hard around 11:00 AM (Manila time) on <PhtDate ymd={schedDate} className="font-semibold" />, or at
            the next daily run if that time has passed. From then, guards past the {graceDays}-day grace period are restricted
            ({impact.locked} today).
            {current === 'off' && ' It only switches from Soft, and the mode is Off now.'}
          </>}
          confirmLabel="Schedule the switch" confirmVariant="destructive" pending={isSaving} pendingLabel="Scheduling…"
          onConfirm={saveSchedule}
        />
      )}
      {pendingLock && (
        <ConfirmActionDialog
          open onOpenChange={() => setPendingLock(null)}
          title={pendingLock.kind === 'curriculum' ? `Enforce “${pendingLock.name}”?` : 'Shorten the grace period?'}
          description={<>
            {pendingLock.kind === 'grace' && `The grace period goes from ${dayCount(graceDays)} to ${dayCount(pendingLock.days)}. `}
            {lockSummary(pendingLock)}{' '}
            Restricted means everything except sound-off, DTR, settings, notifications, and training is blocked until they comply.
          </>}
          confirmLabel={pendingLock.kind === 'curriculum' ? 'Enforce curriculum' : 'Shorten grace period'}
          confirmVariant="destructive" pending={isSaving} pendingLabel="Applying…"
          onConfirm={() => pendingLock.kind === 'curriculum' ? writeCurriculum(pendingLock.id, true) : writeGrace(pendingLock.days)}
        />
      )}
    </div>
    </Panel>
  )
}
