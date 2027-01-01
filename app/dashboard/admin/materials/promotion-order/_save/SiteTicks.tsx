'use client'

// Which detachments are covered. The ones not ticked are the others under the same commander.

import { Checkbox } from '@/components/ui/checkbox'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

interface Props {
  sites: readonly { id: string; name: string }[]
  ticked: readonly string[]
  /** Always covered: its box cannot be cleared. */
  fixed?: string
  disabled: boolean
  onToggle: (id: string, on: boolean) => void
}

export default function SiteTicks({ sites, ticked, fixed, disabled, onToggle }: Props) {
  return (
    <ul className="flex flex-col gap-2 md:flex-row md:flex-wrap md:gap-x-6">
      {sites.map((site) => (
        <li key={site.id} className="min-w-0">
          <label className={cn(TAP_MD, 'flex items-center gap-2 text-sm')}>
            {/* tap-ok: the label around it is the target */}
            <Checkbox checked={ticked.includes(site.id)} disabled={disabled || site.id === fixed}
              onCheckedChange={(on) => onToggle(site.id, on === true)} />
            <span className="min-w-0 break-words">{site.name}</span>
          </label>
        </li>
      ))}
    </ul>
  )
}
