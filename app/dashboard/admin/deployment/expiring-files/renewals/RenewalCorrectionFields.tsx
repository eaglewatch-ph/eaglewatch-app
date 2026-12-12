'use client'

// The date + document-number block an admin fills in before approving a
// renewal whose submitted values are wrong.
//
// Rendered in TWO places — the row-level "Edit before approving" dialog and
// the scan-preview footer — with the typed values held by the PARENT, so
// hopping from Edit into the scan carries the edits across and the two
// surfaces can never drift apart.

import { Label } from '@/components/ui/label'
import { plusYearsIso, RENEWAL_MAX_YEARS_OUT, RENEWAL_MAX_NUMBER_LENGTH } from '@/lib/doc201/renewal'
import { todayPHT, addDaysPHT } from '@/lib/datetime/pht'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { fmtDate } from './format'
import type { RenewalQueueRow } from './queries'

/** One tap per common renewal length. The base is the date ALREADY ON RECORD,
 *  not the proposed one: the mistake these fix is "the submitter typed the old
 *  year", so counting from the expiry on file lands on the date the document
 *  almost certainly shows. Falls back to the proposed date for a guard whose
 *  record carries no date yet. */
const PRESET_YEARS = [1, 2, 3] as const

export default function RenewalCorrectionFields({
  row, idPrefix, expiry, onExpiryChange, docNumber, onDocNumberChange,
}: {
  row: RenewalQueueRow
  /** Keeps input ids unique between the Edit dialog and the preview footer. */
  idPrefix: string
  expiry: string
  onExpiryChange: (next: string) => void
  docNumber: string
  onDocNumberChange: (next: string) => void
}) {
  // Client-side first line of defence for the future-date floor and the
  // RENEWAL_MAX_YEARS_OUT ceiling the server enforces on every approval —
  // a cheap UX nudge only; the server checks are the real gate.
  const minDate = addDaysPHT(todayPHT(), 1)
  const maxDate = addDaysPHT(todayPHT(), RENEWAL_MAX_YEARS_OUT * 365)

  // The issue date wins when the submitter gave one: it is the document's own
  // start, so +N years from it lands on a date the paper could actually show.
  // The expiry on record is the fallback, and a poor one for the guards who
  // most need correcting — theirs is years stale, so every preset computed
  // from it falls behind today and gets filtered out below, leaving the
  // reviewer with no presets at all on exactly the rows that need them.
  const presetBase = row.issueDate ?? row.oldExpiry ?? row.proposedExpiry
  const submittedNumber = row.documentNumber ?? ''
  const expiryCorrected = expiry !== row.proposedExpiry
  const numberCorrected = docNumber.trim() !== submittedNumber.trim()

  // A preset that lands in the PAST is worse than no preset: clicking one sets
  // the value programmatically, which bypasses the date input's own `min`, so
  // the admin would sail into a server rejection. That happens whenever the
  // base date is old enough that +N years is still behind today — so filter
  // first, and drop the whole row when nothing survives.
  const presets = PRESET_YEARS.flatMap((years) => {
    const target = plusYearsIso(presetBase, years)
    return target && target >= minDate ? [{ years, target }] : []
  })

  return (
    <div className="flex flex-col gap-3">
      <div className="text-xs text-muted-foreground">
        On record: <span className="font-medium text-foreground">{fmtDate(row.oldExpiry)}</span>
        {' · '}They proposed: <span className="font-medium text-foreground">{fmtDate(row.proposedExpiry)}</span>
        {row.issueDate && (
          <>
            {' · '}Document issued:{' '}
            <span className="font-medium text-foreground">{fmtDate(row.issueDate)}</span>
          </>
        )}
      </div>

      <div className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <Label htmlFor={`${idPrefix}-expiry`} className="text-xs text-muted-foreground whitespace-nowrap">New expiry</Label>
          <input
            id={`${idPrefix}-expiry`} type="date" value={expiry}
            min={minDate} max={maxDate}
            onChange={(e) => onExpiryChange(e.target.value)}
            className={cn(TAP_MD, 'rounded-md border border-input px-2 py-1.5 text-base md:text-sm')}
          />
          {expiryCorrected && (
            <span role="status" aria-live="polite" className="text-xs font-medium text-warning-fg whitespace-nowrap">
              corrected from {fmtDate(row.proposedExpiry)}
            </span>
          )}
        </div>
        {presets.length > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            <span id={`${idPrefix}-presets`} className="text-xs text-muted-foreground whitespace-nowrap">
              From {row.oldExpiry ? 'record' : 'proposed'} ({fmtDate(presetBase)}):
            </span>
            {/* The pressed-pill Tabs look (ExpiredHistoryTable's year picker): one pill per renewal length, the matching one pressed. */}
            <div role="group" aria-labelledby={`${idPrefix}-presets`} className="flex flex-wrap items-center gap-2 md:gap-1 rounded-lg bg-muted p-[3px] text-muted-foreground">
              {presets.map(({ years, target }) => (
                <button
                  key={years} type="button" title={fmtDate(target)}
                  onClick={() => onExpiryChange(target)}
                  aria-pressed={expiry === target}
                  className={cn(
                    TAP_MD,
                    'inline-flex items-center justify-center rounded-md border border-transparent px-3 py-1 text-xs font-medium tabular-nums whitespace-nowrap transition-all',
                    'focus-visible:outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50',
                    expiry === target ? 'bg-background text-foreground shadow-sm' : 'text-foreground/60 hover:text-foreground',
                  )}
                >
                  +{years} yr
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Label htmlFor={`${idPrefix}-number`} className="text-xs text-muted-foreground whitespace-nowrap">Document no.</Label>
        <input
          id={`${idPrefix}-number`} type="text" value={docNumber}
          maxLength={RENEWAL_MAX_NUMBER_LENGTH}
          placeholder={submittedNumber ? undefined : 'none on file'}
          onChange={(e) => onDocNumberChange(e.target.value)}
          className={cn(TAP_MD, 'min-w-0 flex-1 rounded-md border border-input px-2 py-1.5 text-base md:text-sm')}
        />
        {numberCorrected && (
          <span role="status" aria-live="polite" className="text-xs font-medium text-warning-fg whitespace-nowrap">
            {submittedNumber ? `corrected from ${submittedNumber}` : 'added'}
          </span>
        )}
      </div>
    </div>
  )
}
