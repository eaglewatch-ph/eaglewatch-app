// One case of a 7th-day list, as a phone card or as a row of a PinnedTable. It only draws: which day may be acted on is decided by the screen
// that uses it.
import type { MouseEvent, ReactNode } from 'react'
import { ListCard, type ListCardDetail, type ListCardProps } from '@/components/ui/list-card'
import type { PageLayout } from '@/lib/ui/page-layout'
import { cn } from '@/lib/utils'
import { PIN_LEFT, PIN_RIGHT } from './PinnedTable'

export type CaseRowProps = {
  layout: PageLayout
  id?: string
  caseKey?: string
  /** The case a link points at. */
  highlighted?: boolean
  tick?: ReactNode
  name: ReactNode
  /** Card: under the name. */
  code?: ReactNode
  chips?: ListCardProps['chips']
  fact?: ReactNode
  details?: ListCardDetail[]
  /** Table: under the name, in the pinned cell. */
  nameCell?: ReactNode
  /** Table: the cells between the name and the buttons. */
  cells?: { key: string; content: ReactNode }[]
  /** The one main button. */
  main?: ReactNode
  /** Table only: a second button beside the main one. */
  extra?: ReactNode
  menu?: ReactNode
  /** Under the card; in a table, a row as wide as the box. */
  notes?: ReactNode[]
  /** Table: the row's classes, in place of the plain background; they must give an opaque one, which the pinned cells take. */
  rowClassName?: string
  onClick?: (e: MouseEvent<HTMLElement>) => void
}

export function CaseRow({ layout, id, caseKey, highlighted, tick, name, code, chips, fact, details, nameCell, cells = [], main, extra, menu, notes = [], rowClassName, onClick }: CaseRowProps) {
  const marks = { id, 'data-case': caseKey, 'data-highlighted': highlighted || undefined, onClick }

  if (layout === 'phone') {
    return (
      <li {...marks} className="space-y-1">
        <ListCard
          className={highlighted ? 'ring-2 ring-ring' : undefined}
          name={<span className="flex items-center gap-1">{tick}{name}</span>}
          code={code}
          chips={chips}
          fact={fact}
          mainAction={main || undefined}
          menu={menu}
          details={details ?? []}
        />
        {notes}
      </li>
    )
  }

  const background = rowClassName ?? (highlighted ? 'bg-info-bg' : 'bg-card')
  return (
    <tbody {...marks} className="border-b last:border-0">
      <tr className={cn('align-top', background)}>
        <th scope="row" className={cn(PIN_LEFT, 'break-words p-2 text-left font-normal')}>
          <div className="flex flex-col items-start lg:flex-row lg:gap-2">
            {tick}
            <div className="min-w-0 max-w-full space-y-1">{name}{nameCell}</div>
          </div>
        </th>
        {cells.map((c) => <td key={c.key} className="space-y-1 break-words p-2">{c.content}</td>)}
        <td className={cn(PIN_RIGHT, 'p-2')}>
          <div className="flex flex-col items-end gap-2 lg:flex-row lg:justify-end">{main}{extra}{menu}</div>
        </td>
      </tr>
      {notes.length > 0 && (
        <tr className={background}>
          <td colSpan={cells.length + 2} className="p-0">
            {/* Sticky and as wide as the box, not the table: readable wherever the table is scrolled to. */}
            <div className="sticky left-0 w-[100cqw] space-y-2 px-2 pb-2">{notes}</div>
          </td>
        </tr>
      )}
    </tbody>
  )
}
