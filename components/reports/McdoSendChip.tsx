// A small pill showing where one McDonald's UIR is in the auto-send to McDo's form (plan Task 11).
// Pure and client-safe: it only reads the delivery state, never a test attempt (test sends do not change the state, so a
// test attempt can never render as "Sent to McDo"). The label set is the plan's, verbatim.
import { Badge } from '@/components/ui/badge'
import type { HoldReason, SendState } from '@/lib/mcdo-form/types'

/** What the chip needs of one `uir_mcdo_sends` row. */
export type McdoChipData = {
  state: SendState
  holdReasons: HoldReason[]
  editedAfterSend?: boolean
  ineligibleAfterSend?: boolean
}

/** Short wording for each hold reason (after "Held: "). */
export const HOLD_REASON_LABELS: Record<HoldReason, string> = {
  held_type: 'type needs confirming',
  no_classification: 'no type set',
  no_store_link: 'no store link',
  no_roving_pick: 'store not picked',
  store_incomplete: 'store details incomplete',
  store_closed: 'store closed',
  pc_not_in_form: 'profit centre not in form',
  form_changed: 'form changed',
  too_long: 'text too long',
  incident_time_suspect: 'incident time looks wrong',
  ai_failed: "AI couldn't tidy",
  incomplete_answers: 'answers incomplete',
}

const TONE = {
  green: 'bg-green-100 text-green-800 hover:bg-green-100',
  gray: 'bg-gray-100 text-gray-600 hover:bg-gray-100',
  blue: 'bg-blue-100 text-blue-800 hover:bg-blue-100',
  amber: 'bg-amber-100 text-amber-800 hover:bg-amber-100',
  red: 'bg-red-100 text-red-800 hover:bg-red-100',
} as const

type Tone = keyof typeof TONE

/** Label and tone for a delivery state (and, when held, its reasons). */
export function mcdoChipLabel(data: Pick<McdoChipData, 'state' | 'holdReasons'>): { label: string; tone: Tone; title?: string } {
  switch (data.state) {
    case 'sent':
      return { label: 'Sent to McDo', tone: 'green' }
    case 'received':
    case 'queued':
    case 'sending':
      return { label: 'Queued', tone: 'blue' }
    case 'awaiting_ai':
      return { label: 'Waiting for AI tidy-up', tone: 'blue' }
    case 'held': {
      const reasons = data.holdReasons
      const first = reasons[0]
      const label = first ? `Held: ${HOLD_REASON_LABELS[first]}` : 'Held'
      const title = reasons.length > 1 ? reasons.map((r) => HOLD_REASON_LABELS[r]).join(', ') : undefined
      return { label, tone: 'amber', title }
    }
    case 'skipped_repeat':
      return { label: 'Repeat — not sent', tone: 'gray' }
    case 'skipped_duplicate':
      return { label: "Duplicate — already in McDo's form", tone: 'gray' }
    case 'uncertain':
      return { label: 'Uncertain — check', tone: 'red' }
    case 'failed':
      return { label: 'Failed', tone: 'red' }
    case 'not_eligible':
      return { label: 'Not eligible', tone: 'gray' }
    case 'skipped_franchise':
      return { label: 'Franchise store: not sent', tone: 'gray' }
  }
}

export default function McdoSendChip({ data, className }: { data: McdoChipData; className?: string }) {
  const { label, tone, title } = mcdoChipLabel(data)
  const notes = [
    data.editedAfterSend ? 'edited after sending' : null,
    data.ineligibleAfterSend ? 'no longer approved after sending' : null,
  ].filter((n): n is string => n !== null)
  return (
    <Badge
      variant="outline"
      className={`${TONE[tone]} ${className ?? ''}`.trim()}
      title={[title, ...notes].filter(Boolean).join(' · ') || undefined}
      data-mcdo-state={data.state}
    >
      {label}
      {notes.length > 0 ? <span className="ml-1 font-normal">· {notes[0]}</span> : null}
    </Badge>
  )
}
