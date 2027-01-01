'use client'

import { useState, useTransition } from 'react'
import Link from 'next/link'
import { toast } from 'sonner'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { Info } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Panel } from '@/components/ui/panel'
import { SegmentedToggle } from '@/components/ui/segmented-toggle'
import { setRetroEnforcementMode, setCurriculumRetroEnforced, setRetroGraceDays, setRetroScheduledHardAt } from './actions'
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
// `confirm`: the server wrote nothing and wants these counts confirmed first.
type Result = { ok: true } | { ok: false; error: string; confirm?: { locked: number; newlyLocked: number; savedGrace: number } }

const MODES: { value: Mode; label: string; hint: string }[] = [
  { value: 'off', label: 'Off', hint: 'No re-certification nudges or locks on any curriculum.' },
  { value: 'soft', label: 'Soft', hint: 'Banner when an enforced curriculum is incomplete or its refresher is overdue. Never blocks.' },
  { value: 'hard', label: 'Hard', hint: 'After the grace period, restricts dashboard access (duty surfaces always reachable) until they comply.' },
]

// A change waiting on its confirm box, with what the server says it would lock.
type LockChange = { kind: 'mode' } | { kind: 'curriculum'; id: string; name: string } | { kind: 'grace'; days: number }
type LockCounts = { locked: number; newlyLocked: number }
type PendingLock = LockChange & LockCounts & { savedGrace: number }

const dayCount = (n: number) => `${n} day${n === 1 ? '' : 's'}`

const BLOCKED_UNTIL = 'everything except sound-off, DTR, settings, notifications, and training is blocked until they comply.'

function lockSummary({ locked, newlyLocked }: PendingLock) {
  if (newlyLocked === 0) return `Nobody more is restricted today (${locked} guard${locked === 1 ? '' : 's'} restricted in total).`
  return `${newlyLocked} more guard${newlyLocked === 1 ? '' : 's'} will be restricted at once, ${locked} in total.`
}

function hardSummary({ locked, savedGrace }: PendingLock) {
  if (locked === 0) return `No guard is past the ${savedGrace}-day grace period today, so nobody is restricted at once. From then on, for a guard who goes past it, ${BLOCKED_UNTIL}`
  return `${locked} guard${locked === 1 ? ' is' : 's are'} already past the ${savedGrace}-day grace period and will be restricted at once: ${BLOCKED_UNTIL}`
}

