'use client'

import { useRef, type ComponentProps } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'

// Next's default static stale time (5 min): after it, the prefetch cache entry is stale and a hover must prefetch again.
const PREFETCH_REARM_MS = 5 * 60 * 1000

type MenuLinkProps = Omit<ComponentProps<typeof Link>, 'prefetch' | 'href'> & { href: string }

/** A `<Link>` for the side menu that prefetches only when a mouse hovers it.
 *  Cost: the default viewport prefetch also fires for the closed phone drawer
 *  (slid just off-screen) and for the always-visible desktop sidebar, so every
 *  page view prefetched every menu page. A touch tap navigates right away, so
 *  prefetching on touch/pen would only duplicate that request. Once per destination per five minutes
 *  (the long-lived layout would otherwise never refresh a stale prefetch). */
export default function MenuLink({ href, onPointerEnter, ...rest }: MenuLinkProps) {
  const router = useRouter()
  const prefetched = useRef<{ href: string; at: number } | null>(null)
  return (
    <Link
      {...rest}
      href={href}
      prefetch={false}
      onPointerEnter={(e) => {
        onPointerEnter?.(e)
        if (e.pointerType !== 'mouse') return
        const now = performance.now()
        const last = prefetched.current
        if (last && last.href === href && now - last.at < PREFETCH_REARM_MS) return
        prefetched.current = { href, at: now }
        router.prefetch(href)
      }}
    />
  )
}
