import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { requireSaSupervisorOrAdminPage } from '@/lib/auth'
import { WIDE_PAGE_NOPAD } from '@/lib/ui/page-width'
import CriticalIncidentTabBar from '@/components/nav/CriticalIncidentTabBar'
import { parseCiStatsParams, previousWindow, serializeCiStatsParams, toRpcInput, toNowRpcInput, resolveOwnerMe, presetParams, PRESETS } from '@/lib/ci-stats/params'
import { fetchCiStatsKeys, fetchCiStatsNow } from '@/lib/ci-stats/query'
import { CI_SHELL_KEYS, CI_ABOVE_FOLD_KEYS, CI_COMPARE_KEYS } from '@/lib/ci-stats/keys'
import { projectCiStatsForViewer, projectCiStatsForViewerOrNull, projectCiStatsNowForViewer } from '@/lib/ci-stats/viewer-projection'
import { loadCiStatsOptions } from '@/lib/ci-stats/options'
import { loadCiEarliestDate } from '@/lib/ci-stats/earliest'
import { compareHasNoPriorData } from '@/lib/stats/all-range'
import { loadCiTargets } from '@/lib/ci-stats/targets'
import { loadOwnFiledIds } from '@/lib/ci-stats/own-filed-ids'
import { getAssignableUsers } from '../assign-actions'
import CiStatsDashboard from './CiStatsDashboard'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { ciRatesAudience } from '@/lib/ai-grammar/rates-scope'

export const dynamic = 'force-dynamic'
type SearchParams = Record<string, string | string[] | undefined>
const ROUTE = '/dashboard/reports/securityassistant/critical-incident/stats'

function toSearchParams(sp: SearchParams): URLSearchParams {
  const out = new URLSearchParams()
  for (const [k, v] of Object.entries(sp)) { if (typeof v === 'string') out.set(k, v); else if (Array.isArray(v) && v.length) out.set(k, v[0]) }
  return out
}

export default async function CiStatsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  await requireSectionViewPage('reports-sa')
  const access = await requireSaSupervisorOrAdminPage()
  // Started now so the audience check (switch + rates scope) overlaps the loads below instead of serialising the page.
  // ciRatesAudience never rejects. A hint only: the rates action keeps its own gates.
  const aiRatesHintP = ciRatesAudience()

  const sp = toSearchParams(await searchParams)
  const supabase = await createClient()
  const today = getRequestTodayPHT()
  // allStart: the All chip's start, read with the viewer's own client (RLS scopes it like ci_stats) and limited to the
  // selected client the way toRpcInput limits ci_stats: 'all' = no filter, none chosen = McDonald's, which only the
  // options know (mcdoClientId), so it chains off them and still overlaps the other loads. Null on a failed read: no chip.
  const optionsP = loadCiStatsOptions(supabase, access.isAdmin)
  const pickedClient = parseCiStatsParams(sp, today).client
  const [options, targets, assignableUsers, ownFiledIds, allStart] = await Promise.all([
    optionsP, loadCiTargets(), getAssignableUsers(), loadOwnFiledIds(supabase, access),
    optionsP.then((o) => loadCiEarliestDate(supabase, today, pickedClient === 'all' ? null : (pickedClient ?? o.mcdoClientId))),
  ])
  const ctx = { mcdoClientId: options.mcdoClientId, targets }

  const presetId = sp.get('preset')
  if (presetId) {
    const preset = PRESETS.find((p) => p.id === presetId)
    if (preset) {
      // The client a preset reports on is named, not hardcoded, and presetParams resolves
      // it against THIS database's clients — the page no longer special-cases one literal
      // on the way past. See lib/ci-stats/params.ts for the three branches.
      const q = serializeCiStatsParams(presetParams(preset, today, options.clients), today)
      if (preset.view) q.set('view', preset.view)
      redirect(`${ROUTE}?${q.toString()}`)
    }
  }

  // owner=me (the owner-digest notification's deep link) resolves to the
  // viewer's own profile id — shared with stats/actions.ts and the export
  // route via lib/ci-stats/params.ts's resolveOwnerMe (coordinator followup:
  // the export route was missing this and 500s on a real `ci_stats` uuid
  // cast error for the exact literal render-personal.ts teaches as a URL).
  const params = resolveOwnerMe(parseCiStatsParams(sp, today), access.userId)
  // The board is awaited before first paint (spec §7), and so is the period SHELL -- four
  // keys off one pass, no guard-day join, which is what the twelve section headlines and
  // the filter bar's stage counts read. Everything else streams behind it.
  const [now, shell] = await Promise.all([
    fetchCiStatsNow(supabase, toNowRpcInput(params, ctx)),
    fetchCiStatsKeys(supabase, toRpcInput(params, ctx, { keys: CI_SHELL_KEYS })),
  ])
  // Delivery data is admin-only (D3/D17b) and this page's own RSC payload is a
  // server->client boundary exactly like the action's return value: <CiStatsDashboard>
  // is a Client Component, so whatever is handed to it is serialized into the
  // document for whoever is reading it. Until 2026-09-14 neither tier was projected.
  const current = projectCiStatsForViewer(shell, access.isAdmin)
  // The board travels the same boundary as the shell — it is awaited here and
  // handed to the same Client Component — so it goes through the same rule. The
  // projection is an IDENTITY (ci_stats_now carries no delivery data), which is
  // the point: the boundary now has a mechanism instead of an argument.
  const board = projectCiStatsNowForViewer(now, access.isAdmin)

  // TIER 2 -- started here, on the same server render, and NOT awaited. The summary card,
  // Notable changes, the guard-day figures and the first section fill in when it lands.
  // Deliberately no longer wrapped in <Suspense> + use(): that suspended the WHOLE
  // dashboard, so the board this page awaits first still waited behind a full-page
  // skeleton. Each waiting card now shows its own instead.
  //
  // It must never reject: nothing awaits it on the server, so a rejection would surface as
  // an unhandled promise rather than as a message on the card waiting for it.
  const deferred = Promise.all([
    fetchCiStatsKeys(supabase, toRpcInput(params, ctx, { keys: CI_ABOVE_FOLD_KEYS })),
    // A previous window that ends before the earliest incident is empty by construction (an All range): not fetched,
    // and the dashboard shows no comparison for it either (compareHasNoPriorData).
    params.cmp && !compareHasNoPriorData(params.from, allStart)
      ? fetchCiStatsKeys(supabase, toRpcInput({ ...params, ...previousWindow(params.from, params.to) }, ctx, { keys: CI_COMPARE_KEYS }))
      : Promise.resolve(null),
  ]).then(
    ([c, pv]) => ({ current: projectCiStatsForViewer(c, access.isAdmin), previous: projectCiStatsForViewerOrNull(pv, access.isAdmin) }),
    (e: unknown) => ({ error: e instanceof Error ? e.message : 'Could not load the rest of the page.' }),
  )

  return (
    <div className={WIDE_PAGE_NOPAD}>
      {/* Reaching this route already means requireSaSupervisorOrAdminPage() passed. */}
      <CriticalIncidentTabBar isAdmin={access.isAdmin} canSeeStats />
      <CiStatsDashboard
        initialNow={board}
        shell={current}
        deferred={deferred}
        initialSearch={sp.toString()}
        options={options}
        targets={targets}
        assignableUsers={assignableUsers}
        viewer={{ isAdmin: access.isAdmin, isSa: access.isSa, userId: access.userId, employeeId: access.employeeId, ownFiledIds }}
        today={today}
        allStart={allStart}
        aiRatesHint={await aiRatesHintP}
      />
    </div>
  )
}

