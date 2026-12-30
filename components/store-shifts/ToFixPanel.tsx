'use client'
// components/store-shifts/ToFixPanel.tsx
//
// "To fix: N stores" at the top of both store-shifts dashboards: the data-quality items grouped by the next step
// (lib/store-shifts/to-fix.ts). Its filters are local state and never touch the store list's URL filters; counts and
// bulk buttons follow them. The fill dialog is CONTROLLED from here and sits at one fixed position, so the persistent
// Undo survives the refresh after a full fill (same pattern as WindowCoverageNote). Do not add role="note": the
// coverage note is the page's one note.
import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import Link from 'next/link'
import { Check } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { Panel } from '@/components/ui/panel'
import { StatusChip } from '@/components/ui/status-chip'
import BackfillWindowsDialog, {
  BackfillUndoButton, useBackfillController, type BackfillPreset,
} from '@/components/reports/BackfillWindowsDialog'
import DqFixButton from '@/components/reports/dq-fix/DqFixButton'
import AskSasButton from '@/components/store-shifts/AskSasButton'
import { distinctStores, partitionAskSaTargets, startNotes } from '@/lib/store-shifts/backfill-dialog-model'
import { EVIDENCE_LOOKBACK_DAYS } from '@/lib/store-shifts/dq-evidence'
import { dqFixKey } from '@/lib/store-shifts/dq-fix-suggest'
import { SOME_MIN_STARTS } from '@/lib/store-shifts/evidence-strength'
import type { DqFixContext } from '@/lib/store-shifts/load-dq-fix-context'
import type { DqItem } from '@/lib/store-shifts/manpower-rollup'
import {
  buildToFix, missingTimeSites, missingTimeStores, TO_FIX_STEPS, type ToFixRow, type ToFixStep,
} from '@/lib/store-shifts/to-fix'
import type { SaRef } from '@/lib/mcdo-stores/sa-name'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

/** Rows a step shows before "Show all". Print shows every row. */
const ROWS_SHOWN = 5
/** Under this share of sound-offs fitting the suggested start, the match is flagged. */
const LOW_MATCH_PCT = 75

const STEP_TEXT: Record<ToFixStep, { title: string; hint: string }> = {
  ready: { title: 'Ready to fill', hint: 'The sound-offs agree on these times. Look them over, then fill them together.' },
  check: { title: 'Check the times', hint: 'The sound-offs are few or do not settle the times. Check each store before saving.' },
  ask: { title: 'Ask the SA', hint: 'At least one shift has no sound-offs to go on. Ask the SA for its hours.' },
  missing: { title: 'No saved shift times', hint: 'An authorized post has no saved shift times.' },
  other: { title: 'Other problems', hint: 'Fix these one store at a time.' },
}

const storesText = (n: number) => `${n} store${n === 1 ? '' : 's'}`