function lockBox(p: PendingLock): { title: string; text: string; confirmLabel: string } {
  if (p.kind === 'mode') return { title: 'Turn on hard enforcement?', text: hardSummary(p), confirmLabel: 'Turn on hard enforcement' }
  const text = `${lockSummary(p)} Restricted means ${BLOCKED_UNTIL}`
  if (p.kind === 'curriculum') return { title: `Enforce “${p.name}”?`, text, confirmLabel: 'Enforce curriculum' }
  return { title: 'Shorten the grace period?', text: `The grace period goes from ${dayCount(p.savedGrace)} to ${dayCount(p.days)}. ${text}`, confirmLabel: 'Shorten grace period' }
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
  const [pendingSchedule, setPendingSchedule] = useState(false)
  const [pendingLock, setPendingLock] = useState<PendingLock | null>(null)
  const [isSaving, startTransition] = useTransition()
  // A refresh after a rejected-but-landed write hands the card the server's mode; follow it
  // (adjust state when a prop changes — render-time, no effect) and close the confirm panel.
  const [seenMode, setSeenMode] = useState<Mode>(mode)
  if (mode !== seenMode) {
    setSeenMode(mode)
    setCurrent(mode)
    setPendingSchedule(false)
    setPendingLock(null)
  }
  const enforcedCount = curricula.filter((c) => c.retroEnforced).length

  // One settlement shape for every write on this card (rule S): success → onOk + one refresh;
  // returned failure → the server's error, no refresh (unless an earlier rejected save left one owed);
  // rejection → breadcrumb + message + one refresh through useSafeRefresh, awaited inside the transition
  // (`isSaving` locks the card until the probe is decided). `typed`: the grace / schedule field keeps what
  // the admin typed, so an unreachable server says "your changes are still here". A confirm box closes once the write has settled,
  // unless the server asks for a confirmation of `change`: then it opens, or stays open with the new counts.
  function save(label: string, call: () => Promise<Result>, onOk: () => void, typed = false, change?: LockChange) {
    startTransition(async () => {
      let repaint = false
      let asked: PendingLock | null = null
      try {
        const res = await call()
        const refreshOwed = noteServerReached() // no write on this card revalidates: an ok is followed by the refresh below
        if (res.ok) { onOk(); await safeRefresh({ startTransition }) }
        else {
          if (change && res.confirm) asked = { ...change, ...res.confirm }
          else toast.error(res.error)
          repaint = refreshOwed
        }
      } catch (e) {
        addBreadcrumbLazy('action.rejected', `training:${label}`)
        toast.error(actionFailureText(e, 'Save failed — check your connection and try again. The setting may already be saved.'))
        if (!isSignedOutRejection(e)) repaint = true
      } finally {
        if (repaint) await safeRefresh({ ...(typed ? { message: UNSAVED_EDITS_TOAST_TEXT } : {}), startTransition })
        // Closed inside the transition: the box stays up, locked, until the new values land.
        startTransition(() => { setPendingSchedule(false); setPendingLock(asked) })
      }
    })
  }
  const modeSaved = (next: Mode) => () => {
    setCurrent(next); toast.success(`Re-certification enforcement set to ${next}.`)
  }
  // The server decides whether a change needs confirming, from the saved mode and grace: this card's copy can be old.
  // `confirmed`: the counts the box showed, and for a switch the grace period it named.
  function switchToHard(confirmed?: LockCounts & { savedGrace: number }) {
    save('retro-mode', () => setRetroEnforcementMode('hard', confirmed), modeSaved('hard'), false, { kind: 'mode' })
  }
  function onSelect(next: Mode) {
    if (next === current) return
    if (next === 'hard') switchToHard()
    else save('retro-mode', () => setRetroEnforcementMode(next), modeSaved(next))
  }
  function enforceCurriculum(change: Extract<LockChange, { kind: 'curriculum' }>, confirmed?: LockCounts) {
    save('retro-curriculum', () => setCurriculumRetroEnforced(change.id, true, confirmed), () => {
      toast.success('Curriculum enforced.')
    }, false, change)
  }
  function toggleCurriculum({ id, name }: RetroCurriculumRow, enabled: boolean) {
    if (enabled) enforceCurriculum({ kind: 'curriculum', id, name })
    else save('retro-curriculum', () => setCurriculumRetroEnforced(id, false), () => { toast.success('Curriculum no longer enforced.') })
  }
  function writeGrace(days: number, confirmed?: LockCounts) {
    save('retro-grace', () => setRetroGraceDays(days, confirmed), () => {
      toast.success(`Grace set to ${dayCount(days)}.`)
    }, true, { kind: 'grace', days })
  }
  function confirmLock({ locked, newlyLocked, savedGrace, ...change }: PendingLock) {
    if (change.kind === 'mode') switchToHard({ locked, newlyLocked, savedGrace })
    else if (change.kind === 'curriculum') enforceCurriculum(change, { locked, newlyLocked })
    else writeGrace(change.days, { locked, newlyLocked })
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
      <fieldset disabled={isSaving} className="min-w-0 border-0 p-0">
        <SegmentedToggle label="Re-certification enforcement mode" options={MODES} value={current} onChange={onSelect} />
      </fieldset>
      <p className="text-xs text-muted-foreground">{MODES.find((m) => m.value === current)?.hint}</p>

      {/* Enforced curricula checklist */}
      <div className="space-y-1.5">
        <div className="text-xs font-medium">Enforced curricula</div>
        {curricula.map((c) => (
          <label key={c.id} className={cn('flex items-center gap-2 text-sm', TAP_MD)}>
            {/* tap-ok: native checkbox — the wrapping <label> carries TAP_MD and forwards the tap */}
            <input type="checkbox" checked={c.retroEnforced} disabled={isSaving}
              onChange={(e) => toggleCurriculum(c, e.target.checked)} className="h-4 w-4" />
            <span className="min-w-0 break-words">{c.name}{c.isDefault && <span className="ml-1 text-xs text-muted-foreground">(default)</span>}</span>
          </label>
        ))}
      </div>

      {/* Grace */}
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-xs font-medium">
          Grace period (days)
          <input type="number" min={0} max={365} value={grace} disabled={isSaving}
            onChange={(e) => setGrace(Math.max(0, Math.min(365, Number.parseInt(e.target.value || '0', 10))))}
            className={cn('mt-1 block w-24 rounded-md border border-input bg-background px-2 py-1.5 text-base font-normal md:text-sm', TAP_MD)} />
        </label>
        <Button type="button" variant="outline" disabled={isSaving || grace === graceDays} onClick={() => writeGrace(grace)} className={TAP_MD}>Save</Button>
      </div>

      {/* Scheduled automatic switch */}
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-xs font-medium">
          Automatic switch to hard on
          <input type="date" value={schedDate} disabled={isSaving} onChange={(e) => setSchedDate(e.target.value)} className={cn('mt-1 block rounded-md border border-input bg-background px-2 py-1.5 text-base font-normal md:text-sm', TAP_MD)} />
        </label>
        <Button type="button" variant="outline" disabled={isSaving || schedDate === savedSchedDate} onClick={onSaveSchedule} className={TAP_MD}>Save</Button>
        {scheduledHardAt && (
          <Button type="button" variant="ghost" disabled={isSaving} onClick={clearSchedule} className={TAP_MD}>Clear</Button>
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
          title={lockBox(pendingLock).title}
          description={lockBox(pendingLock).text}
          confirmLabel={lockBox(pendingLock).confirmLabel}
          confirmVariant="destructive" pending={isSaving} pendingLabel="Applying…"
          onConfirm={() => confirmLock(pendingLock)}
        />
      )}
    </div>
    </Panel>
  )
}
