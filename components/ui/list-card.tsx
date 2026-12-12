'use client'

import { useId, useState, type ReactNode } from 'react'
import { ChevronDown } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

/** `id` (the column id) is the React key; without one the position is used. */
export type ListCardDetail = { id?: string; label: ReactNode; value: ReactNode }

export type ListCardProps = {
  /** Usually a link to the record. */
  name: ReactNode
  code?: ReactNode
  /** One icon button at the right of the name row (e.g. Call supervisor); give it TAP_ICON_ALWAYS. */
  nameAction?: ReactNode
  /** At most two (a StatusChip each). ResponsiveTable spills the rest into Details. */
  chips?: readonly [] | readonly [ReactNode] | readonly [ReactNode, ReactNode]
  /** The one line that matters most; may wrap. */
  fact?: ReactNode
  /** The one main action; fills the row. Give its Button TAP_ALWAYS. */
  mainAction?: ReactNode
  /** The "Action ···" menu trigger; give it TAP_ICON_ALWAYS. */
  menu?: ReactNode
  /** Why the main action is unavailable, one line under the row. */
  disabledReason?: ReactNode
  /** Every other column, in order. */
  details: ListCardDetail[]
  detailsDefaultOpen?: boolean
  /** Controlled Details: set → the card shows exactly this and reports a click through onDetailsToggle (no state of its own). */
  detailsOpen?: boolean
  onDetailsToggle?: () => void
  className?: string
}

/** null, undefined, false and '' show as an em dash in Details; 0 does not. */
export function isEmptyDetail(v: ReactNode): boolean {
  return v === null || v === undefined || v === false || v === ''
}

/** The phone card of a list: a trimmed face plus a visible "Details" button. The card itself is not clickable. */
export function ListCard({
  name, code, nameAction, chips, fact, mainAction, menu, disabledReason, details, detailsDefaultOpen = false, detailsOpen, onDetailsToggle, className,
}: ListCardProps) {
  const panelId = useId()
  const [ownOpen, setOwnOpen] = useState(detailsDefaultOpen)
  const open = detailsOpen ?? ownOpen
  return (
    <div className={cn('flex flex-col gap-2 rounded-lg border bg-card p-3', className)}>
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="min-w-0 break-words text-base font-semibold">{name}</div>
          {!isEmptyDetail(code) && <div className="min-w-0 break-words font-mono text-xs text-muted-foreground">{code}</div>}
        </div>
        {nameAction}
      </div>
      {chips && chips.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          {chips.map((chip, i) => <span key={i} className="min-w-0">{chip}</span>)}
        </div>
      )}
      {!isEmptyDetail(fact) && <div className="min-w-0 break-words text-xs text-muted-foreground">{fact}</div>}
      <div className="flex flex-wrap items-center gap-2">
        {mainAction ? (
          // min-w-36: a main action with room for its label; on a narrower row it takes a line of its own and the menu and Details drop under it.
          <div className="min-w-36 flex-1 [&>*]:w-full [&>*]:min-h-[44px] [&>*]:touch-manipulation">{mainAction}</div>
        ) : (
          <div className="flex-1" />
        )}
        {menu}
        {details.length > 0 && (
          <Button
            type="button"
            variant="ghost"
            className={cn(TAP_ALWAYS, 'shrink-0')}
            aria-expanded={open}
            aria-controls={panelId}
            onClick={() => { if (detailsOpen === undefined) setOwnOpen((o) => !o); onDetailsToggle?.() }}
          >
            Details
            <ChevronDown className={cn('size-4 transition-transform', open && 'rotate-180')} aria-hidden="true" />
          </Button>
        )}
      </div>
      {disabledReason && <p className="min-w-0 break-words text-xs text-muted-foreground">{disabledReason}</p>}
      {details.length > 0 && (
        <dl
          id={panelId}
          hidden={!open}
          className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 border-t pt-2"
        >
          {/* Keyed by column id (two columns may share a label); by position only when a caller gives no id. */}
          {details.map((d, i) => (
            <div key={d.id != null ? `id:${d.id}` : `index:${i}`} className="contents">
              <dt className="text-xs text-muted-foreground">{d.label}</dt>
              <dd className="min-w-0 break-words text-sm">{isEmptyDetail(d.value) ? '—' : d.value}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  )
}
