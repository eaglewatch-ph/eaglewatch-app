// Sticky yellow strip that appears on every dashboard and sign-in-group page
// (app/dashboard/layout.tsx, app/(auth)/layout.tsx) when the current session
// is the result of a Super Admin "view as user" swap. The Stop button submits
// to the stopImpersonation server action — that restores the super admin's
// original session and redirects back to App Settings.
import { stopImpersonation } from '@/app/dashboard/admin/settings/impersonation-actions'
import { getActiveImpersonationCached } from '@/lib/impersonation/active'

export default async function ImpersonationBanner() {
  const active = await getActiveImpersonationCached()
  if (!active) return null
  return (
    <div className="sticky top-0 z-40 bg-amber-300 text-amber-950 border-b border-amber-500 shadow-sm">
      <div className="max-w-[1800px] mx-auto px-4 py-2 flex flex-wrap items-center justify-between gap-2 text-sm">
        <div className="flex items-center gap-2">
          <span aria-hidden>👁️</span>
          <span>
            Viewing as <span className="font-semibold">{active.targetName}</span>
            <span className="text-amber-900 ml-2 hidden sm:inline">— actions you take are logged.</span>
          </span>
        </div>
        <form action={stopImpersonation}>
          <button
            type="submit"
            className="bg-amber-950 text-amber-50 hover:bg-amber-900 rounded-md px-3 py-1 text-xs font-semibold"
          >
            Stop & return to Super Admin
          </button>
        </form>
      </div>
    </div>
  )
}
