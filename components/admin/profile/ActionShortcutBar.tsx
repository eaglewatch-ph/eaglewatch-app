// components/admin/profile/ActionShortcutBar.tsx
//
// Cross-section deep-link buttons rendered under the StatusBanner.
// Hrefs are computed by the parent (server component); this component
// is pure presentation built on shadcn primitives.
//
// Layout:
//   - Shortcuts default to `group: 'main'` and render before the divider.
//   - `group: 'navigate'` shortcuts render after the divider.
//   - A vertical Separator auto-renders between the two groups when both
//     have at least one item.
//   - All shortcuts are visible at every breakpoint; the row uses
//     flex-wrap to flow onto multiple lines on small screens. (Earlier
//     versions collapsed nav items into a DropdownMenu on mobile, but
//     that's overkill when the bar has fewer than ~6 buttons.)
//
// Disabled state: a Shortcut with `disabledReason` set renders as a
// disabled Button wrapped in a Tooltip showing the reason. Used by
// View-on-detachment / View-roster when the guard has no active
// detachment.

'use client'

import Link from 'next/link'
import type { LucideIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Separator } from '@/components/ui/separator'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export type Shortcut = {
  label: string
  /** Provide `href` for navigation shortcuts, or `onClick` for ones that
   *  open a modal / drawer in-place. Exactly one should be set; if both
   *  are present, `onClick` wins. A null `href` (with no `onClick`)
   *  renders as disabled. */
  href?: string | null
  onClick?: () => void
  variant?: 'default' | 'outline' | 'ghost'
  icon?: LucideIcon
  disabledReason?: string
  /** 'main' = primary writes (left of divider). 'navigate' = nav/jump
   *  actions (right of divider). Default 'main'. */
  group?: 'main' | 'navigate'
}

type Props = {
  shortcuts: Shortcut[]
}

function ShortcutButton({ shortcut }: { shortcut: Shortcut }) {
  const Icon = shortcut.icon
  const hasAction = !!shortcut.onClick
  const isDisabled = shortcut.disabledReason != null || (!hasAction && shortcut.href == null)

  const buttonContent = (
    <>
      {Icon && <Icon className="h-3.5 w-3.5" aria-hidden="true" />}
      <span>{shortcut.label}</span>
    </>
  )

  if (isDisabled) {
    const btn = (
      <Button
        variant={shortcut.variant ?? 'outline'}
        size="sm"
        disabled
        className={cn(TAP_MD, 'gap-1.5')}
      >
        {buttonContent}
      </Button>
    )
    if (shortcut.disabledReason) {
      return (
        <Tooltip>
          <TooltipTrigger asChild>
            <span tabIndex={0}>{btn}</span>
          </TooltipTrigger>
          <TooltipContent>{shortcut.disabledReason}</TooltipContent>
        </Tooltip>
      )
    }
    return btn
  }

  if (hasAction) {
    return (
      <Button
        type="button"
        variant={shortcut.variant ?? 'outline'}
        size="sm"
        className={cn(TAP_MD, 'gap-1.5')}
        onClick={shortcut.onClick}
      >
        {buttonContent}
      </Button>
    )
  }

  return (
    <Button asChild variant={shortcut.variant ?? 'outline'} size="sm" className={cn(TAP_MD, 'gap-1.5')}>
      {/* tap-ok: Button asChild — Radix Slot merges the parent's inline-flex + TAP_MD onto this Link (verified in components/ui/button.tsx) */}
      <Link href={shortcut.href!}>{buttonContent}</Link>
    </Button>
  )
}

export default function ActionShortcutBar({ shortcuts }: Props) {
  const main = shortcuts.filter((s) => (s.group ?? 'main') === 'main')
  const navigate = shortcuts.filter((s) => s.group === 'navigate')

  return (
    <nav className="mt-2 flex flex-wrap items-center gap-2">
      {main.map((s) => <ShortcutButton key={s.label} shortcut={s} />)}

      {main.length > 0 && navigate.length > 0 && (
        <Separator orientation="vertical" className="mx-1 hidden h-6 sm:block" />
      )}

      {navigate.map((s) => <ShortcutButton key={s.label} shortcut={s} />)}
    </nav>
  )
}
