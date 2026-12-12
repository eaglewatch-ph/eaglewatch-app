'use client'

import { use } from 'react'
import Link from 'next/link'
import { LiveCountBadge } from './LiveCountBadge'
import { useNavBadgePromise } from './NavBadgeContext'
import type { NavBadgeCappedKey, NavBadgeCountKey, NavBadgeCounts } from '@/lib/nav/nav-badges'
import type { LiveCountKey } from '@/lib/nav/nav-count'

/**
 * One sidebar badge pill, resolved from the streamed counts promise.
 *
 * MUST be rendered inside a <Suspense fallback={null}> — `use()` suspends
 * until the counts wave lands, and the whole design depends on that suspension
 * being local to the pill rather than the nav. NavItem does this wrapping.
 *
 * When the key also has a live source (realtime- or poll-backed), the resolved
 * number is handed to <LiveCountBadge> as its seed and it keeps itself current
 * from there; otherwise this renders the same static pill NavItem always did.
 */
export function NavBadge({
  source,
  liveSource,
  cappedSource,
  noun = 'pending',
  tone = 'red',
  href,
}: {
  source: NavBadgeCountKey
  liveSource?: LiveCountKey
  /** A 0/1 count key: when 1 the number is a lower bound and the pill reads "N+". */
  cappedSource?: NavBadgeCappedKey
  noun?: string
  tone?: 'red' | 'gray'
  /** Makes the number pill a link ("N <noun> — show them"). Only for a pill that sits OUTSIDE another link
   *  (a nested <a> is invalid HTML); the "?" pill and the live-count badge stay plain. */
  href?: string
}) {
  const promise = useNavBadgePromise()
  // Hook order is fixed: `use()` on a null promise is not allowed, so bail
  // before it rather than conditionally calling it.
  if (!promise) return null
  return (
    <ResolvedBadge promise={promise} source={source} liveSource={liveSource} cappedSource={cappedSource} noun={noun} tone={tone} href={href} />
  )
}

function ResolvedBadge({
  promise,
  source,
  liveSource,
  cappedSource,
  noun,
  tone,
  href,
}: {
  promise: Promise<NavBadgeCounts>
  source: NavBadgeCountKey
  liveSource?: LiveCountKey
  cappedSource?: NavBadgeCappedKey
  noun: string
  tone: 'red' | 'gray'
  href?: string
}) {
  const counts = use(promise)
  const count = counts[source] ?? 0

  // A count that could not be read is UNKNOWN, never zero: show "?" instead of hiding the pill (checked before the
  // live path, which would seed from the placeholder 0). The sr-only text carries the meaning; a bare "?" would not.
  if (counts.unknown?.includes(source)) {
    return (
      <span
        title="Couldn't check"
        className="relative inline-flex items-center justify-center min-w-[20px] h-5 px-1.5 rounded-full text-[11px] font-semibold bg-amber-100 text-amber-800 ring-1 ring-amber-300"
      >
        <span aria-hidden="true">?</span>
        <span className="sr-only">{`Couldn't check ${noun} count`}</span>
      </span>
    )
  }
  // A capped scan only saw the newest rows, so its number is a floor. A capped ZERO shows no pill (never "0+").
  const atLeast = !!cappedSource && (counts[cappedSource] ?? 0) > 0

  if (liveSource) {
    return <LiveCountBadge initialCount={count} source={liveSource} noun={noun} tone={tone} />
  }
  if (!count) return null

  // Gray = neutral full-population count (e.g. Out-Guards 119) → show the true
  // 3-digit number; red alert badges stay capped at 99+. Mirrors LiveCountBadge.
  const cap = tone === 'gray' ? 999 : 99
  const capLabel = tone === 'gray' ? '999+' : '99+'
  const label = `${atLeast ? 'at least ' : ''}${count} ${noun}`
  const pill = (
    <span
      className={`inline-flex items-center justify-center min-w-[20px] h-5 px-1.5 rounded-full text-[11px] font-semibold tabular-nums ${
        tone === 'gray' ? 'bg-gray-200 text-gray-700' : 'bg-red-600 text-white'
      }`}
      aria-label={label}
    >
      {count > cap ? capLabel : atLeast ? `${count}+` : count}
    </span>
  )
  if (!href) return pill
  return (
    <Link href={href} aria-label={`${label} — show them`} className="rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500">
      {pill}
    </Link>
  )
}
