'use client'

import { useEffect } from 'react'
import { usePathname } from 'next/navigation'
import type { EntityType, RecentEntry } from './types'
import { readStorageJson, writeStorageJson } from '@/lib/safe-storage'

export const RECENTS_STORAGE_KEY = 'ew.recents'
const MAX_STORED = 20
const LOADING_SENTINELS = new Set(['', 'Loading', 'Loading...', '…', 'TBD'])

function readRaw(): RecentEntry[] {
  // NOT `typeof localStorage === 'undefined'`: on an origin Chrome has denied
  // site data, that typeof is itself a throwing property read. See lib/safe-storage.ts.
  const parsed = readStorageJson<unknown>(RECENTS_STORAGE_KEY, null)
  return Array.isArray(parsed) ? (parsed as RecentEntry[]) : []
}

function writeRaw(entries: RecentEntry[]): void {
  // Drops silently on quota / private browsing / denied site data.
  writeStorageJson(RECENTS_STORAGE_KEY, entries)
}

/** Returns the LRU-ordered recents list. Never throws. */
export function getRecents(): RecentEntry[] {
  return readRaw()
}

/**
 * Pushes a new entry to the recents LRU. De-dupes by (type, id) — repeat pushes
 * bump the timestamp instead of creating a new row. Skips loading-sentinel labels.
 * Caps internal storage at 20.
 */
export function pushRecent(entry: RecentEntry): void {
  if (LOADING_SENTINELS.has(entry.label.trim())) return

  const existing = readRaw()
  const without = existing.filter(e => !(e.type === entry.type && e.id === entry.id))
  const next = [entry, ...without].slice(0, MAX_STORED)
  writeRaw(next)
}

const PATH_PATTERNS: Array<{ re: RegExp; type: EntityType }> = [
  { re: /^\/dashboard\/admin\/clients\/detachments\/([^/]+)$/, type: 'detachment' },
  { re: /^\/dashboard\/admin\/deployment\/guard-request\/([^/]+)$/, type: 'guard_request' },
  { re: /^\/dashboard\/admin\/human-resources\/employees\/([^/]+)$/, type: 'employee' },
  // Supervisor portal limited-profile employee page — same entity type as
  // the admin /employees/[id] page, so an entry captured here surfaces in
  // the admin Launchpad Recents row too (cross-portal recents). The
  // supervisor portal page renders a `data-recent-label` on its <h1>.
  { re: /^\/dashboard\/supervisors-portal\/guards\/([^/]+)$/, type: 'employee' },
]

/**
 * If the pathname matches a tracked entity route, returns `{type, id}`.
 * Otherwise returns null. Sub-routes like `.../employees/[id]/edit` return null
 * because the regex requires no trailing slash + segment.
 */
export function parseEntityFromPathname(pathname: string): { type: EntityType; id: string } | null {
  if (!pathname) return null
  for (const { re, type } of PATH_PATTERNS) {
    const m = pathname.match(re)
    if (m && m[1]) return { type, id: m[1] }
  }
  return null
}

/**
 * Reads the `[data-recent-label]` element from the DOM and pushes a recent
 * entry if a non-empty label is found. Returns `true` if pushed, `false` if
 * the label wasn't available yet (caller may retry).
 *
 * Exported for unit-testing the retry/capture logic without spinning up the
 * full React hook environment.
 */
export function attemptCaptureRecent(
  parsed: { type: EntityType; id: string },
  now: number,
): boolean {
  if (typeof document === 'undefined') return false
  const el = document.querySelector<HTMLElement>('[data-recent-label]')
  const label = el?.dataset.recentLabel?.trim() || ''
  if (!label) return false
  pushRecent({
    type: parsed.type,
    id: parsed.id,
    label,
    ts: Math.floor(now / 1000),
  })
  return true
}

/**
 * Mount in the admin layout. Pushes the current entity to Recents on every
 * pathname change that matches a tracked entity route. Reads the entity label
 * from a `data-recent-label` attribute on a server-rendered element (the
 * `<h1>` on the entity page, conventionally).
 *
 * Uses a setTimeout(0) initial attempt plus a single 200ms retry — replaces an
 * earlier requestAnimationFrame implementation whose cleanup was racing
 * fast back-to-back navigations and cancelling the rAF before it fired.
 * Cancellation now goes through a `cancelled` flag so an in-flight retry
 * detects effect re-runs cleanly.
 */
export function useRecentsTracker(): void {
  const pathname = usePathname()
  useEffect(() => {
    if (!pathname) return
    const parsed = parseEntityFromPathname(pathname)
    if (!parsed) return

    let cancelled = false
    let retryId: ReturnType<typeof setTimeout> | null = null

    const tid1 = setTimeout(() => {
      if (cancelled) return
      const ok = attemptCaptureRecent(parsed, Date.now())
      if (!ok) {
        // Retry once after 200ms — handles client-component hydration
        // that fills the label late.
        retryId = setTimeout(() => {
          if (cancelled) return
          attemptCaptureRecent(parsed, Date.now())
        }, 200)
      }
    }, 0)

    return () => {
      cancelled = true
      clearTimeout(tid1)
      if (retryId) clearTimeout(retryId)
    }
  }, [pathname])
}
