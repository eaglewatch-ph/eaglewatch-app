// Client tab switcher. Caller controls activeTab with useState.
// type="button" prevents accidental form submission on click.
//
// Accessibility: WAI-ARIA tabs pattern — role=tablist / tab, aria-selected,
// id `tab-<id>` + aria-controls `panel-<id>` (the caller's panel should carry
// id `panel-<id>` role="tabpanel" aria-labelledby `tab-<id>`), roving tabindex,
// Left/Right (wrapping) / Home / End move focus AND select.
// `sticky` pins the strip to the top of the viewport while a long tab body
// scrolls. On a narrow screen the active tab is scrolled into view and a fade on
// the right edge hints there are more tabs (only while the strip overflows and
// is not already scrolled to its end).
'use client'

import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export interface Tab {
  id: string
  label: string
  /** Optional badge, rendered "Label (n)". */
  count?: number
  /** Short note after the label, e.g. "Required". */
  mark?: string
}

interface TabNavProps {
  tabs: Tab[]
  activeTab: string
  onChange: (id: string) => void
  /** Stick the strip to the top of the viewport (`sticky z-10 bg-white`), clear of the mobile top bar. */
  sticky?: boolean
  /** Accessible name for the tablist when the page has more than one. */
  ariaLabel?: string
}

export default function TabNav({ tabs, activeTab, onChange, sticky = false, ariaLabel }: TabNavProps) {
  const scrollerRef = useRef<HTMLDivElement>(null)
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({})
  const painted = useRef(false)
  const [showFade, setShowFade] = useState(false)

  const updateFade = useCallback(() => {
    const s = scrollerRef.current
    if (!s) return
    setShowFade(s.scrollWidth - s.clientWidth - s.scrollLeft > 1)
  }, [])

  // Keep the fade in sync with the strip's size. ResizeObserver also fires once
  // on observe(), which sets the initial state. Guarded: jsdom has none.
  useEffect(() => {
    const s = scrollerRef.current
    if (!s) return
    let ro: ResizeObserver | undefined
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(updateFade)
      ro.observe(s)
    }
    window.addEventListener('resize', updateFade)
    return () => {
      ro?.disconnect()
      window.removeEventListener('resize', updateFade)
    }
  }, [updateFade, tabs.length])

  useEffect(() => {
    const el = tabRefs.current[activeTab]
    const scroller = scrollerRef.current
    if (!el || !scroller) return
    if (!painted.current) {
      // First paint (e.g. a deep link to a far-right tab): move only the strip's
      // own scroll position — never scrollIntoView here, it can scroll the page.
      painted.current = true
      const right = el.offsetLeft + el.offsetWidth
      if (right > scroller.clientWidth) scroller.scrollLeft = right - scroller.clientWidth + 16
      return
    }
    if (typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
  }, [activeTab])

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const from = tabs.findIndex((t) => tabRefs.current[t.id] === e.target)
    if (from < 0) return
    const n = tabs.length
    let to: number
    switch (e.key) {
      case 'ArrowRight': to = (from + 1) % n; break
      case 'ArrowLeft': to = (from - 1 + n) % n; break
      case 'Home': to = 0; break
      case 'End': to = n - 1; break
      default: return
    }
    e.preventDefault()
    onChange(tabs[to].id)
    tabRefs.current[tabs[to].id]?.focus()
  }

  const focusableId = tabs.some((t) => t.id === activeTab) ? activeTab : tabs[0]?.id

  return (
    // Sticky offset: ShellTopBar is `sticky top-0 z-30 h-12` below md and
    // scrolls away from md up, so the strip pins at top-12 on a phone (just
    // under the bar) and at the viewport top from md. Same pairing as
    // SectionJumpBar / UsersTabs — change the bar's h-12 and these must follow.
    <div className={cn('relative mb-6', sticky && 'sticky top-12 md:top-0 z-10 bg-white')}>
      <div
        ref={scrollerRef}
        role="tablist"
        aria-label={ariaLabel}
        onKeyDown={onKeyDown}
        onScroll={updateFade}
        className="relative flex overflow-x-auto border-b border-gray-200"
      >
        {tabs.map((tab) => {
          const active = activeTab === tab.id
          return (
            <button
              key={tab.id}
              ref={(el) => { tabRefs.current[tab.id] = el }}
              type="button"
              role="tab"
              id={`tab-${tab.id}`}
              aria-selected={active}
              aria-controls={`panel-${tab.id}`}
              tabIndex={tab.id === focusableId ? 0 : -1}
              onClick={() => onChange(tab.id)}
              className={`${TAP_MD} px-4 py-2.5 text-sm font-medium border-b-2 whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500 ${
                active
                  ? 'border-blue-600 text-blue-600'
                  : 'border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300'
              }`}
            >
              {tab.count != null ? `${tab.label} (${tab.count})` : tab.label}
              {tab.mark && <>{' '}<span className="ml-0.5 text-xs font-normal text-muted-foreground">{tab.mark}</span></>}
            </button>
          )
        })}
      </div>
      {showFade && (
        <div
          data-tabnav-fade
          aria-hidden
          className="pointer-events-none absolute inset-y-0 right-0 w-10 bg-gradient-to-l from-white to-transparent"
        />
      )}
    </div>
  )
}
