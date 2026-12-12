'use client'

// components/offline/OfflineSupervisorReports.tsx
// The offline-hub entry for the 2 PARAMETERIZED supervisor daily-report forms
// (augmentation and Beyond 12 Hours). A plain <a> to the bare form path has no
// ?det, so PR3 supplies it here: pick one of the supervisor's IDB-cached
// assigned detachments → hard-nav <a> to …/<form>/new?det=<id> (document
// request → SW rule 7b serves the cached shell offline). Detachments that were
// opened online have a cached shell ("Ready offline"); others still link but
// fall through to the /offline hub offline (accepted, spec §10).
//
// Admins (the admin tier via isAdminRole, no assignedDetachments) fall back to a
// typeahead over the full cached detachments store — their gate is all dets.

import { useEffect, useMemo, useState } from 'react'
import { isAdminRole } from '@/lib/roles'
import { useAdmittedIdentity } from '@/lib/offline/use-admitted-identity'
import { agreedShellUser } from '@/lib/offline/shell-ready'
import { searchDetachmentsOffline } from '@/lib/offline/offline-search'
import { cachedDetIds } from '@/lib/offline/cold-open-shells'
import { COLD_OPEN_FORMS, SHELL_CACHE_NAME } from '@/lib/offline/cold-open-forms'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

import { BEYOND_12_NEW_PATH } from '@/lib/beyond-12/paths'

const AUG_PATH = '/dashboard/supervisors-portal/daily-reports/augmentation/new'

const FORM_LINKS: { path: string; label: string }[] = [
  { path: AUG_PATH, label: 'Augmentation' },
  { path: BEYOND_12_NEW_PATH, label: 'Beyond 12 Hours' },
]

type Det = { id: string; name: string }

