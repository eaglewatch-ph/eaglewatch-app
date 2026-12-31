'use client'

// The new expiry dates of the "Originals received" upload: the ones it will load and the ones it holds back, with the reason.

import { Fragment } from 'react'
import Link from 'next/link'
import { ExternalLink } from 'lucide-react'
import type { SheetDateOutcome } from '@/lib/doc201/originals-actions'
import { SHEET_DATE_HELD_LABELS, SHEET_DATE_HELD_REASONS, type SheetDateChange, type SheetDateHeld, type SheetDates } from '@/lib/doc201/originals-dates'
import { DOC201_DOC_SHORT_LABELS } from '@/lib/doc201/expiry'
import { downloadCSV } from '@/lib/dashboard/csv-export'
import { Button } from '@/components/ui/button'
import { PhtDate } from '@/components/datetime/PhtDate'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export const SHOWN_PER_REASON = 200
export const documentsPath = (employeeId: string) => `/dashboard/admin/human-resources/employees/${employeeId}?tab=documents`
export const Day = ({ ymd }: { ymd: string | null }) => (ymd ? <PhtDate ymd={ymd} /> : <>—</>)

/** Opens in a new tab: the preview lives only in this one. No prefetch, a list can hold 200 of these. */
export function GuardLink({ employeeId, children }: { employeeId: string; children: React.ReactNode }) {
  return (
    <Link
      href={documentsPath(employeeId)}
      prefetch={false}
      target="_blank"
      rel="noopener noreferrer"
      className={cn(TAP_MD, 'inline-flex items-center gap-1 text-link underline')}
    >
      <span>{children}</span>
      <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span className="sr-only">(opens in a new tab)</span>
    </Link>
  )
}

const OUTCOME_LABELS: Record<SheetDateOutcome, string> = {
  changed: 'Changed',
  already: 'Already the same',
  stale: 'Changed in the app since the preview',
  held: 'Held back',
  superseded: 'Not saved: a newer upload was saved',
  failed: 'Not confirmed yet',
}

const badges = (c: SheetDateChange) => [
  c.appExpiry === null && 'new',
  c.appExpiry !== null && c.sheetExpiry < c.appExpiry && 'moved earlier',
  c.expired && 'already expired',
].filter((b): b is string => !!b)

function Group({ title, rows }: { title: string; rows: (SheetDateChange | SheetDateHeld)[] }) {
  if (rows.length === 0) return null
  return (
    <details className="rounded-md border px-3">
      <summary className={cn(TAP_MD, 'cursor-pointer py-2 font-medium')}>
        {title} ({rows.length})
      </summary>
      <ul className="space-y-1 pb-3">
        {rows.slice(0, SHOWN_PER_REASON).map((r) => (
          <li key={`${r.employeeId}|${r.docKey}`} className="break-words">
            <GuardLink employeeId={r.employeeId}><span className="font-medium">{r.guardCode || 'No code'} {r.guardName}</span></GuardLink>
            {' '}· {DOC201_DOC_SHORT_LABELS[r.docKey]} · app date <Day ymd={r.appExpiry} /> · sheet date <Day ymd={r.sheetExpiry} />
            {'reason' in r && r.otherSheetExpiry && <> and <Day ymd={r.otherSheetExpiry} /></>}
            {!('reason' in r) && badges(r).map((b) => <Fragment key={b}>{' '}<span className="rounded border px-1 text-xs">{b}</span></Fragment>)}
          </li>
        ))}
      </ul>
      {rows.length > SHOWN_PER_REASON && (
        <p className="pb-3 text-muted-foreground">Showing the first {SHOWN_PER_REASON} of {rows.length}</p>
      )}
    </details>
  )
}

/** `outcomes` is aligned with dates.toChange; `unsent` is what the download says for a date with none. */
export default function SheetDatesList({ dates, outcomes, unsent }: { dates: SheetDates; outcomes: SheetDateOutcome[]; unsent: string }) {
  const { toChange, held } = dates
  if (toChange.length === 0 && held.length === 0) return null

  function download() {
    const rows = [
      ...toChange.map((c, i) => ({ ...c, otherSheetExpiry: '', notes: badges(c).join(', '), result: outcomes[i] ? OUTCOME_LABELS[outcomes[i]] : unsent })),
      ...held.map((h) => ({ ...h, otherSheetExpiry: h.otherSheetExpiry ?? '', notes: SHEET_DATE_HELD_LABELS[h.reason], result: 'Held back' })),
    ]
    downloadCSV('originals-dates.csv', rows, [
      { label: 'Guard code', field: 'guardCode' },
      { label: 'Name', field: 'guardName' },
      { label: 'Document', field: (r) => DOC201_DOC_SHORT_LABELS[r.docKey] },
      { label: 'App expiry', field: 'appExpiry' },
      { label: 'Sheet expiry', field: 'sheetExpiry' },
      { label: 'Other sheet expiry', field: 'otherSheetExpiry' },
      { label: 'Notes', field: 'notes' },
      { label: 'Result', field: 'result' },
    ])
  }

  return (
    <div className="space-y-2">
      <div className="flex flex-col gap-2 md:flex-row md:items-center md:justify-between">
        <h3 className="font-semibold">New expiry dates: {toChange.length} to change, {held.length} held back</h3>
        <Button type="button" variant="outline" className={TAP_MD} onClick={download}>Download dates list</Button>
      </div>
      <Group title="Dates to change" rows={toChange} />
      {SHEET_DATE_HELD_REASONS.map((reason) => (
        <Group key={reason} title={`Held back: ${SHEET_DATE_HELD_LABELS[reason]}`} rows={held.filter((h) => h.reason === reason)} />
      ))}
    </div>
  )
}
