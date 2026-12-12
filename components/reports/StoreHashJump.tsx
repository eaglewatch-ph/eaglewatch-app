'use client'

import { useEffect, useState } from 'react'
import { useOptionalManpowerCollapse } from '@/components/reports/ManpowerCollapse'

/**
 * `#store-<id>` -> the store id, or null for any other hash. The Manpower pages render every store twice (a table row
 * `store-<id>` for desktop and a card `store-<id>-m` for phones, one hidden by CSS), so a link to either id form is accepted.
 */
export function parseStoreHash(hash: string): string | null {
  const m = /^#store-(.+?)(?:-m)?$/.exec(hash)
  return m ? m[1] : null
}

/** The rendered (not display:none) element for a store: the desktop row or the phone card, whichever the viewport shows. */
export function visibleStoreElement(doc: Document, storeId: string): HTMLElement | null {
  for (const id of [`store-${storeId}`, `store-${storeId}-m`]) {
    const el = doc.getElementById(id)
    if (el && el.getClientRects().length > 0) return el
  }
  return null
}

/**
 * Makes a `#store-<id>` link land on the store at ANY width. A native hash jump targets exactly one id, and the other form is
 * display:none, so the jump from the SA home "Manhours ended" card only worked on desktop. On load and on every hashchange this opens
 * the SA section that owns the store (CollapsibleSA unmounts a closed section's body, as GroupJumpLink explains), then scrolls the
 * visible one of the two elements into view and focuses it. Renders nothing. Pass the store -> SA key map the page already grouped by.
 */
export default function StoreHashJump({ ownerByStore }: { ownerByStore: Record<string, string> }) {
  const collapse = useOptionalManpowerCollapse()
  const [pending, setPending] = useState<string | null>(null)

  useEffect(() => {
    const onHash = () => {
      const storeId = parseStoreHash(window.location.hash)
      if (storeId) setPending(storeId)
    }
    onHash()
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  // Open the owner section first; scroll in the effect that runs after the commit that mounted it.
  useEffect(() => {
    if (!pending) return
    const owner = ownerByStore[pending]
    if (owner && collapse && !collapse.isOpen(owner)) {
      collapse.open(owner)
      return
    }
    const el = visibleStoreElement(document, pending)
    if (el) {
      el.scrollIntoView({ block: 'start' })
      if (!el.hasAttribute('tabindex') && el.tabIndex < 0) el.setAttribute('tabindex', '-1')
      el.focus({ preventScroll: true })
    }
    setPending(null)
  }, [pending, collapse, ownerByStore])

  return null
}
