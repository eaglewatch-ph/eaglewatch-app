import { notFound, redirect } from 'next/navigation'
import McDonaldsTabBar from '@/components/nav/McDonaldsTabBar'
import { requireSaOrAdminPage } from '@/lib/auth'
import { canViewSection, getAdminAccess } from '@/lib/admin-rbac/access'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { loadFranchisePage, parseFranchiseFilter } from '@/lib/mcdo-form/franchise-load'
import { MCDO_ADMIN_PATHS, MCDO_SA_PATHS, parsePageParam } from '@/lib/mcdo-form/routes'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { cn } from '@/lib/utils'
import FranchiseView from './FranchiseView'

export const metadata = { title: 'Franchise McDo reports' }
export const dynamic = 'force-dynamic'

/** The admin address with the SAME filter: every value of post and month as given (a repeated or empty one stays invalid there too, never widening). */
function adminHref(sp: Record<string, string | string[] | undefined>): string {
  const q = new URLSearchParams()
  for (const key of ['post', 'month'] as const) {
    const v = sp[key]
    if (v !== undefined) for (const one of Array.isArray(v) ? v : [v]) q.append(key, one)
  }
  const page = parsePageParam(sp.page)
  if (page > 1) q.set('page', String(page))
  const qs = q.toString()
  return qs ? `${MCDO_ADMIN_PATHS.franchise}?${qs}` : MCDO_ADMIN_PATHS.franchise
}

/**
 * The SA address of the Franchise list: every franchise report this SA can already open, read through the SESSION client (the row policy is
 * the scope; no loader-side narrowing). An admin-tier caller never reads here: one who can view reports-admin is sent to the admin tab before
 * any read, any other (including the `sa`-role admin exception) gets a 404, so this address cannot fall through to the admin-wide row arm.
 */
export default async function McDoFranchisePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await requireSectionViewPage('reports-sa')
  const access = await requireSaOrAdminPage()
  const sp = await searchParams
  if (access.isAdmin) {
    const adminAccess = await getAdminAccess()
    if (adminAccess && canViewSection(adminAccess, 'reports-admin')) redirect(adminHref(sp))
    notFound()
  }
  const parsed = parseFranchiseFilter(sp)
  const result = parsed.ok ? { ok: true as const, filter: parsed.filter, data: await loadFranchisePage(await createClient(), parsed.filter, parsePageParam(sp.page)) } : { ok: false as const }
  return (
    <div className="flex flex-col min-h-dvh">
      <McDonaldsTabBar />
      <div className={cn(WIDE_PAGE, 'py-6 space-y-4')}>
        <h1 className="text-2xl font-bold text-gray-900">Franchise McDo reports</h1>
        <FranchiseView result={result} basePath={MCDO_SA_PATHS.franchise} scopeNote="You see every franchise report you can already open in EagleWatch." />
      </div>
    </div>
  )
}