export default function OfflineSupervisorReports({ online }: { online: boolean }) {
  // Only the signed-in account's own cached identity drives this card (A0, A8.5).
  const { identity } = useAdmittedIdentity()
  const identityLoaded = identity !== null
  const isAdmin = isAdminRole(identity?.roles ?? [])
  const assigned: Det[] | null = identity?.assignedDetachments ?? null
  const identityUserId = identity?.userId ?? null
  const [picked, setPicked] = useState<Det | null>(null)

  // Admin typeahead state (only used when assigned === null && isAdmin).
  const [q, setQ] = useState('')
  const [results, setResults] = useState<Det[]>([])

  // Filter text for a supervisor's (usually short) assigned list.
  const [filter, setFilter] = useState('')

  // Cached-shell readiness, per form path → Set<detId>.
  const [ready, setReady] = useState<Record<string, Set<string>>>({})


  // Read which detachment shells are cached (best-effort; Cache API may be
  // absent in some browsers — degrade to no badges).
  useEffect(() => {
    let alive = true
    async function read() {
      try {
        if (typeof caches === 'undefined') return
        // A8.4: a shell counts as ready only for the user the phone's data belongs to.
        if (!identityUserId || (await agreedShellUser()) !== identityUserId) {
          if (alive) setReady({})
          return
        }
        const cache = await caches.open(SHELL_CACHE_NAME)
        const keys = await cache.keys()
        const urls = keys.map((r) => r.url)
        if (!alive) return
        setReady({
          [AUG_PATH]: cachedDetIds(urls, AUG_PATH),
          [BEYOND_12_NEW_PATH]: cachedDetIds(urls, BEYOND_12_NEW_PATH),
        })
      } catch {
        /* no badges */
      }
    }
    void read()
    return () => {
      alive = false
    }
  }, [identityUserId])

  // Admin typeahead over the full cached detachments store.
  useEffect(() => {
    if (!(isAdmin && assigned === null)) return
    const trimmed = q.trim()
    if (trimmed.length < 2) {
      setResults([])
      return
    }
    let alive = true
    searchDetachmentsOffline(trimmed, { limit: 8 }).then((rows) => {
      if (alive) setResults(rows.map((r) => ({ id: r.id, name: r.name })))
    })
    return () => {
      alive = false
    }
  }, [q, isAdmin, assigned])

  const supervisorList = useMemo(() => {
    const list = assigned ?? []
    const f = filter.trim().toLowerCase()
    return f ? list.filter((d) => d.name.toLowerCase().includes(f)) : list
  }, [assigned, filter])

  // Only render for users who can file these forms: a supervisor with the forms
  // visible, or an admin. The hub already role-filters via visibleColdOpenForms;
  // this is a belt-and-suspenders guard so non-supervisors never see the card.
  const hasParamForms = COLD_OPEN_FORMS.some((f) => f.parameterized)
  if (!hasParamForms) return null
  if (!identityLoaded) return null
  const canFile = isAdmin || assigned !== null
  if (!canFile) return null

  function pickButtons(det: Det) {
    return (
      <div className="mt-2 grid grid-cols-2 gap-2">
        {FORM_LINKS.map((fl) => {
          const isReady = ready[fl.path]?.has(det.id)
          return (
            <a
              key={fl.path}
              href={`${fl.path}?det=${encodeURIComponent(det.id)}`}
              className={`block rounded-lg bg-blue-600 px-3 py-2.5 text-center text-sm font-semibold text-white active:scale-[0.99] transition-transform ${TAP_ALWAYS}`}
            >
              {fl.label}
              {!online && (
                <span className="mt-0.5 block text-[11px] font-normal text-blue-100">
                  {isReady ? 'Ready offline' : 'Opens when online'}
                </span>
              )}
            </a>
          )
        })}
      </div>
    )
  }

  return (
    <div className="space-y-2">
      <p className="text-xs font-medium uppercase tracking-wide text-gray-400">
        Daily report — pick a detachment
      </p>

      {/* Supervisor: their assigned detachments (seeded online). */}
      {assigned !== null && (
        <>
          {assigned.length === 0 ? (
            <p className="text-xs text-gray-500">
              No assigned detachments cached yet. Connect once to load them.
            </p>
          ) : (
            <>
              {assigned.length > 6 && (
                <input
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                  placeholder="Filter detachments…"
                  className={`block w-full rounded-lg border-gray-300 text-base md:text-sm ${TAP_ALWAYS}`}
                />
              )}
              <div className="space-y-1.5">
                {supervisorList.map((det) => (
                  <div key={det.id} className="rounded-lg border border-gray-200 bg-white p-2.5">
                    <button
                      type="button"
                      onClick={() => setPicked(picked?.id === det.id ? null : det)}
                      className={`flex w-full items-center justify-between text-left text-sm font-medium text-gray-900 ${TAP_ALWAYS}`}
                    >
                      <span>{det.name}</span>
                      <span className="text-gray-400">{picked?.id === det.id ? '▾' : '▸'}</span>
                    </button>
                    {picked?.id === det.id && pickButtons(det)}
                  </div>
                ))}
                {supervisorList.length === 0 && (
                  <p className="text-xs text-gray-500">No match.</p>
                )}
              </div>
            </>
          )}
        </>
      )}

      {/* Admin: typeahead over all cached detachments. */}
      {assigned === null && isAdmin && (
        <>
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search a detachment…"
            className={`block w-full rounded-lg border-gray-300 text-base md:text-sm ${TAP_ALWAYS}`}
          />
          <div className="space-y-1.5">
            {results.map((det) => (
              <div key={det.id} className="rounded-lg border border-gray-200 bg-white p-2.5">
                <button
                  type="button"
                  onClick={() => setPicked(picked?.id === det.id ? null : det)}
                  className={`flex w-full items-center justify-between text-left text-sm font-medium text-gray-900 ${TAP_ALWAYS}`}
                >
                  <span>{det.name}</span>
                  <span className="text-gray-400">{picked?.id === det.id ? '▾' : '▸'}</span>
                </button>
                {picked?.id === det.id && pickButtons(det)}
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  )
}
