'use client'

// app/dashboard/supervisors-portal/movements-requests/Toolbar.tsx
//
// Task 9 — top-of-page quick-file entry points for the Movements & Requests
// portal page. Mirrors RosterTable.tsx's "New Guard Movement" / "New Guard
// Request" buttons (~lines 276-305) but scopes via the page's already-
// resolved `scopeIds` instead of RosterTable's in-memory guard list — this
// page has no in-memory guard array to preload, so the unified QuickFileModal
// falls back to its network picker for supervisors too (same as the admin
// audience). QuickFileProvider is mounted once at app/dashboard/layout.tsx,
// which wraps every /dashboard/* route including this one, so useQuickFile()
// works here with no extra provider wiring.

import { useEffect, useRef } from 'react'
import { Plus } from 'lucide-react'
import { useQuickFile } from '@/components/quick-file/use-quick-file'
import { QUICK_FILE_PARAM, parseQuickFileDeepLink } from '@/lib/quick-file/deep-link'
import { useUrlParams } from '@/lib/use-url-params'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

export default function Toolbar({
  viewerIsAdmin,
  canFileMovements = true,
  scopeIds,
  detachments,
}: {
  /** effectiveIsAdmin from resolveRosterScope — false while an admin is
   *  previewing as a supervisor/officer via ?view=, gating audience/scope. */
  viewerIsAdmin: boolean
  /** False for an admin without Deployment edit (canFileRosterMovements): hides New Guard Movement and pins the request
   *  modal to requests, since the server refuses their movements. */
  canFileMovements?: boolean
  scopeIds: string[]
  detachments: { id: string; name: string }[]
}) {
  const quickFile = useQuickFile()
  const { readParams, writeParams } = useUrlParams()

  // Same audience/scope/detachments for the buttons and the deep link, so a link opens exactly what its button would.
  const target = {
    audience: viewerIsAdmin ? ('admin' as const) : ('supervisor' as const),
    scope: viewerIsAdmin ? ({ mode: 'admin' } as const) : ({ mode: 'scoped', detachmentIds: scopeIds } as const),
    detachments,
  }

  // `?file=<key>` (from the Guard Guide) opens that form once per page load, then the param is dropped so a refresh or
  // a shared URL does not reopen it. Shallow write: the server page never reads `file`, and a navigation would re-render it.
  const deepLinkHandled = useRef(false)
  useEffect(() => {
    if (deepLinkHandled.current) return
    const raw = readParams().get(QUICK_FILE_PARAM)
    if (raw === null) return
    deepLinkHandled.current = true
    const link = parseQuickFileDeepLink(raw)
    // Same gate as the buttons: a viewer who cannot file movements gets no movement form from a link either.
    if (link?.kind === 'request') {
      quickFile.open({ kind: 'request', lockKind: !canFileMovements, ...target, prefillRequestType: link.requestType })
    } else if (link && canFileMovements) {
      quickFile.open({ kind: 'movement', ...target, prefillType: link.prefillType })
    }
    writeParams((sp) => { sp.delete(QUICK_FILE_PARAM) }, { shallow: true })
    // Once per page load: the ref guards re-runs, so the changing identities of these deps are deliberate.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <div className="flex flex-wrap items-center gap-2 shrink-0">
      {canFileMovements && (
        <button
          type="button"
          onClick={() =>
            quickFile.open({ kind: 'movement', ...target })
          }
          className={`inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white shadow-sm hover:bg-blue-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 ${TAP_ALWAYS}`}
        >
          <Plus className="h-4 w-4" aria-hidden="true" />
          New Guard Movement
        </button>
      )}
      <button
        type="button"
        onClick={() =>
          quickFile.open({ kind: 'request', lockKind: !canFileMovements, ...target })
        }
        className={`inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-3 py-1.5 text-sm font-medium text-white shadow-sm hover:bg-emerald-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:ring-offset-2 ${TAP_ALWAYS}`}
      >
        <Plus className="h-4 w-4" aria-hidden="true" />
        New Guard Request
      </button>
    </div>
  )
}
