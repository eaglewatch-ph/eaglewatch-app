'use client'
// components/quick-file/Doc201FilingCallout.tsx
//
// Lapsed-201 warning shown above the movement/request form once a guard has
// been picked. Deliberately mounted in the SHARED quick-file modal rather than
// on any one page, so the flag reaches every filing path — roster, Movements &
// Requests, and admin — which is where the decision is actually made.
//
// Progressive enhancement: renders nothing while loading, nothing on error,
// and nothing for a clean guard. Filing is never blocked by it.

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { AlertTriangle, Clock } from 'lucide-react'
import { getGuardDoc201Summary } from './doc201-actions'
import { whenStreamSettled } from '@/lib/ui/stream-settled'
import type { GuardDoc201Summary } from '@/lib/doc201/guard-summary'

// Matches TrainingGateBanner/RetroGateBanner's hand-rolled shape, not shadcn
// Alert's title+description dialog shape.
//
// role="status" (not "alert"): TrainingGatePortalNotice.tsx draws the real
// line — role="alert" is its `locked` branch (an actual hard block), while
// its soft-nudge branch stays role="status" even in red/overdue tone. This
// callout never blocks filing, so it's always the soft-nudge case.
const TONE = {
  expired: { box: 'border-red-300 bg-red-50', head: 'text-red-900', body: 'text-red-700' },
  expiring: { box: 'border-amber-300 bg-amber-50', head: 'text-amber-900', body: 'text-amber-700' },
} as const

/**
 * Builds the "open this guard's 201 files" deep link, or null when there's
 * nowhere to send the viewer. Split out from render so a null detachmentId
 * can never produce a malformed URL (`.../detachment/` or `?det=&...`) even
 * transiently — the caller only ever sees a real href or null, never has to
 * remember to guard the string itself.
 */
function buildDoc201Href(params: {
  detachmentId: string | null
  guardId: string
  viewerIsAdmin: boolean
  isExpired: boolean
}): string | null {
  const { detachmentId, guardId, viewerIsAdmin, isExpired } = params
  if (!detachmentId) return null
  // Admin and supervisor-portal expiring-files pages use DIFFERENT tab
  // vocabularies (admin: overview/records/missing/training/renewals;
  // supervisor: expired/renewed/pending/expiring) — the admin route
  // deliberately carries no `tab` param here, never `isExpired` mapped
  // through the supervisor vocabulary.
  return viewerIsAdmin
    ? `/dashboard/admin/deployment/expiring-files/detachment/${detachmentId}`
    : `/dashboard/supervisors-portal/expiring-files?det=${detachmentId}&guard=${guardId}&tab=${isExpired ? 'expired' : 'expiring'}`
}

export default function Doc201FilingCallout({
  guardId, detachmentId, viewerIsAdmin,
}: {
  guardId: string
  detachmentId: string | null
  viewerIsAdmin: boolean
}) {
  const [summary, setSummary] = useState<GuardDoc201Summary | null>(null)

  useEffect(() => {
    let cancelled = false
    setSummary(null)
    // Not before the page has finished streaming in (lib/ui/stream-settled.ts).
    whenStreamSettled().then(() => (cancelled ? null : getGuardDoc201Summary({ guardId }))).then((r) => {
      if (cancelled || !r) return
      if ('ok' in r) {
        setSummary(r.summary)
        return
      }
      // A plain lookup error or a rate-limit rejection both land here as
      // `{ error }` (rate-limit adds `message`/`retryAfter`). Neither blocks
      // filing — render nothing — but log so a real outage doesn't look
      // identical to "clean guard" when debugging.
      console.warn('[Doc201FilingCallout] getGuardDoc201Summary did not return ok:', 'message' in r ? r.message : r.error)
    }).catch((e) => {
      // requireSupervisorOrAdmin()/requireUser() throw instead of returning
      // `{ error }` when the role check fails. Same rule: swallow, don't block.
      console.warn('[Doc201FilingCallout] getGuardDoc201Summary threw:', e)
    })
    return () => { cancelled = true }
  }, [guardId])

  if (!summary) return null
  const { expired, expiring } = summary
  if (expired.length === 0 && expiring.length === 0) return null

  // Both lapsed and soon-to-expire docs present? Show only the expired ones
  // — mirrors Doc201Chip's "red wins over amber" rule (TableCells.tsx), the
  // established convention for this data shape. This callout is a compact
  // glance-and-go banner like the chip, not the roster cell that stacks
  // both buckets, so dropping the milder one is a deliberate match, not an
  // omission.
  const isExpired = expired.length > 0
  const docs = isExpired ? expired : expiring
  const count = docs.length
  const tone = TONE[isExpired ? 'expired' : 'expiring']
  const Icon = isExpired ? AlertTriangle : Clock

  const href = buildDoc201Href({ detachmentId, guardId, viewerIsAdmin, isExpired })

  return (
    // pb-4 (not py-2's plain 8px) on mobile: the CTA link below pulls a
    // negative bottom margin for its own touch-target hitSlop, which needs
    // more room than an 8px pad can absorb without the tap box escaping
    // past this container's own border into whatever sits below it in the
    // modal (measured live: an 8px pad let the tap box overlap the next
    // interactive element by ~5px). 16px comfortably contains it with room
    // to spare; md: resets back to the original 8px since the hitSlop
    // itself resets to 0 at that breakpoint.
    <div role="status" className={`flex items-start gap-2 rounded-md border px-3 pt-2 pb-4 md:pb-2 text-sm ${tone.box}`}>
      <Icon className={`h-4 w-4 shrink-0 translate-y-0.5 ${tone.head}`} aria-hidden />
      <div className="min-w-0 flex-1">
        <p className={`font-semibold ${tone.head}`}>
          {isExpired
            ? `${count} expired 201 ${count === 1 ? 'file' : 'files'}`
            : `${count} 201 ${count === 1 ? 'file' : 'files'} expiring soon`}
        </p>
        <p className={`mt-0.5 text-xs ${tone.body}`}>
          {docs.map((d) => `${d.label} — ${d.detail}`).join(' · ')}
        </p>
        {href && (
          <Link
            href={href}
            // Opens in a new tab because this callout lives inside the
            // shared quick-file MODAL — navigating in-place would abandon
            // the in-progress movement/request the supervisor is filing.
            target="_blank"
            rel="noopener noreferrer"
            title={isExpired
              ? "Open this guard's 201 Files tab — expired documents"
              : "Open this guard's 201 Files tab — documents expiring soon"}
            // 44px touch target via GuardDocGrid's hitSlop technique — a bare
            // underlined link, not TrainingGateBanner's boxed CTA, so a
            // plain min-h-[44px] would leave visible blank space. min-h +
            // negative margin pads the box out then pulls it back.
            //
            // Longhand `-mt-[14px] -mb-[14px]` (not `-my-[14px]`)
            // deliberately: Tailwind v4 emits `mt-*`/`mb-*` after `-my-*`
            // regardless of class order, so `mt-1 -my-[14px]` silently drops
            // the margin-top pullback (verified against compiled CSS).
            // `md:mt-1 md:mb-0` restores the visual gap once the base
            // negative margins reset at md+.
            className={`-mt-[14px] -mb-[14px] md:mt-1 md:mb-0 inline-flex w-fit items-center min-h-[44px] px-2 -ml-2 md:min-h-0 md:px-0 md:ml-0 text-xs font-medium underline underline-offset-2 touch-manipulation ${tone.head}`}
          >
            {isExpired ? 'View expired 201 documents' : 'View expiring 201 documents'}
          </Link>
        )}
      </div>
    </div>
  )
}
