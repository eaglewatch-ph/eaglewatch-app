'use client'

import { useState, useTransition } from 'react'
import Link from 'next/link'
import { toast } from 'sonner'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { ShieldAlert, Info } from 'lucide-react'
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
type Result = { ok: true } | { ok: false; error: string }

const MODES: { value: Mode; label: string; hint: string }[] = [
  { value: 'off', label: 'Off', hint: 'No retro nudges or locks on any curriculum.' },
  { value: 'soft', label: 'Soft', hint: 'Banner when an enforced curriculum is incomplete or its refresher is overdue. Never blocks.' },
  { value: 'hard', label: 'Hard', hint: 'After the grace period, restricts dashboard access (duty surfaces always reachable) until they comply.' },
]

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
  const [isSaving, startTransition] = useTransition()
  // A refresh after a rejected-but-landed write hands the card the server's mode; follow it
  // (adjust state when a prop changes — render-time, no effect) and close the confirm panel.
  const [seenMode, setSeenMode] = useState<Mode>(mode)
  if (mode !== seenMode) {
    setSeenMode(mode)
    setCurrent(mode)
    setPendingHard(false)
    setPendingSchedule(false)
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
        startTransition(() => { setPendingHard(false); setPendingSchedule(false) })
      }
    })
  }
  function applyMode(next: Mode) {
    save('retro-mode', () => setRetroEnforcementMode(next), () => {
      setCurrent(next); toast.success(`Retro enforcement set to ${next}.`)
    })
  }
  function onSelect(next: Mode) {
    if (next === current) return
    if (next === 'hard') { setPendingHard(true); return }
    setPendingHard(false); applyMode(next)
  }
  function toggleCurriculum(id: string, enabled: boolean) {
    save('retro-curriculum', () => setCurriculumRetroEnforced(id, enabled), () => {
      toast.success(enabled ? 'Curriculum enforced.' : 'Curriculum no longer enforced.')
    })
  }
  function saveGrace() {
    save('retro-grace', () => setRetroGraceDays(grace), () => {
      toast.success(`Grace set to ${grace} day${grace === 1 ? '' : 's'}.`)
    }, true)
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
    <section className="rounded-xl border bg-white p-4 space-y-3">
      <div className="flex items-center gap-2">
        <ShieldAlert className="h-4 w-4 text-slate-500" aria-hidden />
        <h2 className="text-sm font-semibold text-slate-800">Re-certification enforcement</h2>
      </div>
      <p className="text-xs text-slate-500">
        Independently enforces selected curricula on <strong>all active guards</strong> (including deployed) — an
        incomplete enrolment or an overdue refresher nudges (soft) or, after the grace period, restricts access
        (hard). Duty surfaces — sound-off, DTR, settings, notifications, training — are never blocked.
      </p>

      {enforcedCount === 0 && (
        <div className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-900">
          <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          <span>No curriculum is enforced yet — this gate is inactive regardless of the mode below.</span>
        </div>
      )}

      {/* Mode */}
      <div role="group" aria-label="Retro enforcement mode" className="inline-flex rounded-lg border p-0.5">
        {MODES.map((m) => (
          <button key={m.value} type="button" disabled={isSaving} aria-pressed={current === m.value}
            onClick={() => onSelect(m.value)}
            className={`min-h-[44px] rounded-md px-4 text-sm font-medium transition ${current === m.value ? 'bg-indigo-600 text-white' : 'text-slate-600 hover:bg-slate-100'} disabled:opacity-50`}>
            {m.label}
          </button>
        ))}
      </div>
      <p className="text-xs text-slate-500">{MODES.find((m) => m.value === current)?.hint}</p>

      {/* Enforced curricula checklist */}
      <div className="space-y-1.5">
        <div className="text-xs font-medium text-slate-700">Enforced curricula</div>
        {curricula.map((c) => (
          <label key={c.id} className={cn('flex items-center gap-2 text-sm', TAP_MD)}>
            {/* tap-ok: native checkbox — the wrapping <label> carries TAP_MD and forwards the tap */}
            <input type="checkbox" checked={c.retroEnforced} disabled={isSaving}
              onChange={(e) => toggleCurriculum(c.id, e.target.checked)} className="h-4 w-4" />
            <span>{c.name}{c.isDefault && <span className="ml-1 text-xs text-slate-400">(default)</span>}</span>
          </label>
        ))}
      </div>

      {/* Grace */}
      <div className="flex items-end gap-2">
        <label className="text-xs text-slate-700">
          Grace period (days)
          <input type="number" min={0} max={365} value={grace} disabled={isSaving}
            onChange={(e) => setGrace(Math.max(0, Math.min(365, Number.parseInt(e.target.value || '0', 10))))}
            className={cn('mt-1 block w-24 rounded-md border px-2 py-1.5 text-base md:text-sm', TAP_MD)} />
        </label>
        <button type="button" disabled={isSaving || grace === graceDays} onClick={saveGrace}
          className={cn('min-h-[40px] rounded-md border px-3 text-sm font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50', TAP_MD, 'md:min-h-[40px]')}>Save</button>
      </div>

      {/* Scheduled auto-flip */}
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-xs text-slate-700">
          Auto-switch to hard on
          <input type="date" value={schedDate} disabled={isSaving} onChange={(e) => setSchedDate(e.target.value)} className={cn('mt-1 block rounded-md border px-2 py-1.5 text-base md:text-sm', TAP_MD)} />
        </label>
        <button type="button" disabled={isSaving || schedDate === savedSchedDate} onClick={onSaveSchedule} className={cn('min-h-[36px] rounded-md border px-3 text-sm font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50', TAP_MD, 'md:min-h-[36px]')}>Save</button>
        {scheduledHardAt && (
          <button type="button" disabled={isSaving} onClick={clearSchedule} className={cn('min-h-[36px] rounded-md border px-3 text-sm font-medium text-slate-500 hover:bg-slate-100 disabled:opacity-50', TAP_MD, 'md:min-h-[36px]')}>Clear</button>
        )}
      </div>

      {/* The saved value is 8:00 AM Manila of the day; the sweep that acts on it runs daily at 11:00 AM (vercel.json). */}
      <p className="text-xs text-slate-500">
        Switches to hard around 11:00 AM (Manila time) on that date. It only switches from Soft.
        {current === 'off' && ' The mode is Off now, so nothing will switch until you choose Soft.'}
      </p>

      {/* Exemptions */}
      <RetroExemptionsPanel exemptions={exemptions} enforcedCurricula={enforcedCurricula} mode={current} />

      {/* Impact counts */}
      <div className="grid grid-cols-3 gap-3 text-sm">
        <div className="rounded-lg bg-red-50 p-3"><div className="text-2xl font-semibold text-red-800">{impact.locked}</div><div className="text-xs text-red-600">would be locked (hard)</div></div>
        <div className="rounded-lg bg-amber-50 p-3"><div className="text-2xl font-semibold text-amber-800">{impact.withinGrace}</div><div className="text-xs text-amber-600">within grace (warned)</div></div>
        <div className="rounded-lg bg-slate-50 p-3"><div className="text-2xl font-semibold text-slate-800">{impact.compliant}</div><div className="text-xs text-slate-500">compliant</div></div>
      </div>
      <Link href="/dashboard/admin/training/refreshers" className={cn('text-xs font-medium text-indigo-700 hover:underline', TAP_MD, 'inline-flex items-center md:inline')}>View overdue refreshers →</Link>

      {/* Named dry-run — search / curriculum / reason / sort / CSV live in the
          panel, which also surfaces the server-side roster cap honestly. */}
      <RetroLockPreviewPanel lockedGuards={impact.lockedGuards} lockedTotal={impact.locked} />

      <ConfirmActionDialog
        open={pendingHard} onOpenChange={setPendingHard}
        title="Turn on hard enforcement?"
        description={<>
          Turning on hard enforcement will, after the {graceDays}-day grace period, restrict {impact.locked} guard{impact.locked === 1 ? '' : 's'} out
          of everything except sound-off, DTR, settings, and notifications until they comply.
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
    </section>
  )
}
