'use client'
// components/stats/TieredSection.tsx
// A <Section> whose contents are fetched when it is opened AND comes within reach of the
// viewport (design §5c). Shared by the UIR and Critical Incident statistics pages.
//
// Why both conditions, and why the viewport one had to be added: the first draft tiered
// by which sections are open, which does nothing for an admin — defaultOpenSections opens
// EVERY section for them (lib/uir-stats/sections.ts), so "open" is not a filter at all
// for the viewer who reads this page most. Open-or-closed still matters, though: a closed
// section does not mount its children, so there is nothing to fetch for. The pair is
// therefore "mounted and nearly on screen".
//
// The observer's rootMargin is deliberately generous: the request has to be in flight
// before the cards are actually looked at, or the tier reads as a stall rather than as a
// load. Overlapping requests are the queue's problem, not this component's — it may call
// onApproach as often as it likes.
import { useEffect, useRef, type ReactNode } from 'react'
import { CardBoundary } from '@/components/stats/CardBoundary'
import { Section } from '@/components/uir-stats/Section'
import type { TierStatus } from '@/lib/stats/tiered-store'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

type Props<Id extends string, R> = {
  id: Id
  title: string
  headline?: string
  tag?: 'internal' | 'live'
  hint?: string
  open: boolean
  onToggle: (id: Id) => void
  /** Non-null once every key this section reads is in hand. */
  result: R | null
  status: TierStatus
  onApproach: () => void
  onRetry: () => void
  /** How early to ask, in CSS margin form. One viewport is about right on a phone. */
  rootMargin?: string
  children: (result: R) => ReactNode
}

export function TieredSection<Id extends string, R>(
  { id, title, headline, tag, hint, open, onToggle, result, status, onApproach, onRetry, rootMargin = '600px 0px', children }: Props<Id, R>,
) {
  const ref = useRef<HTMLDivElement>(null)
  const approachRef = useRef(onApproach)
  approachRef.current = onApproach

  useEffect(() => {
    const el = ref.current
    if (!el || result !== null) return
    // No IntersectionObserver (jsdom, an old browser): ask immediately rather than
    // leaving a section that can never fill in.
    if (typeof IntersectionObserver === 'undefined') { approachRef.current(); return }
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) approachRef.current()
    }, { rootMargin })
    io.observe(el)
    return () => io.disconnect()
  }, [result, rootMargin])

  return (
    <Section id={id} title={title} headline={headline} tag={tag} hint={hint} open={open} onToggle={onToggle}>
      <div ref={ref} className="grid grid-cols-1 gap-3">
        {result !== null ? <CardBoundary label={id} variant="section" onRetry={onRetry}>{children(result)}</CardBoundary>
          : status === 'error' ? (
            <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800">
              This section could not load.{' '}
              <button type="button" className={cn(TAP_MD, 'ml-1 underline')} onClick={onRetry}>Retry</button>
            </div>
          ) : <SectionSkeleton />}
      </div>
    </Section>
  )
}

/** The same treatment a card uses while its data is in flight, at section scale. */
export function SectionSkeleton() {
  return (
    <div aria-busy="true" aria-live="polite" className="grid grid-cols-1 gap-3">
      <span className="sr-only">Loading this section…</span>
      <div className="h-24 animate-pulse rounded-xl border bg-gray-50" />
      <div className="h-48 animate-pulse rounded-xl border bg-gray-50" />
    </div>
  )
}