export default function ToFixPanel({
  dq, fixContext, dayOnly, clientKey, scheduledHours, authorizedHours,
  canEditMasterLists, canEditClients, canViewDetachments, manpowerHref, manhourHref, renderSa,
}: {
  /** TODAY's data-quality items. */
  dq: DqItem[]
  fixContext: DqFixContext | null
  dayOnly: boolean
  clientKey: 'ps' | 'mcdo'
  /** TODAY's man-hours, never the "authorized as of" date's. */
  scheduledHours: number
  authorizedHours: number
  canEditMasterLists: boolean
  canEditClients: boolean
  canViewDetachments: boolean
  /** The store link for a viewer who cannot open the detachment page; also the footer link. */
  manpowerHref: string
  manhourHref: (item: DqItem) => string
  /** The page's own SA names (with its profile link and filter control); `onFilter` sets THIS panel's SA filter. */
  renderSa: (refs: SaRef[], onFilter: (name: string) => void) => ReactNode
}) {
  const [pickedSa, setSa] = useState('all')
  const [q, setQ] = useState('')
  const [showAll, setShowAll] = useState<ReadonlySet<ToFixStep>>(() => new Set())
  const [preset, setPreset] = useState<BackfillPreset>()
  const ctl = useBackfillController()

  const saNames = useMemo(() => [...new Set(dq.flatMap((d) => d.saRefs.map((r) => r.name)))].sort((a, b) => a.localeCompare(b, 'en-PH')), [dq])
  const hasUnassigned = dq.some((d) => d.saRefs.length === 0)
  // A refresh can drop the picked option (that SA's last problem is fixed): filter on nothing the select cannot show.
  const sa = (pickedSa === 'none' ? hasUnassigned : saNames.includes(pickedSa)) ? pickedSa : 'all'
  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase()
    return dq.filter((d) =>
      (sa === 'all' || (sa === 'none' ? d.saRefs.length === 0 : d.saRefs.some((r) => r.name === sa)))
      && (!needle || [d.store, d.region, ...d.saRefs.map((r) => r.name)].some((t) => t.toLowerCase().includes(needle))))
  }, [dq, sa, q])
  const { steps, stores } = useMemo(() => buildToFix(shown, fixContext?.backfill, dayOnly), [shown, fixContext, dayOnly])
  const sites = useMemo(() => missingTimeSites(shown, fixContext?.backfill), [shown, fixContext])
  const ask = useMemo(() => partitionAskSaTargets(steps.ask.map((r) => ({ detId: r.detId, store: r.store, suggestion: r.suggestion })), dayOnly), [steps, dayOnly])

  // A fill can empty the step whose button opened the dialog. If focus was on that button, hand it to the Undo.
  const triggerFocused = useRef(false)
  const undoRef = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    const trigger = ctl.triggerRef.current
    if (!triggerFocused.current || !trigger || trigger.isConnected || !ctl.undo) return
    triggerFocused.current = false
    undoRef.current?.focus()
  })

  const bulkButton = (label: string, next: BackfillPreset) => (
    <Button
      type="button" variant="outline" size="sm" className={TAP_MD}
      onFocus={() => { triggerFocused.current = true }} onBlur={() => { triggerFocused.current = false }}
      onClick={(e: MouseEvent<HTMLButtonElement>) => { ctl.triggerRef.current = e.currentTarget; setPreset(next); ctl.setOpen(true) }}
    >
      {label}
    </Button>
  )

  function bulkFor(step: ToFixStep): ReactNode {
    if (!canEditMasterLists) return null
    if (step === 'ask') return <AskSasButton client={clientKey} targets={ask.targets} alreadyAsked={distinctStores(ask.alreadyAsked)} />
    if (!fixContext) return null
    if (step === 'ready') return bulkButton('Review and fill', { chip: 'strong', ticked: steps.ready.map((r) => r.detId) })
    if (step === 'check') return bulkButton('Set several', { chip: 'needs', ticked: [] })
    return null
  }

  function fixButton(item: DqItem, label: string) {
    return (
      <span className="print:hidden">
        <DqFixButton
          label={canEditMasterLists ? label : 'Fix'}
          fix={fixContext?.fixes[dqFixKey(item)]}
          drift={fixContext?.driftingStores[`${item.detId}:${item.shift === 'day' ? 'ds' : 'ns'}`]}
          dayOnly={dayOnly}
          today={fixContext?.today}
          alreadyAsked={fixContext?.backfill[item.detId]?.asked?.[item.shift]}
          canEditMasterLists={canEditMasterLists}
          canEditClients={canEditClients}
          canViewDetachments={canViewDetachments}
        />
      </span>
    )
  }

  const problemLine = (item: DqItem) => (
    <div key={`${item.kind}-${item.shift}`} className="flex flex-wrap items-center gap-2 text-sm">
      <span className="min-w-0 break-words">{item.detail}</span>
      {item.kind === 'hours_drift' && (
        <Link href={manhourHref(item)} className={cn(TAP_MD, 'inline-flex items-center text-link hover:underline')}>Manhour Deviation</Link>
      )}
      {fixButton(item, 'Fix')}
    </div>
  )

  /** One missing shift of a fill step: its suggested time, or why there is none. */
  function shiftLine(row: ToFixRow, item: DqItem) {
    const sg = row.suggestion
    if (!sg?.missing[item.shift]) return problemLine(item) // half-typed: nothing to suggest for this shift
    const evidence = sg.evidence[item.shift]
    const times = sg[item.shift]
    const noSoundoffs = evidence?.starts === 0
    const pct = evidence?.startShare == null ? null : Math.round(evidence.startShare * 100)
    // The match % is of the sound-offs that carry a sign-in time, so a thin count is of those.
    const timed = evidence?.timedStarts ?? evidence?.starts ?? 0
    const noun = evidence?.timedStarts == null ? 'sound-off' : 'sign-in time'
    const count = evidence && timed < SOME_MIN_STARTS ? ` (${timed} ${noun}${timed === 1 ? '' : 's'})` : ''
    const notes = evidence && !noSoundoffs ? startNotes(evidence).join(' · ') : ''
    return (
      <div key={item.shift} className="flex flex-wrap items-center gap-2 text-sm">
        {!dayOnly && <span className="font-medium md:w-12">{item.shift === 'day' ? 'Day' : 'Night'}</span>}
        {noSoundoffs ? (
          <span className="text-muted-foreground md:w-48">{sg.asked?.[item.shift] ? 'Asked this week' : `No sound-offs in ${EVIDENCE_LOOKBACK_DAYS} days`}</span>
        ) : !times ? (
          <span className="text-muted-foreground md:w-48">No sign-in times</span>
        ) : (
          <>
            <span className="tabular-nums md:w-24">{times.start}–{times.end}</span>
            {pct != null && (
              <span className="md:w-48">
                {pct < LOW_MATCH_PCT
                  ? <StatusChip tone="warning" icon="attention">{`${pct}% match${count}`}</StatusChip>
                  : <span className="text-muted-foreground">{`${pct}% match${count}`}</span>}
              </span>
            )}
          </>
        )}
        {fixButton(item, noSoundoffs ? 'Ask' : 'Set times')}
        {notes && <span className="basis-full text-muted-foreground">{notes}</span>}
      </div>
    )
  }

  const canEdit = canEditMasterLists || canEditClients
  const empty = dq.length === 0
  const noTimes = missingTimeStores(dq, dayOnly)
  const scheduled = Math.round(scheduledHours)
  const authorized = Math.round(authorizedHours)
  const undo = canEditMasterLists ? <BackfillUndoButton controller={ctl} buttonRef={undoRef} /> : null
  const noTimesText = `${storesText(noTimes)} ${noTimes === 1 ? 'has' : 'have'} no saved shift times`

  let number = 0
  return (
    <>
      {!empty ? (
        <Panel
          title={`To fix: ${storesText(stores)}`}
          actions={
            <>
              {undo}
              <div className="flex flex-wrap items-center gap-2 print:hidden">
                <select
                  value={sa} onChange={(e) => setSa(e.target.value)} aria-label="To fix: filter by SA"
                  className={cn(TAP_SELECT_MD, 'rounded-md border bg-card px-2 text-sm')}
                >
                  <option value="all">All SAs</option>
                  {hasUnassigned && <option value="none">No SA assigned</option>}
                  {saNames.map((n) => <option key={n} value={n}>{n}</option>)}
                </select>
                <Input
                  value={q} onChange={(e) => setQ(e.target.value)} aria-label="To fix: search stores" placeholder="Search stores…"
                  className={cn(TAP_SELECT_MD, 'w-44 text-base md:text-sm')}
                />
              </div>
            </>
          }
        >
          {noTimes > 0 && (
            <p className="text-sm text-muted-foreground">
              {scheduled === authorized
                ? noTimesText
                : `Scheduled ${scheduled.toLocaleString('en-PH')} of ${authorized.toLocaleString('en-PH')} authorized hours today: ${noTimesText}`}
            </p>
          )}
          {stores === 0 && (
            <EmptyState kind="no-match" message="No stores to fix match these filters." onClearFilters={() => { setSa('all'); setQ('') }} />
          )}
          {TO_FIX_STEPS.filter((step) => steps[step].length > 0).map((step) => {
            const rows = steps[step]
            const all = showAll.has(step)
            const fillStep = step === 'ready' || step === 'check' || step === 'ask'
            number += 1
            return (
              <section key={step} className="mt-4 border-t pt-3">
                <div className="flex flex-col gap-2 md:flex-row md:items-start md:justify-between md:gap-4">
                  <div className="min-w-0">
                    <h3 className="text-sm font-semibold">
                      {number} {STEP_TEXT[step].title} <span className="font-normal text-muted-foreground">· {storesText(rows.length)}</span>
                    </h3>
                    <p className="text-sm text-muted-foreground">{STEP_TEXT[step].hint}</p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 print:hidden">{bulkFor(step)}</div>
                </div>
                <ul className="divide-y">
                  {rows.map((row, i) => (
                    <li
                      key={row.detId}
                      className={cn('grid gap-2 py-3 md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] md:gap-4', i >= ROWS_SHOWN && !all && 'hidden print:grid')}
                    >
                      <div className="min-w-0 break-words">
                        <Link
                          href={canViewDetachments ? `/dashboard/admin/clients/detachments/${row.detId}` : manpowerHref}
                          className={cn(TAP_MD, 'inline-flex items-center text-sm font-medium text-link hover:underline')}
                        >
                          {row.store}
                        </Link>
                        <div className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                          <span>{row.region}</span>
                          <span>{row.saRefs.length > 0 ? renderSa(row.saRefs, setSa) : 'no SA'}</span>
                        </div>
                      </div>
                      <div className="min-w-0 space-y-2">
                        {row.items.map((item) => (fillStep ? shiftLine(row, item) : problemLine(item)))}
                      </div>
                    </li>
                  ))}
                </ul>
                {rows.length > ROWS_SHOWN && !all && (
                  <Button type="button" variant="outline" size="sm" className={cn(TAP_MD, 'mt-3 print:hidden')} onClick={() => setShowAll((prev) => new Set(prev).add(step))}>
                    Show all {rows.length}
                  </Button>
                )}
              </section>
            )
          })}
          <p className="mt-3 text-xs text-muted-foreground print:hidden">
            You can also edit shift times and IDOF on the <Link href={manpowerHref} className="text-link underline">Manpower</Link> tab.
          </p>
        </Panel>
      ) : canEdit ? (
        <div className="flex flex-wrap items-center gap-2 print:hidden">
          <p className="flex items-center gap-1.5 text-sm font-medium text-success-fg">
            <Check className="size-4" aria-hidden="true" /> Nothing to fix
          </p>
          {undo}
        </div>
      ) : null}
      {/* Always the second child, whatever the list holds: React never remounts it, so the Undo token survives. */}
      {canEditMasterLists ? (
        <BackfillWindowsDialog sites={sites} dayOnly={dayOnly} clientKey={clientKey} preset={preset} triggerLabel="Fill shift times" controller={ctl} />
      ) : null}
    </>
  )
}
