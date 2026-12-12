'use client'

import { useEffect, useState } from 'react'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export type JumpSection = { id: string; label: string; count: number }

/**
 * Sticky "jump to section" toolbar for Manage Users. Shows on every
 * breakpoint:
 *  - mobile: sticks under the dashboard shell's top bar, which is `h-12` and
 *    sticky below `md` (app/dashboard/layout.tsx) → top-12
 *  - desktop: the shell bar is not sticky there, so this sticks to the top of the content
 *    column (top-0) and reads as a toolbar under the page title.
 *
 * Highlights the section currently in view (IntersectionObserver) and
 * smooth-scrolls on click (respecting prefers-reduced-motion). Plain anchor
 * hrefs remain as the no-JS fallback.
 */
export default function SectionJumpBar({
  sections,
  embedded = false,
}: {
  sections: JumpSection[]
  /** When true, render just the chip list (no sticky wrapper / borders) so a
   *  parent can host it inside its own sticky toolbar — used by UsersTabs,
   *  which stacks the section chips under the tab bar. */
  embedded?: boolean
}) {
  const [active, setActive] = useState<string>(sections[0]?.id ?? '')

  useEffect(() => {
    const els = sections
      .map((s) => document.getElementById(s.id))
      .filter((el): el is HTMLElement => el !== null)
    if (els.length === 0) return

    const observer = new IntersectionObserver(
      (entries) => {
        // Of the sections currently intersecting the focus band, highlight
        // the topmost one.
        const visible = entries
          .filter((e) => e.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)
        if (visible[0]) setActive(visible[0].target.id)
      },
      // Focus band: a section counts as "current" once its top crosses ~25%
      // down the viewport, until it leaves the upper portion.
      { rootMargin: '-25% 0px -65% 0px', threshold: 0 },
    )
    els.forEach((el) => observer.observe(el))
    return () => observer.disconnect()
  }, [sections])

  function handleClick(e: React.MouseEvent<HTMLAnchorElement>, id: string) {
    const el = document.getElementById(id)
    if (!el) return // fall back to native anchor jump
    e.preventDefault()
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    el.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' })
    history.replaceState(null, '', `#${id}`)
    setActive(id)
  }

  // Embedded: a parent (UsersTabs) supplies the sticky toolbar shell, so we
  // render just the scrollable chip list without the sticky/border wrapper.
  const wrapperClass = embedded
    ? 'overflow-x-auto'
    : 'sticky top-12 z-30 -mx-4 mb-4 overflow-x-auto border-y border-gray-200 bg-white/95 px-4 py-2 backdrop-blur supports-[backdrop-filter]:bg-white/80 md:top-0 md:-mx-6 md:mb-6 md:px-6 md:py-2.5'

  return (
    <nav aria-label="Jump to section" className={wrapperClass}>
      <ul className="flex w-max items-center gap-2">
        <li className="hidden md:block pr-1 text-xs font-medium uppercase tracking-wider text-gray-400">
          Jump to
        </li>
        {sections.map((s) => {
          const isActive = active === s.id
          return (
            <li key={s.id}>
              <a
                href={`#${s.id}`}
                aria-current={isActive ? 'true' : undefined}
                onClick={(e) => handleClick(e, s.id)}
                className={cn(TAP_MD, `inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                  isActive
                    ? 'border-blue-300 bg-blue-50 text-blue-700'
                    : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50'
                }`)}
              >
                {s.label}
                <span
                  className={`rounded-full px-1.5 text-[10px] font-semibold tabular-nums ${
                    isActive ? 'bg-blue-100 text-blue-700' : 'bg-gray-100 text-gray-500'
                  }`}
                >
                  {s.count}
                </span>
              </a>
            </li>
          )
        })}
      </ul>
    </nav>
  )
}
