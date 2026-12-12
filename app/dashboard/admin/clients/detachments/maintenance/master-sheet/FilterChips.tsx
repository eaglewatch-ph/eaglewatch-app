'use client'

import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

/** EWDS FilterChip group: each chip is a `<button aria-pressed>`; the pressed one shows by a heavier navy edge as well as the fill. */
export default function FilterChips<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: { value: T; label: string }[]; onChange: (v: T) => void }) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-2">
      {options.map((o) => {
        const pressed = o.value === value
        return (
          <button key={o.value} type="button" aria-pressed={pressed} onClick={() => onChange(o.value)}
            className={cn(TAP_MD, 'inline-flex items-center rounded-full border px-3 py-1 text-sm font-medium outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50', pressed ? 'border-2 border-primary bg-secondary text-foreground' : 'border-input text-muted-foreground')}>
            {o.label}
          </button>
        )
      })}
    </div>
  )
}
