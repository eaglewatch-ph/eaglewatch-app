'use client'
// components/admin/deployment-stats/SegmentedControl.tsx
// Shared segmented-button group — used by StatsFilterBar (range preset,
// granularity) and DemandTab (reliever ratio, client group). One place to
// keep the classes and aria-pressed wiring in sync instead of duplicating
// the markup at every call site.
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

type Option = { value: string; label: string }

type Props = {
  label: string
  options: Option[]
  value: string
  onChange: (value: string) => void
}

const SEGMENT_GROUP = 'inline-flex overflow-hidden rounded-md border border-input text-xs'
const segmentClass = (active: boolean) =>
  'px-3 py-1 transition-colors ' + (active ? 'bg-primary text-primary-foreground hover:bg-primary/90' : 'bg-background text-foreground hover:bg-accent')

export function SegmentedControl({ label, options, value, onChange }: Props) {
  return (
    <div className={SEGMENT_GROUP} role="group" aria-label={label}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          onClick={() => onChange(o.value)}
          aria-pressed={value === o.value}
          className={cn(segmentClass(value === o.value), TAP_MD)}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}
