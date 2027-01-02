'use client'
// components/store-shifts/WindowCoverageNote.tsx
//
// "Scheduled fully covers N of M stores" under the Scheduled figure (spec §3). The fill
// dialog is CONTROLLED from here (useBackfillController): the controller and the dialog body
// live at one fixed position whatever the note's text is, and on the editor permission alone
// (not on fixContext, which the server drops once a full fill empties the DQ list), so the
// persistent Undo survives that refresh — the Fill trigger and the Undo are rendered by this
// component, inside the amber strip when it shows, else alone.
import { useEffect, useRef } from 'react'
import Link from 'next/link'
import { Button } from '@/components/ui/button'
import BackfillWindowsDialog, {
  BackfillUndoButton, fillableSites, useBackfillController, type Site,
} from '@/components/reports/BackfillWindowsDialog'
import { describeCoverage, type WindowCoverage } from '@/lib/store-shifts/window-coverage'
import { isPreticked } from '@/lib/store-shifts/evidence-strength'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export default function WindowCoverageNote({ coverage, isToday, canEdit, canFill, sites, dayOnly, clientKey, storesHref, className }: {
  coverage: WindowCoverage; isToday: boolean
  /** Master-lists editor: mounts the dialog (and so its Undo) even once the server stops sending a fixContext. */
  canEdit: boolean
  /** Editor with a fixContext: the fill suggestions are loaded. */
  canFill: boolean
  sites: Site[]; dayOnly: boolean
  clientKey: 'ps' | 'mcdo'
  /** Territories, filtered to the stores with no shift times. */
  storesHref: string
  /** Extra classes for the outer box (the PS card needs none; the McDo footer adds its padding here). */
  className?: string
}) {
  // Stable mount (spec §3): the controller and the dialog body live here whatever `text` is, so a full fill that
  // empties the DQ list (the server then sends no problems and no sites) keeps the persistent Undo.
  const ctl = useBackfillController()
  const strongEvidence = canFill ? sites.filter((s) => s.suggestion && isPreticked(s.suggestion.strength)).length : undefined
  const text = describeCoverage(coverage, { isToday, strongEvidence })
  const canOpen = canEdit && fillableSites(sites, dayOnly).length > 0
  // A full fill empties the DQ list: the trigger unmounts (focus would fall to <body>) while the persistent Undo stays.
  // If focus was on the trigger when that happens, hand it to the Undo button. (Chrome fires no blur for a removed
  // element, so `triggerFocused` is still true at that point; any real blur clears it.)
  const triggerFocused = useRef(false)
  const undoRef = useRef<HTMLButtonElement | null>(null)
  const hasUndo = !!ctl.undo
  useEffect(() => {
    if (canOpen || !hasUndo || !triggerFocused.current) return
    triggerFocused.current = false
    undoRef.current?.focus()
  }, [canOpen, hasUndo])
  const trigger = canOpen ? (
    <Button
      ref={ctl.triggerRef} type="button" variant="outline" size="sm" className={TAP_MD} onClick={() => ctl.setOpen(true)}
      onFocus={() => { triggerFocused.current = true }} onBlur={() => { triggerFocused.current = false }}
    >
      Fill shift times
    </Button>
  ) : null
  const undo = canEdit ? <BackfillUndoButton controller={ctl} buttonRef={undoRef} /> : null
  const visible = text ? (
    <div role="note" className="rounded border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
      <span className="font-medium">{text.headline}</span> {text.clauses.join(' · ')}
      <span className="ml-2 inline-flex flex-wrap gap-2 align-middle">
        <Button asChild variant="outline" size="sm" className={TAP_MD}><Link href={storesHref}>Show stores</Link></Button>
        {trigger}
        {undo}
      </span>
    </div>
  ) : trigger || ctl.undo ? (
    <div className="flex flex-wrap items-center gap-2">{trigger}{undo}</div>
  ) : null
  // Same shape on every render: the dialog is always the second child, so React never remounts it (Undo survives).
  return (
    <>
      {visible ? <div className={cn('mt-2', className)}>{visible}</div> : null}
      {canEdit ? (
        <BackfillWindowsDialog sites={sites} dayOnly={dayOnly} clientKey={clientKey} triggerLabel="Fill shift times" controller={ctl} />
      ) : null}
    </>
  )
}
