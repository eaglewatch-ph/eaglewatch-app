import { notFound } from 'next/navigation'
import FranchiseView from '@/app/dashboard/reports/securityassistant/uir/mcdo/franchise/FranchiseView'
import { createClient } from '@/lib/supabase/server'
import { loadFranchisePage, parseFranchiseFilter } from '@/lib/mcdo-form/franchise-load'
import { MCDO_ADMIN_PATHS, parsePageParam } from '@/lib/mcdo-form/routes'
import McdoSendingShell from '../McdoSendingShell'
import { loadTabCounts } from '../load-page'
import { gateMcdoPage } from '../page-gate'

export const dynamic = 'force-dynamic'

/** Franchise tab: reports from franchise stores (never sent to McDo), read through the session client (admin tier sees them all) and exportable. */
export default async function McdoSendingFranchiseTab({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const gate = await gateMcdoPage()
  if (!gate.ok) return gate.unavailable
  if (!gate.isAdmin) notFound()
  const sp = await searchParams
  const parsed = parseFranchiseFilter(sp)
  const [result, counts] = await Promise.all([
    parsed.ok
      ? loadFranchisePage(await createClient(), parsed.filter, parsePageParam(sp.page)).then((data) => ({ ok: true as const, filter: parsed.filter, data }))
      : Promise.resolve({ ok: false as const }),
    loadTabCounts(),
  ])
  return (
    <McdoSendingShell active="franchise" counts={counts}>
      <FranchiseView result={result} basePath={MCDO_ADMIN_PATHS.franchise} scopeNote="" />
    </McdoSendingShell>
  )
}
