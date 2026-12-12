// components/nav/BackLink.tsx
//
// The one "← Back to …" link. The shell breadcrumb trail
// (components/nav/breadcrumbs) already links every parent page, so a page
// only keeps a back link when it carries something the trail can't:
//   - state in the URL (a period, a detachment scope, filters): ?d=, ?det=…
//   - a sibling section the URL doesn't sit under
//   - a header that stays visible while the trail scrolls away
// Anything else is redundant with the trail — don't add one.

import Link from 'next/link'
import { ArrowLeft } from 'lucide-react'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export function BackLink({
  href,
  children,
  className,
}: {
  href: string
  /** "Back to <place>" — name where it goes. */
  children: React.ReactNode
  className?: string
}) {
  return (
    <Link
      href={href}
      className={cn(
        TAP_ALWAYS,
        'inline-flex w-fit shrink-0 items-center gap-1 whitespace-nowrap text-sm font-medium text-blue-600 hover:underline',
        className,
      )}
    >
      <ArrowLeft className="size-4" aria-hidden="true" />
      {children}
    </Link>
  )
}
