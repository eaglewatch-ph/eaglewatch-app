'use client'

// components/nav/breadcrumbs/RecordPager.tsx
//
// "‹ 3 of 42 ›" beside the breadcrumb trail on a record opened from a list.
// The logic (what counts as a list, where the record sits) is in
// lib/nav/record-pager.ts; this file is the DOM + storage half:
//
// - RecordListCapture (mounted once in app/dashboard/layout.tsx) listens for
//   clicks on links to a detail page and records the list the click came from
//   in sessionStorage — per tab, like the list itself.
// - RecordPager (rendered inside ShellBreadcrumbs) reads it back.
//
// Storage goes through lib/safe-storage (it throws on origins that block site
// data); with it unavailable the pager simply never shows.

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import {
  RECORD_LIST_STORAGE_KEY,
  pagerPosition,
  recordListClick,
  type PagerPosition,
  type RecordListContext,
} from '@/lib/nav/record-pager'
import { readStorageJson, removeStorage, writeStorageJson } from '@/lib/safe-storage'
import { isCharacterKey, shouldIgnoreShortcutKey } from '@/lib/shortcuts/single-key'
import { useSingleKeyShortcutsEnabled } from '@/components/shortcuts/SingleKeyShortcuts'
import { TAP_ICON_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { useShortcutSection } from '@/components/shortcuts/ShortcutsContext'

export function RecordListCapture() {
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      const anchor = (e.target as Element | null)?.closest?.('a[href]')
      if (!(anchor instanceof HTMLAnchorElement)) return
      const url = new URL(anchor.href, window.location.href)
      if (url.origin !== window.location.origin) return

      const main = document.getElementById('main-content') ?? document.body
      const pagePaths: string[] = []
      for (const a of main.querySelectorAll<HTMLAnchorElement>('a[href]')) {
        const u = new URL(a.href, window.location.href)
        if (u.origin === window.location.origin) pagePaths.push(u.pathname)
      }

      const decision = recordListClick({
        clickedPath: url.pathname,
        pagePaths,
        sourcePathname: window.location.pathname,
        sourceSearch: window.location.search,
        now: Date.now(),
      })
      if (decision.action === 'set') writeStorageJson(RECORD_LIST_STORAGE_KEY, decision.ctx, 'session')
      else if (decision.action === 'clear') removeStorage(RECORD_LIST_STORAGE_KEY, 'session')
    }
    // Capture phase: Next's <Link> handles the click and navigates in the
    // bubble phase, before a bubbling listener here would see the old page.
    document.addEventListener('click', onClick, true)
    return () => document.removeEventListener('click', onClick, true)
  }, [])
  return null
}

export function RecordPager() {
  const pathname = usePathname() ?? ''
  const router = useRouter()
  const singleKey = useSingleKeyShortcutsEnabled()
  const [pos, setPos] = useState<PagerPosition | null>(null)

  // Read after mount only: the server can't see this tab's storage, so
  // rendering it during SSR would mismatch on hydration.
  useEffect(() => {
    const ctx = readStorageJson<RecordListContext | null>(RECORD_LIST_STORAGE_KEY, null, 'session')
    setPos(pagerPosition(ctx, pathname, Date.now()))
  }, [pathname])

  // [ and ] step through the list. Same guard as the queue shell's j/k
  // (components/admin/queue-page/KeyboardShortcutLayer.tsx): bare keys only,
  // never while typing, and never a key something else already handled.
  const prevHref = pos?.prevHref ?? null
  const nextHref = pos?.nextHref ?? null
  useEffect(() => {
    if (!prevHref && !nextHref) return
    function onKey(e: KeyboardEvent) {
      // [ and ] are character keys: off means off (WCAG 2.1.4).
      if (!singleKey && isCharacterKey(e.key)) return
      // An open dialog/sheet may hold unsaved input — the guard keeps us from
      // navigating out from under it (the PWA InstallPrompt banner, a bare
      // role="dialog", is always-on chrome and doesn't count). Unlike the queue
      // layer this never looked at [role="menu"], so it still doesn't.
      if (shouldIgnoreShortcutKey(e, { ignoreMenus: false })) return
      const href = e.key === '[' ? prevHref : e.key === ']' ? nextHref : null
      if (!href) return
      e.preventDefault()
      router.push(href)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [prevHref, nextHref, router, singleKey])

  useShortcutSection(
    pos
      ? { title: 'This record', items: [{ keys: ['[', ']'], label: 'Previous / next record in the list you opened it from' }] }
      : null,
  )

  if (!pos) return null

  const arrow = cn(TAP_ICON_MD, 'inline-flex items-center justify-center rounded text-gray-600')
  return (
    <div role="group" aria-label="Records in this list" className="flex shrink-0 items-center gap-0.5 text-sm text-gray-500 print:hidden">
      {pos.prevHref ? (
        <Link href={pos.prevHref} className={cn(arrow, 'hover:bg-gray-100 hover:text-blue-600')} aria-label="Previous record" aria-keyshortcuts={singleKey ? '[' : undefined} title={singleKey ? 'Previous record ( [ )' : 'Previous record'}>
          <ChevronLeft className="size-4" aria-hidden="true" />
        </Link>
      ) : (
        <span className={cn(arrow, 'opacity-30')} aria-hidden="true">
          <ChevronLeft className="size-4" />
        </span>
      )}
      <Link
        href={pos.sourceHref}
        className="tabular-nums whitespace-nowrap hover:text-blue-600 hover:underline"
        title="Back to the list"
      >
        {pos.index + 1} of {pos.total}
      </Link>
      {pos.nextHref ? (
        <Link href={pos.nextHref} className={cn(arrow, 'hover:bg-gray-100 hover:text-blue-600')} aria-label="Next record" aria-keyshortcuts={singleKey ? ']' : undefined} title={singleKey ? 'Next record ( ] )' : 'Next record'}>
          <ChevronRight className="size-4" aria-hidden="true" />
        </Link>
      ) : (
        <span className={cn(arrow, 'opacity-30')} aria-hidden="true">
          <ChevronRight className="size-4" />
        </span>
      )}
    </div>
  )
}
