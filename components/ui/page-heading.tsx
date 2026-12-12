import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'

export type PageHeadingProps = {
  /** The page's one h1. */
  title: ReactNode
  /** One quiet line under the title ("23 out · as of 8:14 AM"). */
  caption?: ReactNode
  /** The page's ONE main action (a navy Button). First in the stack on phones, last (right) from `md`. */
  action?: ReactNode
  /** Quieter actions (an outline Export) shown before `action`. */
  secondary?: ReactNode
  className?: string
}

// Below md each action fills the width and is 44 px tall (TAP_MD, applied to the slot's children because the
// consumer owns the Button); from md they sit in a row at their own size.
const SLOT_CHILDREN =
  '[&>*]:w-full [&>*]:min-h-[44px] [&>*]:touch-manipulation md:[&>*]:w-auto md:[&>*]:min-h-0'

/** The page title row. Not `components/dashboard/PageHeader.tsx`, which pages still use until their batch moves them. */
export function PageHeading({ title, caption, action, secondary, className }: PageHeadingProps) {
  return (
    <div className={cn('flex flex-col gap-3 md:flex-row md:flex-wrap md:items-start md:justify-between md:gap-4', className)}>
      <div className="min-w-0">
        <h1 className="break-words text-xl font-bold md:text-2xl">{title}</h1>
        {caption && <p className="mt-1 text-sm text-muted-foreground">{caption}</p>}
      </div>
      {(action || secondary) && (
        <div data-slot="page-actions" className="flex flex-col gap-2 md:ml-auto md:flex-row md:flex-wrap md:items-center md:justify-end">
          {action && <div className={cn('flex flex-col gap-2 md:order-last', SLOT_CHILDREN)}>{action}</div>}
          {secondary && <div className={cn('flex flex-col gap-2 md:flex-row', SLOT_CHILDREN)}>{secondary}</div>}
        </div>
      )}
    </div>
  )
}
