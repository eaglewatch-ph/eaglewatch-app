'use client'

// The "Select / Done selecting" header button every bulk-capable queue page
// carries. It only flips the page's `bulkMode`; the shell (BulkSelectionProvider)
// clears any ticks when bulkMode goes true → false, so a page never has to.
//
// `variant` keeps each page's existing look rather than forcing one:
//  - default  text-sm, the common queue-header button
//  - medium   default + font-medium / hover (website leads)
//  - compact  text-xs toolbar button (guard movement / request / deviation)
//  - outline  shadcn outline Button, sitting beside other <Button>s (accessibility tabs)
// Tap target: TAP_MD, per the SHARED COMPONENTS rule in lib/ui/tap-target.ts.

import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export type BulkSelectToggleVariant = 'default' | 'medium' | 'compact' | 'outline'

const CLASSES: Record<Exclude<BulkSelectToggleVariant, 'outline'>, { base: string; on: string; off: string }> = {
  default: {
    base: 'text-sm px-3 py-1.5 rounded-md border',
    on: 'bg-gray-900 text-white border-gray-900',
    off: 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50',
  },
  medium: {
    base: 'rounded-md border px-3 py-1.5 text-sm font-medium transition-colors',
    on: 'border-gray-900 bg-gray-900 text-white hover:bg-gray-700',
    off: 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50',
  },
  compact: {
    base: 'text-xs px-3 py-1.5 rounded border font-medium transition-colors',
    on: 'bg-gray-900 text-white border-gray-900 hover:bg-gray-700',
    off: 'bg-white text-gray-600 border-gray-300 hover:bg-gray-50',
  },
}

export default function BulkSelectToggle({
  bulkMode,
  onBulkModeChange,
  variant = 'default',
  className,
}: {
  bulkMode: boolean
  onBulkModeChange: (next: boolean) => void
  variant?: BulkSelectToggleVariant
  /** Appended last, so it wins over the variant (e.g. a min-height floor). */
  className?: string
}) {
  const label = bulkMode ? 'Done selecting' : 'Select'
  const onClick = () => onBulkModeChange(!bulkMode)

  if (variant === 'outline') {
    return (
      <Button variant="outline" size="sm" className={cn(TAP_MD, className)} aria-pressed={bulkMode} onClick={onClick}>
        {label}
      </Button>
    )
  }

  const v = CLASSES[variant]
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(TAP_MD, v.base, bulkMode ? v.on : v.off, className)}
      aria-pressed={bulkMode}
    >
      {label}
    </button>
  )
}
