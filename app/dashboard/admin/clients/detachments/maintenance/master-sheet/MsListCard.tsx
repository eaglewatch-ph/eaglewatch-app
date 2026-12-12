'use client'

import { useId, useState, type ReactNode } from 'react'
import { ChevronDown } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

/**
 * EWDS ListCard: the phone version of a table row. The face is the name, at most two chips, ONE fact line and the actions row (main action, "Action ···",
 * "Details ▾"); everything else the table shows sits behind the visible Details button.
 */
export default function MsListCard({ title, chips, fact, actions, extra, details, label }: { title: string; chips?: ReactNode; fact?: ReactNode; actions?: ReactNode; extra?: ReactNode; details: ReactNode; label: string }) {
  const [open, setOpen] = useState(false)
  const id = useId()
  return (
    <li className="space-y-2 rounded-lg border bg-card p-3 text-sm">
      <h3 className="font-semibold">{title}</h3>
      {chips && <div className="flex flex-wrap items-center gap-2">{chips}</div>}
      {fact && <p className="text-xs text-muted-foreground">{fact}</p>}
      <div className="flex flex-wrap items-center gap-2">
        {actions}
        <Button type="button" variant="ghost" size="sm" className={cn(TAP_MD, 'md:min-h-8')} aria-expanded={open} aria-controls={id} aria-label={`Details for ${label}`} onClick={() => setOpen((o) => !o)}>
          Details <ChevronDown aria-hidden="true" className={cn('transition-transform', open && 'rotate-180')} />
        </Button>
      </div>
      {extra}
      {open && <div id={id} className="space-y-2 border-t pt-2">{details}</div>}
    </li>
  )
}
