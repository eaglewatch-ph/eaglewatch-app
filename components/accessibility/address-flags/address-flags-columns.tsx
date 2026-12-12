// Columns of the Address flags list, as ResponsiveTable columns: the table shows every column, the phone card takes name / code / chip / fact / main action
// / menu from the tagged ones and puts the rest in Details. Client-side render functions only (imported by AddressFlagsPanel).
import type { ReactNode } from 'react'
import type { RTColumn } from '@/components/cards/responsive-table'
import { PhtDate } from '@/components/datetime/PhtDate'
import { Button } from '@/components/ui/button'
import { StatusChip } from '@/components/ui/status-chip'
import { TAP_MD } from '@/lib/ui/tap-target'
import { FLAG_REASON_LABELS, HOW_CHECKED_LABELS, HR_WHY_LABELS, addressText, type HrAddressRow } from '@/lib/accessibility/address-check/types'

function what(r: HrAddressRow): string {
  if (r.caseId) return `${r.flagReason ? FLAG_REASON_LABELS[r.flagReason] : 'Flagged'}${r.howChecked ? ` · ${HOW_CHECKED_LABELS[r.howChecked]}` : ''}`
  return r.why ? HR_WHY_LABELS[r.why] : 'Needs a check'
}

/** The phone chip of an update nobody confirmed in time: "Unconfirmed > 7 days", plus the reason when it is that no supervisor can check it (the table shows both). */
function overdueOnCard(r: HrAddressRow): string {
  if (!r.isOverdue) return what(r)
  return r.why && r.why !== 'overdue' ? `${what(r)} · Unconfirmed > 7 days` : 'Unconfirmed > 7 days'
}

function whenOf(r: HrAddressRow): string {
  return r.openedAt ?? r.submittedAt
}

const muted = 'text-muted-foreground'

export const addressFlagsColumns = (o: {
  onReview: (r: HrAddressRow) => void
  /** The "Action ···" menu of a row (null when the viewer has nothing to put in it). */
  menu: (r: HrAddressRow) => ReactNode
}): RTColumn<HrAddressRow>[] => [
  {
    id: 'guard', label: 'Guard', card: 'name',
    render: (r) => <span className="font-medium text-foreground">{r.guardName ?? '—'}</span>,
  },
  { id: 'guard_code', label: 'Guard code', card: 'code', render: (r) => <span className="font-mono text-xs">{r.guardCode ?? '—'}</span> },
  {
    id: 'detachment', label: 'Detachment', card: 'fact',
    render: (r) => <span className="break-words">{r.detachmentName ?? 'No detachment'}</span>,
    cardRender: (r) => <>{r.detachmentName ?? 'No detachment'} · Sent <PhtDate instant={whenOf(r)} /></>,
  },
  {
    id: 'when', label: 'Sent', cardLabel: '',
    render: (r) => <span className={`whitespace-nowrap text-xs tabular-nums ${muted}`}><PhtDate instant={whenOf(r)} /></span>,
  },
  {
    id: 'what', label: 'Why it is here', card: 'chip',
    render: (r) => (
      <div className="min-w-0 break-words text-sm">
        <p className="text-foreground">{what(r)}</p>
        {r.caseId && r.flaggedByName && <p className={`text-xs ${muted}`}>Flagged by {r.flaggedByName}</p>}
        {r.isOverdue && !r.caseId && <StatusChip tone="warning" icon="attention">Unconfirmed &gt; 7 days</StatusChip>}
      </div>
    ),
    cardRender: (r) => (r.caseId
      ? <StatusChip tone="warning" icon="attention" className="max-w-full whitespace-normal break-words">{what(r)}</StatusChip>
      : <StatusChip tone={r.isOverdue ? 'warning' : 'info'} icon={r.isOverdue ? 'attention' : undefined} className="max-w-full whitespace-normal break-words">{overdueOnCard(r)}</StatusChip>),
  },
  {
    // Card only (the table's "Why it is here" cell already names who flagged it): the second chip line of an open flag.
    id: 'flagged_by', label: 'Flagged by', card: 'chip', tableHidden: true, hideWhenEmpty: true,
    render: (r) => (r.caseId && r.flaggedByName ? <span className={`text-xs ${muted}`}>Flagged by {r.flaggedByName}</span> : null),
  },
  {
    id: 'address', label: 'Address sent',
    render: (r) => <span className="min-w-0 break-words text-sm text-foreground">{addressText(r.sent)}</span>,
  },
  {
    id: 'actions', label: 'Actions', card: 'mainAction', pinEnd: '12rem', align: 'right', thClassName: 'px-2', tdClassName: 'px-2',
    render: (r) => <div className="flex items-center justify-end gap-2">{reviewButton(r, o.onReview)}{o.menu(r)}</div>,
    cardRender: (r) => reviewButton(r, o.onReview),
  },
  { id: 'menu', label: 'Action menu', card: 'menu', tableHidden: true, render: (r) => o.menu(r) },
]

function reviewButton(r: HrAddressRow, onReview: (r: HrAddressRow) => void) {
  return (
    <Button type="button" aria-label={`Review address of ${r.guardName ?? r.guardCode ?? 'guard'}`} className={TAP_MD} onClick={() => onReview(r)}>
      Review
    </Button>
  )
}
