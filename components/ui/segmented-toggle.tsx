// Two to four ways of showing the same list, or one setting with few values: joined buttons, the chosen one filled navy.
import type { LucideIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export type SegmentedOption<T extends string> = { value: T; label: string; icon?: LucideIcon }

export function SegmentedToggle<T extends string>({ label, options, value, onChange, className }: {
  /** Names the group for a screen reader. */
  label: string
  options: readonly SegmentedOption<T>[]
  value: T
  onChange: (next: T) => void
  className?: string
}) {
  return (
    <div role="group" aria-label={label} className={cn('inline-flex', className)}>
      {options.map(({ value: option, label: words, icon: Icon }) => (
        <Button key={option} type="button" size="sm" variant={value === option ? 'default' : 'outline'} aria-pressed={value === option}
          onClick={() => onChange(option)} className={cn(TAP_MD, 'gap-1 rounded-none px-2 first:rounded-l-md last:rounded-r-md focus-visible:z-10 has-[>svg]:px-2')}>
          {/* No icon on a phone: the words fit beside one more button. */}
          {Icon && <Icon aria-hidden="true" className="max-sm:hidden" />}
          {words}
        </Button>
      ))}
    </div>
  )
}
