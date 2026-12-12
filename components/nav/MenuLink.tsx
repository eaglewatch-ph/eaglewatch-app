'use client'

import { useRef, type ComponentProps } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'

type MenuLinkProps = Omit<ComponentProps<typeof Link>, 'prefetch' | 'href'> & { href: string }

/** A `<Link>` for the side menu that prefetches only when a mouse hovers it.
 *  Cost: the default viewport prefetch also fires for the closed phone drawer
 *  (slid just off-screen) and for the always-visible desktop sidebar, so every
 *  page view prefetched every menu page. A touch tap navigates right away, so
 *  prefetching on touch/pen would only duplicate that request. Once per destination. */
export default function MenuLink({ href, onPointerEnter, ...rest }: MenuLinkProps) {
  const router = useRouter()
  const prefetched = useRef<string | null>(null)
  return (
    <Link
      {...rest}
      href={href}
      prefetch={false}
      onPointerEnter={(e) => {
        onPointerEnter?.(e)
        if (e.pointerType !== 'mouse' || prefetched.current === href) return
        prefetched.current = href
        router.prefetch(href)
      }}
    />
  )
}
