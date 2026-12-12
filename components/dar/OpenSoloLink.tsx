'use client'
// components/dar/OpenSoloLink.tsx
//
// Client component wrapper for the "Open solo" link inside MultiDetachmentView's
// <summary>. Server Components can't pass event handlers to next/link, but the
// onClick is load-bearing: without stopPropagation, clicking the link also
// collapses the <details> the summary belongs to.

import Link from 'next/link'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

type Props = {
  href: string
  children: React.ReactNode
  className?: string
}

export function OpenSoloLink({ href, children, className }: Props) {
  return (
    // A Link is a non-replaced inline box — min-height needs inline-flex to apply.
    <Link
      href={href}
      className={`inline-flex items-center ${TAP_ALWAYS} ${className ?? ''}`}
      onClick={(e) => e.stopPropagation()}
    >
      {children}
    </Link>
  )
}
