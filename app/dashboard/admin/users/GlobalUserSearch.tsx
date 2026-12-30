'use client'

import { useMemo, useState } from 'react'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { useResetTimer } from '@/lib/hooks/use-reset-timer'

export type UserSearchRecord = {
  profileId: string
  email: string
  guardCode: string | null
  name: string
  bucket: 'Admin' | 'Linked' | 'Unlinked' | 'Pending'
}

// The section each bucket is listed in. The first two are on the Active tab, which the page reads only for `?tab=active`.
const BUCKET_ANCHOR: Record<UserSearchRecord['bucket'], string> = {
  Admin: 'admin-accounts',
  Linked: 'linked-accounts',
  Unlinked: 'unlinked-accounts',
  Pending: 'pending-profile',
}

const BUCKET_BADGE: Record<UserSearchRecord['bucket'], string> = {
  Admin: 'bg-red-100 text-red-800 border-red-200',
  Linked: 'bg-green-100 text-green-800 border-green-200',
  Unlinked: 'bg-amber-100 text-amber-800 border-amber-200',
  Pending: 'bg-gray-100 text-gray-700 border-gray-200',
}

const MAX_RESULTS = 8

/**
 * One search box across all four Manage Users buckets. Matches on email,
 * guard code, or name and shows which bucket each hit lives in, so an admin
 * doesn't have to guess whether an account is Linked / Unlinked / Pending /
 * Admin before finding it. Clicking a result jumps to that bucket's section.
 */
export default function GlobalUserSearch({ records }: { records: UserSearchRecord[] }) {
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(false)
  const blurTimer = useResetTimer()

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return []
    return records.filter(
      (r) =>
        r.email.toLowerCase().includes(q) ||
        (r.guardCode ?? '').toLowerCase().includes(q) ||
        r.name.toLowerCase().includes(q),
    )
  }, [query, records])

  const shown = matches.slice(0, MAX_RESULTS)
  const overflow = matches.length - shown.length

  return (
    <div className="relative mb-2 md:mb-4">
      <input
        type="search"
        value={query}
        onChange={(e) => { setQuery(e.target.value); setOpen(true) }}
        onFocus={() => { blurTimer.cancel(); setOpen(true) }}
        onBlur={() => blurTimer.after(() => setOpen(false), 150)}
        placeholder="Find a user — email, guard code, or name (all sections)…"
        className={cn(TAP_MD, 'w-full text-base md:text-sm border border-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-blue-500')}
        aria-label="Search all users"
      />
      {open && query.trim() && (
        <div className="absolute z-40 mt-1 w-full rounded-lg border border-gray-200 bg-white shadow-lg overflow-hidden">
          {matches.length === 0 ? (
            <p className="px-3 py-3 text-sm text-gray-400">No accounts match “{query.trim()}”.</p>
          ) : (
            <>
              <ul className="max-h-80 overflow-y-auto divide-y divide-gray-100">
                {shown.map((r) => {
                  // '<section>/<account>': UsersTabs picks the tab, the section goes to the row's page and rings it.
                  const hash = `#${BUCKET_ANCHOR[r.bucket]}/${r.profileId}`
                  const inActiveTab = r.bucket === 'Admin' || r.bucket === 'Linked'
                  return (
                  <li key={r.profileId}>
                    <a
                      href={inActiveTab ? `?tab=active${hash}` : hash}
                      onClick={(e) => {
                        // A modified click opens the href itself in a new tab.
                        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
                        setOpen(false)
                        // Following `?tab=active…` would reload the whole page: set the hash only, and UsersTabs reads the tab if needed.
                        if (inActiveTab) e.preventDefault()
                        // Tapping the same result again changes no URL, so no hashchange fires: send it.
                        if (window.location.hash === hash) window.dispatchEvent(new HashChangeEvent('hashchange'))
                        else if (inActiveTab) window.location.hash = hash
                      }}
                      className={cn(TAP_MD, 'flex items-center justify-between gap-3 px-3 py-2.5 hover:bg-gray-50')}
                    >
                      <span className="min-w-0">
                        <span className="block text-sm font-medium text-gray-900 truncate">
                          {r.name || '(no name)'}
                        </span>
                        <span className="block text-xs text-gray-500 truncate">
                          {r.email}
                          {r.guardCode && <span className="font-mono"> · {r.guardCode}</span>}
                        </span>
                      </span>
                      <span
                        className={`shrink-0 inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${BUCKET_BADGE[r.bucket]}`}
                      >
                        {r.bucket}
                      </span>
                    </a>
                  </li>
                  )
                })}
              </ul>
              <p className="px-3 py-2 text-[11px] text-gray-400 border-t border-gray-100">
                {matches.length} match{matches.length === 1 ? '' : 'es'}
                {overflow > 0 && ` · showing first ${MAX_RESULTS}, refine to narrow`}
              </p>
            </>
          )}
        </div>
      )}
    </div>
  )
}
