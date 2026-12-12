import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'

export type PanelProps = {
  as?: 'section' | 'div'
  title?: ReactNode
  /** Heading level of the title; `h3` when the panel sits under an `h2` of its own. */
  titleAs?: 'h2' | 'h3'
  /** Right of the title from `md`, under it below `md`. */
  actions?: ReactNode
  className?: string
  children: ReactNode
}

/** The one bordered block container: white card, 1 px border, no shadow, no coloured edge. */
export function Panel({ as: Tag = 'section', title, titleAs: Heading = 'h2', actions, className, children }: PanelProps) {
  return (
    <Tag className={cn('rounded-lg border bg-card p-4', className)}>
      {(title || actions) && (
        <div className="mb-3 flex flex-col gap-2 md:flex-row md:items-center md:justify-between md:gap-4">
          {title && <Heading className="min-w-0 break-words text-base font-semibold">{title}</Heading>}
          {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
        </div>
      )}
      {children}
    </Tag>
  )
}
