'use client'

import { useEffect, useRef, type ComponentProps } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'

// Hover intent: sweeping the pointer across the menu must not prefetch every row it crosses.
const HOVER_PREFETCH_DELAY_MS = 100

type MenuLinkProps = Omit<ComponentProps<typeof Link>, 'prefetch' | 'href'> & { href: string }

/** A `<Link>` for the side menu that prefetches only when a mouse rests on it.
 *  Cost: the default viewport prefetch also fires for the closed phone drawer
 *  (slid just off-screen) and for the always-visible desktop sidebar, so every
 *  page view prefetched every menu page. A touch tap navigates right away, so
 *  prefetching on touch/pen would only duplicate that request. Next's prefetch
 *  cache decides whether a request is needed (none while the entry is fresh,
 *  and a refresh or revalidating action drops it), so each hover just asks;
 *  the delay is hover intent, not a throttle. */
export default function MenuLink({ href, onPointerEnter, onPointerLeave, onPointerDown, ...rest }: MenuLinkProps) {
  const router = useRouter()
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const latestHref = useRef(href)
  useEffect(() => { latestHref.current = href }, [href])
  const cancel = () => {
    if (timer.current !== null) clearTimeout(timer.current)
    timer.current = null
  }
  useEffect(() => () => {
    if (timer.current !== null) clearTimeout(timer.current)
    timer.current = null
  }, [])
  return (
    <Link
      {...rest}
      href={href}
      prefetch={false}
      onPointerEnter={(e) => {
        onPointerEnter?.(e)
        if (e.pointerType !== 'mouse' || timer.current !== null) return
        timer.current = setTimeout(() => {
          timer.current = null
          router.prefetch(latestHref.current)
        }, HOVER_PREFETCH_DELAY_MS)
      }}
      onPointerLeave={(e) => {
        onPointerLeave?.(e)
        cancel()
      }}
      onPointerDown={(e) => {
        onPointerDown?.(e)
        cancel()
      }}
    />
  )
}
