'use client'

import { useEffect, useRef, type AnchorHTMLAttributes, type MouseEvent } from 'react'
import { useOptionalManpowerCollapse } from '@/components/reports/ManpowerCollapse'

type Props = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href' | 'onClick'> & {
  /** `#group-<n>` / `#group-<n>-m`. A real href, so the link still works without JS. */
  href: string
  /** The SA whose collapsible section holds the target header. */
  saKey: string
}

/**
 * Jump link for the Groups strip. CollapsibleSA UNMOUNTS a closed SA's body, so the target id does not
 * exist until the SA is open, and a plain `#hash` would go nowhere. On click: open the owner SA
 * (never toggle it shut), then scroll once the section has mounted. Like a native hash jump it also moves
 * focus to the target, so keyboard and screen-reader users land at the group, not back on the chip.
 * Without a ManpowerCollapseProvider (Master Lists › Stores) every SA counts as open, so it jumps straight away.
 */
export default function GroupJumpLink({ saKey, href, children, ...rest }: Props) {
  // No provider (Master Lists › Stores has no collapsible SA sections) = every SA is open: jump at once.
  const collapse = useOptionalManpowerCollapse()
  const isSaOpen = collapse ? collapse.isOpen(saKey) : true
  const pending = useRef(false)

  const scrollToTarget = () => {
    const el = document.getElementById(href.slice(1))
    if (!el) return
    el.scrollIntoView({ block: 'start' })
    // The header is a plain element; make it programmatically focusable (not in the tab order) unless it
    // already is, then focus WITHOUT a second scroll (scrollIntoView above already placed it).
    if (!el.hasAttribute('tabindex') && el.tabIndex < 0) el.setAttribute('tabindex', '-1')
    el.focus({ preventScroll: true })
    history.replaceState(null, '', href)
  }

  // Runs after the commit that mounted the SA body, so the target exists by now.
  useEffect(() => {
    if (pending.current && isSaOpen) {
      pending.current = false
      scrollToTarget()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- scrollToTarget only reads `href`; the effect is keyed on the open state on purpose.
  }, [isSaOpen])

  const onClick = (e: MouseEvent<HTMLAnchorElement>) => {
    // Leave new-tab / modified clicks to the browser.
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    e.preventDefault()
    if (isSaOpen) {
      scrollToTarget()
      return
    }
    pending.current = true
    collapse?.open(saKey)
  }

  return <a {...rest} href={href} onClick={onClick}>{children}</a>
}
