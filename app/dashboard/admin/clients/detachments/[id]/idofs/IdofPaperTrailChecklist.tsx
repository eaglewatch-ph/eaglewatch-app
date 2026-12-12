'use client'

// Paper-trail checklist for the IDOF entry form: which pieces of the paperwork
// are on the form yet. Purely informational, it never blocks Save. Each line
// states its status in text (a visually hidden "Done" / "Missing" plus a glyph),
// so the tick is not conveyed by colour alone.

import { useId } from 'react'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export interface PaperTrailState {
  idofNumber: string
  reportedBy: string
  reportedDate: string
  receivedBy: string
  receivedDate: string
  /** Photos kept from the saved entry plus newly uploaded ones. */
  photoCount: number
  accountingInformed: string
  /** IDOF Type select value ('text' | 'viber' | ...). */
  idofType: string
}

interface Props {
  state: PaperTrailState
  /** Focus / scroll to the upload input. */
  onAttachPhoto: () => void
  className?: string
}

// IDOF Type option values that arrive as a chat screenshot (see the select in IdofEntryForm).
const SCREENSHOT_TYPES = new Set(['viber', 'text'])

function Line({ done, label, detail }: { done: boolean; label: string; detail?: string }) {
  return (
    <li className="flex items-start gap-2 text-sm">
      <span aria-hidden className={cn('mt-0.5 inline-block w-4 shrink-0 text-center font-semibold', done ? 'text-green-700' : 'text-gray-400')}>
        {done ? '✓' : '○'}
      </span>
      <span className={done ? 'text-gray-700' : 'text-gray-600'}>
        <span className="sr-only">{done ? 'Done: ' : 'Missing: '}</span>
        {label}
        {!done && detail ? <span className="text-gray-500"> ({detail})</span> : null}
      </span>
    </li>
  )
}

function missingParts(who: string, date: string): string | undefined {
  if (!who && !date) return undefined
  return who ? 'date missing' : 'name missing'
}

export default function IdofPaperTrailChecklist({ state, onAttachPhoto, className }: Props) {
  const headingId = useId()
  const has = (v: string) => v.trim() !== ''
  const reportedDone = has(state.reportedBy) && has(state.reportedDate)
  const receivedDone = has(state.receivedBy) && has(state.receivedDate)
  const photoDone = state.photoCount > 0
  const needsScreenshot = !photoDone && SCREENSHOT_TYPES.has(state.idofType)

  return (
    <section aria-labelledby={headingId} className={cn('rounded-lg border border-gray-200 bg-white px-3 py-2.5', className)}>
      <h3 id={headingId} className="text-sm font-medium text-gray-700 mb-1.5">Paper trail checklist</h3>
      <ul className="space-y-1.5">
        <Line done={has(state.idofNumber)} label="IDOF No." />
        <Line done={reportedDone} label="Reported by + date" detail={missingParts(state.reportedBy.trim(), state.reportedDate.trim())} />
        <Line done={receivedDone} label="Received by + date" detail={missingParts(state.receivedBy.trim(), state.receivedDate.trim())} />
        {needsScreenshot ? (
          <li className="flex flex-wrap items-center gap-2 rounded-md border border-amber-300 bg-amber-50 px-2 py-1.5 text-sm text-amber-900">
            <span aria-hidden className="inline-block w-4 shrink-0 text-center font-semibold">!</span>
            <span>
              <span className="sr-only">Missing: </span>
              Viber/Text IDOF: attach the screenshot
            </span>
            <button
              type="button"
              onClick={onAttachPhoto}
              className={cn(TAP_MD, 'inline-flex items-center rounded px-2 py-1 text-xs font-medium text-amber-900 underline hover:bg-amber-100')}
            >
              Go to upload
            </button>
          </li>
        ) : (
          <Line done={photoDone} label="Photo / screenshot attached" />
        )}
        <Line done={has(state.accountingInformed)} label="Sent to Accounting" />
      </ul>
    </section>
  )
}
