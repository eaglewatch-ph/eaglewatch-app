// What is missing on one order, each with the place to put it right. Only the items that stop the save are marked so.
import Link from 'next/link'
import { OctagonAlert, TriangleAlert } from 'lucide-react'
import { readinessHref, readinessText } from '@/lib/promotion-order/readiness'
import { BLOCKING_READINESS, type ReadinessItem } from '@/lib/promotion-order/types'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

const LINK_TEXT: Record<ReadinessItem['kind'], string> = {
  placeholder: 'Open the detachment',
  'no-officer': 'Add signatories',
  nobody: 'Open the detachment',
  'no-supervisor-since': 'Add the dates',
  'no-position-since': 'Add the dates',
  'amount-not-recorded': 'Record it',
  'no-commander': 'Open the detachment',
  'several-commanders': 'See who',
  'unknown-position': 'Open the detachment',
  'officer-blank': 'Add the name',
}

export default function ReadinessList({ items }: { items: readonly ReadinessItem[] }) {
  if (items.length === 0) return <p className="text-sm text-muted-foreground">Nothing is missing.</p>
  return (
    <ul className="space-y-2">
      {items.map((item, i) => {
        const stops = BLOCKING_READINESS.has(item.kind)
        const Icon = stops ? OctagonAlert : TriangleAlert
        const href = readinessHref(item)
        return (
          <li key={i} className="flex items-start gap-2 text-sm">
            <Icon aria-hidden="true" className={cn('mt-0.5 size-4 shrink-0', stops ? 'text-danger-fg' : 'text-warning-fg')} />
            <div className="min-w-0 break-words">
              <p>{readinessText(item)}{stops && <strong className="text-danger-fg"> This stops the save.</strong>}</p>
              {href && <Link href={href} className={cn(TAP_MD, 'inline-flex items-center text-link underline')}>{LINK_TEXT[item.kind]}</Link>}
            </div>
          </li>
        )
      })}
    </ul>
  )
}
