// app/dashboard/admin/deployment/expiring-files/overview/KeepParamsLink.tsx
//
// A link that applies its own query params ON TOP of the page's current ones. The headline "Hard copies owed" tile uses it: it must set the Hard
// copies card's `copyview` (and the #hard-copies anchor) and leave everything else as it is: the detachment scope of the Monthly history, the By
// detachment selection and paging, the document chips, the card's own sort / paging. Built at render from useSearchParams, so the href a middle
// click, a copy-link or a new tab uses is the same URL a plain click navigates to (the islands write their client-only params shallow, and
// useSearchParams follows those writes). The card (HardCopiesSection) re-reads `copyview` from the same hook, so the plain click also switches the
// already-mounted card in place.
'use client'

import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import type { ReactNode } from 'react'

/** Params that belong to the view a link REPLACES: removed only when the link actually changes `whenChanged` (e.g. the Hard copies card's page /
 *  filters, which the card itself clears on a view change). Already on that view, nothing is dropped: the card keeps its page, so must the URL. */
export type DropOnViewChange = { whenChanged: string; params: readonly string[] }

/** `href` = the link's own ABSOLUTE path + params + hash; the result = the current params (minus `drop.params` when the link changes
 *  `drop.whenChanged`), with the link's params set (and the hash), so a new tab paints the same URL a plain click ends on. Pure, for the tests. */
export function mergeParamsHref(href: string, current: URLSearchParams | null, drop?: DropOnViewChange): string {
  // The base only lets `URL` parse a relative href; only the pieces of `href` that were written in it are used.
  const target = new URL(href, 'http://local.invalid')
  const params = new URLSearchParams(current?.toString() ?? '')
  if (drop && params.get(drop.whenChanged) !== target.searchParams.get(drop.whenChanged)) {
    for (const k of drop.params) params.delete(k)
  }
  for (const [k, v] of target.searchParams) params.set(k, v)
  const qs = params.toString()
  return `${target.pathname}${qs ? `?${qs}` : ''}${target.hash}`
}

export default function KeepParamsLink({ href, drop, className, children }: {
  href: string
  /** Current params the link removes when it changes the view (see mergeParamsHref). */
  drop?: DropOnViewChange
  className?: string
  children: ReactNode
}) {
  const searchParams = useSearchParams()
  return (
    // tap-ok: a pass-through wrapper; the caller's className carries TAP_MD (HeadlineTile)
    <Link href={mergeParamsHref(href, searchParams, drop)} className={className}>{children}</Link>
  )
}
