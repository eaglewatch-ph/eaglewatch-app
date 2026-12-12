'use client'

// components/offline/QueuePendingBadge.tsx
// "N waiting to send" pill, live via subscribeQueueChange. Renders null when
// the queue is empty (so in PR3a — queue always empty — it is invisible: zero
// visible change until a form is wired in PR3b). A spinner shows while any item
// is mid-send.

import { useQueuePending } from '@/lib/offline/use-queue-pending'
import { TAP } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

interface Props {
  className?: string
  /**
   * Render the pill as a link to the offline hub. The dashboard shell passes
   * `/offline` so the badge is tap-to-open instead of a dead label; the hub
   * itself renders the badge plain, because linking a page to itself is worse
   * than not linking it at all.
   *
   * A hard `<a>`, deliberately — not next/link. The whole point of tapping this
   * is that the queue is backed up, which is usually because there is no signal,
   * and a client-side navigation would need the route's RSC payload off the
   * network. `/offline` is precached by the service worker, so a real navigation
   * resolves with no connection; `<Link>` would spin. Same reasoning as the
   * cold-open form links on the hub itself.
   */
  href?: string
}

export default function QueuePendingBadge({ className, href }: Props) {
  const { pending, sending } = useQueuePending({ admittedOnly: true })

  if (pending === 0) return null

  const label = `${pending} waiting to send`
  const body = (
    <>
      {sending && (
        <svg className="h-3 w-3 animate-spin text-amber-700" viewBox="0 0 24 24" fill="none" aria-hidden>
          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
          <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z" />
        </svg>
      )}
      {label}
    </>
  )
  const pill = 'inline-flex items-center gap-1.5 rounded-full bg-amber-100 px-2.5 py-1 text-xs font-medium text-amber-800'

  if (href) {
    return (
      <a
        href={href}
        className={cn(pill, TAP, 'hover:bg-amber-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500', className)}
        aria-label={`${label} — open the offline hub`}
      >
        {body}
      </a>
    )
  }

  return (
    <span
      className={cn(pill, className)}
      title="Reports saved on this phone, waiting to send"
      aria-live="polite"
    >
      {body}
    </span>
  )
}
