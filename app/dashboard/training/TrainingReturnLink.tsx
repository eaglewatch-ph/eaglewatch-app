'use client'

import { Suspense, useEffect, useState } from 'react'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { sanitizeNextPath } from '@/lib/safe-redirect'
import { useUrlParams } from '@/lib/use-url-params'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

/** Per-tab, so it dies with the tab. Deliberately NOT a cookie or
 *  localStorage: a persisted destination would still be sitting there days
 *  later and would yank someone who came to the training portal on purpose. */
const STORAGE_KEY = 'ew:training-gate:next'

function readStored(): string | null {
  try {
    return sanitizeNextPath(sessionStorage.getItem(STORAGE_KEY))
  } catch {
    return null // private mode / storage disabled
  }
}

function TrainingReturnLinkInner({ locked }: { locked: boolean }) {
  const params = useSearchParams()
  const { writeParams } = useUrlParams()
  const [dest, setDest] = useState<string | null>(null)

  useEffect(() => {
    // The gate put ?next= on the redirect. Move it into session storage right
    // away: the user is about to navigate through lessons and exams, and the
    // param does not survive that — the whole point is to still know where
    // they were headed when they come back here having finished.
    const fromParam = sanitizeNextPath(params.get('next'))
    if (fromParam) {
      try { sessionStorage.setItem(STORAGE_KEY, fromParam) } catch { /* storage disabled */ }
      writeParams((sp) => { sp.delete('next') })
    }
    setDest(fromParam ?? readStored())
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  if (!dest) return null

  // Still locked: no link (they can't leave yet), just the reassurance that
  // the destination wasn't lost — otherwise being bounced here reads as
  // "whatever I clicked is gone."
  if (locked) {
    return (
      <p className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-sm text-amber-800">
        We saved the page you were opening. You can go back to it once this training is complete.
      </p>
    )
  }

  return (
    <Link
      href={dest}
      onClick={() => { try { sessionStorage.removeItem(STORAGE_KEY) } catch { /* storage disabled */ } }}
      className={`flex items-center justify-between gap-3 rounded-xl border border-indigo-200 bg-indigo-50 px-4 py-2.5 text-sm font-medium text-indigo-800 hover:bg-indigo-100 ${TAP_ALWAYS}`}
    >
      <span>Continue where you left off</span>
      <span aria-hidden>&rarr;</span>
    </Link>
  )
}

/**
 * The training hard-lock redirect (middleware.ts) carries the URL the user was
 * actually opening as `?next=`. This holds onto it for the tab and offers it
 * back as a link once the lock lifts.
 *
 * A link, not an automatic redirect: training completion has no single submit
 * to bounce off (it emerges from finishing modules), so the only way to
 * auto-return would be to watch for the lock lifting on a later page load —
 * which would also hijack anyone who opened the training portal deliberately.
 */
export default function TrainingReturnLink({ locked }: { locked: boolean }) {
  return (
    <Suspense fallback={null}>
      <TrainingReturnLinkInner locked={locked} />
    </Suspense>
  )
}
