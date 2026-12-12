// A list section: a Panel with its title, the row count, the one-line definition and (in select mode) a select-all tick for the rows on the page.
// Shared list pieces (this folder): Accessibility's lists and the Arrival Sound-Off monitor use them.
'use client'

import type { ReactNode } from 'react'
import { Panel } from '@/components/ui/panel'
import { SectionSelectAll, type TickRow } from './bulk'

export default function SectionPanel({ title, count, definition, tickRows, children }: {
  title: string
  /** Omit when the count is unknown (a failed read): a zero there would read as an empty section. */
  count?: number
  /** One line under the title saying what the section holds. */
  definition?: string
  /** The rows a tick can select on this page; omit for a read-only section. */
  tickRows?: TickRow[]
  children: ReactNode
}) {
  return (
    <Panel
      title={<>{title} {count !== undefined && <span className="font-normal text-muted-foreground">({count.toLocaleString('en-PH')})</span>}</>}
      actions={tickRows && tickRows.length > 0 ? <SectionSelectAll rows={tickRows} label={`Select all ${tickRows.length} on this page in ${title}`} /> : undefined}
    >
      {definition && <p className="-mt-1 mb-3 text-sm text-muted-foreground">{definition}</p>}
      {children}
    </Panel>
  )
}
