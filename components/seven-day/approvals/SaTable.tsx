'use client'

// The same counts per Security Assistant, as cards or a table by the page's layout. A count opens exactly its cases (sets the SA and the view).
import { useId, useState } from 'react'
import { ChevronDown, ChevronUp } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ListCard } from '@/components/ui/list-card'
import { StatusChip } from '@/components/ui/status-chip'
import type { SaCounts } from '@/lib/seven-day/overview'
import type { PageLayout } from '@/lib/ui/page-layout'
import { TAP_ICON_MD, TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { NAME_COL, PIN_LEFT, PinnedTable } from '../case-list/PinnedTable'
import { VIEW_LABELS, waitedText, type ApprovalView } from './model'
import { WaitedSince } from './WaitedSince'

const TOP = 10
const COLUMNS: { view: ApprovalView; key: 'waiting' | 'noReason' | 'returned' | 'approved' | 'rejected' }[] = [
  { view: 'for_approval', key: 'waiting' },
  { view: 'pending_sa', key: 'noReason' },
  { view: 'returned', key: 'returned' },
  { view: 'approved', key: 'approved' },
  { view: 'rejected', key: 'rejected' },
]

export function SaTable({ layout, rows, chosen, truncated, listFailed, totalsFailed, today, onOpen }: {
  layout: PageLayout
  rows: SaCounts[]
  chosen: string
  truncated: boolean
  listFailed: boolean
  totalsFailed: boolean
  today: string
  onOpen: (saId: string, view: ApprovalView) => void
}) {
  const [all, setAll] = useState(false)
  // Below md the whole block sits behind its button, so the first case comes sooner.
  const [open, setOpen] = useState(false)
  const bodyId = useId()
  const withWaiting = rows.filter((r) => r.waiting > 0)
  const first = withWaiting.length ? withWaiting : rows.slice(0, TOP)
  const shown = all ? rows : rows.filter((r) => r.sa.id === chosen || first.includes(r))
  if (!rows.length) return null

  const count = (row: SaCounts, { view, key }: (typeof COLUMNS)[number]) => {
    if (view === 'for_approval' ? listFailed : totalsFailed) return <span className="text-muted-foreground">Not available</span>
    const n = row[key]
    const text = view === 'for_approval' && truncated ? `${n} shown` : String(n)
    if (!n) return <span className="px-3 tabular-nums">{text}</span>
    return (
      <Button type="button" variant="outline" size="sm" className={cn(TAP_ICON_MD, 'tabular-nums')} aria-label={`${VIEW_LABELS[view]}, ${row.sa.name}: ${text}`} onClick={() => onOpen(row.sa.id, view)}>
        {text}
      </Button>
    )
  }
  const oldest = (row: SaCounts) => (row.oldestWaitingSince
    ? <WaitedSince since={row.oldestWaitingSince} text={waitedText(row.oldestWaitingSince, today)} />
    : <span className="text-muted-foreground">—</span>)
  const mark = (row: SaCounts) => row.sa.id === chosen && <StatusChip tone="info">Chosen</StatusChip>

  return (
    <section aria-label="Per Security Assistant" className="space-y-2">
      <Button type="button" variant="outline" className={`${TAP_MD} md:hidden`} aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(!open)}>
        Per Security Assistant ({rows.length}) {open ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
      </Button>
      <h2 className="hidden text-base font-semibold md:block">Per Security Assistant</h2>
      <div id={bodyId} className={cn('space-y-2', !open && 'hidden md:block')}>
        {layout === 'laptop' ? (
          <PinnedTable
            label="Counts per Security Assistant"
            className="min-w-[48rem]"
            head={(
              <>
                <th scope="col" className={cn(PIN_LEFT, NAME_COL, 'p-2 font-medium')}>SA</th>
                <th scope="col" className="p-2 font-medium">{VIEW_LABELS.for_approval}</th>
                <th scope="col" className="p-2 font-medium">Oldest wait</th>
                {COLUMNS.slice(1).map((c) => <th key={c.view} scope="col" className="p-2 font-medium">{VIEW_LABELS[c.view]}</th>)}
              </>
            )}
          >
            <tbody>
              {shown.map((row) => (
                <tr key={row.sa.id} aria-current={row.sa.id === chosen || undefined} className={cn('border-b last:border-0', row.sa.id === chosen ? 'bg-muted' : 'bg-card')}>
                  <th scope="row" className={cn(PIN_LEFT, 'break-words p-2 text-left font-medium')}><span className="mr-2">{row.sa.name}</span>{mark(row)}</th>
                  <td className="p-2">{count(row, COLUMNS[0])}</td>
                  <td className="p-2">{oldest(row)}</td>
                  {COLUMNS.slice(1).map((c) => <td key={c.view} className="p-2">{count(row, c)}</td>)}
                </tr>
              ))}
            </tbody>
          </PinnedTable>
        ) : (
          <ul className="max-w-2xl space-y-2">
            {shown.map((row) => (
              <li key={row.sa.id} aria-current={row.sa.id === chosen || undefined}>
                <ListCard
                  className={row.sa.id === chosen ? 'bg-muted' : undefined}
                  name={<span className="flex flex-wrap items-center gap-2">{row.sa.name}{mark(row)}</span>}
                  fact={(
                    <dl className="grid grid-cols-2 gap-2 text-sm text-foreground">
                      {COLUMNS.map((c) => (
                        <div key={c.view}><dt className="text-xs text-muted-foreground">{VIEW_LABELS[c.view]}</dt><dd>{count(row, c)}</dd></div>
                      ))}
                      <div><dt className="text-xs text-muted-foreground">Oldest wait</dt><dd>{oldest(row)}</dd></div>
                    </dl>
                  )}
                  details={[]}
                />
              </li>
            ))}
          </ul>
        )}
        {(all || shown.length < rows.length) && (
          <Button type="button" variant="outline" className={TAP_MD} aria-expanded={all} onClick={() => setAll(!all)}>
            {all ? 'Show fewer' : `Show all ${rows.length}`}
          </Button>
        )}
        <p className="text-xs text-muted-foreground">A case of two SAs is counted under each; the totals above count it once.</p>
      </div>
    </section>
  )
}
