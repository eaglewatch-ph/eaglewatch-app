import { createClient } from '@/lib/supabase/server'
import { CardShell } from '@/components/dashboard/CardShell'
import { resolveLoaderClients } from '@/lib/dashboard/role-home/fetchers/sa/clients'
import { loadManhourDeviationData } from '@/app/dashboard/reports/securityassistant/_shared/manhour-deviation-loader'
import type { DetDevBlock } from '@/components/reports/ManhoursDeviationView'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'
import { effectiveAuthHrs, hasAuthorization } from '@/lib/deviations/home-summary'

/**
 * Returns true when a DetDevBlock has a meaningful deviation (mirrors the
 * `devCls` threshold in ManhoursDeviationView: |dev| > 0.01). Only counts
 * blocks that actually have authorization (hasAuthorization) — blocks with no
 * IDOF are excluded from the deviation signal, matching the "withAuth" filter
 * in the DeviationView. Deviation is judged against permanent + temporary
 * authorization (owner decision 2026-09-24).
 */
function isDeviating(b: DetDevBlock): boolean {
  if (!hasAuthorization(b)) return false // no IDOF → not counted
  const eff = effectiveAuthHrs(b)
  const dsDev = b.dsActualHrs - eff.ds
  const nsDev = b.nsActualHrs - eff.ns
  return Math.abs(dsDev) > 0.01 || Math.abs(nsDev) > 0.01
}

/**
 * Manhour deviation card: counts blocks with a meaningful deviation across
 * the SA's assigned loader clients. Uses the same deviation predicate as
 * ManhoursDeviationView (devCls threshold 0.01). 'Other' → graceful empty.
 *
 * NOTE (preview limitation): loadManhourDeviationData resolves SA scope from
 * the viewer's userId (super-admin sees full client scope in preview), not
 * the subject SA's assigned stores — acceptable for super-admin QA.
 */
export default async function ManhourDeviationCard({ ctx }: { ctx: RoleHomeContext }) {
  const supabase = await createClient()
  const clientFilter = ctx.sa?.clientFilter ?? 'all'
  const availableClients = ctx.sa?.clients ?? []
  const clientsToLoad = resolveLoaderClients(clientFilter, availableClients)
  const subtitle = 'deviating sites (last 7 days)'

  if (clientsToLoad.length === 0) {
    return (
      <CardShell cardKey="sa-manhour-deviation" title="Manhour deviation" subtitle={subtitle}>
        <p className="text-sm text-gray-400 py-1">
          Manhour deviation isn&apos;t tracked for Other detachments — see the detachment pages.
        </p>
      </CardShell>
    )
  }

  const results = await Promise.all(
    clientsToLoad.map((clientName) =>
      loadManhourDeviationData({
        supabase,
        userId: ctx.viewerUserId,
        isAdmin: ctx.sa?.viewerIsAdmin ?? false,
        isSA: ctx.sa?.viewerIsSa ?? false,
        headClientIds: ctx.sa?.headClientIds ?? [],
        clientName,
        defaultPeriodMode: 'last30',
        // Only the hours are read below (isDeviating).
        lean: true,
      }),
    ),
  )

  // Dedup blocks across clients by detachment id (a store should only appear once)
  const seen = new Set<string>()
  const allBlocks: DetDevBlock[] = []
  for (const r of results) {
    for (const b of r.blocks) {
      if (!seen.has(b.id)) {
        seen.add(b.id)
        allBlocks.push(b)
      }
    }
  }

  const flaggedCount = allBlocks.filter(isDeviating).length
  const severity = flaggedCount > 0 ? 'warn' : 'ok'

  // viewAllHref: link to the first loaded client's manhour-deviation page
  const firstClient = clientsToLoad[0]
  const viewAllHref =
    firstClient === 'McDonalds'
      ? '/dashboard/reports/securityassistant/mcdonalds/manhour-deviation'
      : '/dashboard/reports/securityassistant/planet-sports/manhour-deviation'

  return (
    <CardShell
      cardKey="sa-manhour-deviation"
      title="Manhour deviation"
      subtitle={subtitle}
      heroNum={flaggedCount}
      severity={severity}
      viewAllHref={viewAllHref}
    >
      {flaggedCount === 0 ? (
        <p className="text-sm text-gray-400 py-1">No deviations detected.</p>
      ) : (
        <p className="text-sm text-gray-700 py-1">
          {flaggedCount} site{flaggedCount === 1 ? '' : 's'} with hour deviation.
        </p>
      )}
    </CardShell>
  )
}
