// app/dashboard/admin/deployment/expiring-files/overview/SectionCard.tsx
//
// ONE card wrapper for the Overview sections, so every panel carries the same chrome: an h2 title, a one-line description, an actions slot on the
// right (it wraps UNDER the title on a phone) and, where a panel starts collapsed, a native button with aria-expanded (the pattern
// ImportHealthGroup and CapacityPlannerPanel already use). The card itself is the design-system Panel (components/ui/panel.tsx); Panel's own
// title bar has no description or collapse toggle, so the header here repeats its h2 classes. aria-busy / data-testid sit on a plain wrapper
// (Panel takes neither). components/store-shifts/SectionCard is that tab's own chrome (icon-led, rounded-xl) and is not reused here.
//
// A client file only because of the collapse state (and the hash that can open it, see use-open-on-hash.ts); the non-collapsible form is plain markup and always renders its children. Collapsible:
// children are NOT mounted while closed (like the planner always did) unless `keepMounted` is set, which hides them instead.
'use client'

import type { ComponentProps, ReactNode } from 'react'
import { Panel } from '@/components/ui/panel'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { useOpenOnHash } from './use-open-on-hash'

type Passthrough = Pick<ComponentProps<'div'>, 'aria-busy' | 'className'> & { 'data-testid'?: string }

export default function SectionCard({
  title, description, actions, children, collapsible = false, defaultOpen = false, keepMounted = false, bodyId, openOnHash, tone = 'white', ...rest
}: {
  /** The h2 content (a string, or a node such as a title with a loading spinner). */
  title: ReactNode
  /** One line under the title; rendered in a small grey block, so pass text or <p>s. */
  description?: ReactNode
  /** Right-hand controls; wraps below the title on narrow screens. */
  actions?: ReactNode
  children?: ReactNode
  /** Starts closed (unless defaultOpen) and the title becomes the toggle button. */
  collapsible?: boolean
  defaultOpen?: boolean
  keepMounted?: boolean
  /** id of the collapsible body (aria-controls). */
  bodyId?: string
  /** Element ids (the card's own wrapper anchor, e.g. a parent <section id>) whose hash opens a collapsible card: on load, on hashchange and on
   *  a click on an in-page link to it. Ignored when the card is not collapsible. */
  openOnHash?: string[]
  /** 'muted' = the grey "nothing to show" card. */
  tone?: 'white' | 'muted'
} & Passthrough) {
  const [open, setOpen] = useOpenOnHash(collapsible ? (openOnHash ?? []) : [], defaultOpen)
  const showBody = !collapsible || open
  return (
    <div aria-busy={rest['aria-busy']} data-testid={rest['data-testid']}>
    <Panel className={cn(tone === 'muted' && 'bg-muted', rest.className)}>
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1 basis-64">
          <h2 className="min-w-0 break-words text-base font-semibold">
            {collapsible ? (
              <button
                type="button"
                onClick={() => setOpen((o) => !o)}
                aria-expanded={open}
                aria-controls={bodyId}
                className={cn(TAP_MD, 'flex items-center gap-2 text-left')}
              >
                <span aria-hidden className="text-xs text-muted-foreground">{open ? '▾' : '▸'}</span>
                <span>{title}</span>
              </button>
            ) : title}
          </h2>
          {description != null && <div className="text-xs text-muted-foreground">{description}</div>}
        </div>
        {actions != null && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
      {collapsible ? (
        (open || keepMounted) && <div id={bodyId} hidden={!open} className="mt-3">{children}</div>
      ) : (
        showBody && children
      )}
    </Panel>
    </div>
  )
}
