import { createClient } from '@/lib/supabase/server'
import { CardShell } from '@/components/dashboard/CardShell'
import { resolveLoaderClients } from '@/lib/dashboard/role-home/fetchers/sa/clients'
import { loadNonComplianceData, defaultPeriod } from '@/app/dashboard/reports/securityassistant/_shared/noncompliance-loader'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

/** clientKind maps from the loader's clientName to the clientKind param. */
const CLIENT_KIND = {
  McDonalds: 'mcdonalds',
  'Planet Sports': 'planet-sports',
} as const satisfies Record<'McDonalds' | 'Planet Sports', 'mcdonalds' | 'planet-sports'>

/** The report page for a client — the card's "View all" target. */
function viewAllHrefFor(client: 'McDonalds' | 'Planet Sports' | undefined): string {
  return client === 'McDonalds'
    ? '/dashboard/reports/securityassistant/mcdonalds/noncompliance'
    : '/dashboard/reports/securityassistant/planet-sports/noncompliance'
}

/**
 * Non-compliance card: sums the attendance + UIR + inspection totals (counted
 * by the database) and the duty warnings across the SA's assigned clients for the trailing-30-day period.
 *
 * NOTE (preview limitation): loadNonComplianceData resolves SA scope from
 * the viewer's userId (super-admin sees full client scope in preview), not
 * the subject SA's assigned stores — acceptable for super-admin QA.
 */
export default async function NonComplianceCard({ ctx }: { ctx: RoleHomeContext }) {
  const supabase = await createClient()
  const clientFilter = ctx.sa?.clientFilter ?? 'all'
  const availableClients = ctx.sa?.clients ?? []
  const clientsToLoad = resolveLoaderClients(clientFilter, availableClients)

  if (clientsToLoad.length === 0) {
    return (
      <CardShell cardKey="sa-noncompliance" title="Non-compliance" subtitle="deviations this period">
        <p className="text-sm text-gray-400 py-1">
          Non-compliance isn&apos;t tracked for Other detachments — see the detachment pages.
        </p>
      </CardShell>
    )
  }

  const period = defaultPeriod()

  const results = await Promise.all(
    clientsToLoad.map((clientName) =>
      loadNonComplianceData({
        supabase,
        userId: ctx.viewerUserId,
        isAdmin: ctx.sa?.viewerIsAdmin ?? false,
        isSA: ctx.sa?.viewerIsSa ?? false,
        headClientIds: ctx.sa?.headClientIds ?? [],
        clientName,
        clientKind: CLIENT_KIND[clientName],
        // The card only counts rows; it never renders their links, tables or notes.
        viewerCanOpenInspection: false,
        summaryOnly: true,
        periodStart: period.start,
        periodEnd: period.end,
      }),
    ),
  )

  // A fatal load failure on ANY client makes the sum meaningless: the failed
  // client contributes 0, and a hero "0" on this card is the exact reassurance
  // the McDonald's outage handed out for a day. Say "—" instead.
  const failed = results.find((r) => r.loadError?.fatal)
  if (failed) {
    return (
      <CardShell
        cardKey="sa-noncompliance"
        title="Non-compliance"
        subtitle="deviations this period"
        heroNum="—"
        severity="warn"
        viewAllHref={viewAllHrefFor(clientsToLoad[0])}
      >
        <p className="text-sm text-amber-700 py-1">
          Couldn&apos;t load this period&apos;s deviations — this is not a zero. Open the
          report to retry.
        </p>
      </CardShell>
    )
  }

  // The database's per-table totals + the duty warnings, across all loaded clients
  const total = results.reduce(
    (acc, r) =>
      acc +
      r.summary.totals.attendance +
      r.summary.totals.uir +
      r.summary.totals.inspection +
      r.dutyWarnings.length,
    0,
  )

  const severity = total > 0 ? 'warn' : 'ok'

  // viewAllHref: link to the first loaded client's noncompliance page
  const viewAllHref = viewAllHrefFor(clientsToLoad[0])

  return (
    <CardShell
      cardKey="sa-noncompliance"
      title="Non-compliance"
      subtitle="deviations this period"
      heroNum={total}
      severity={severity}
      viewAllHref={viewAllHref}
    >
      {total === 0 ? (
        <p className="text-sm text-gray-400 py-1">No deviations found.</p>
      ) : (
        <p className="text-sm text-gray-700 py-1">{total} deviation(s) in the last 30 days.</p>
      )}
    </CardShell>
  )
}
