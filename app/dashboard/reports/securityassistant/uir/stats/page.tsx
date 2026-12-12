import { createClient } from '@/lib/supabase/server'
import { requireSaOrAdminPage } from '@/lib/auth'
import { redirect } from 'next/navigation'
import UirTabBar from '@/components/nav/UirTabBar'
import { parseUirStatsParams, presetParams, previousWindow, serializeUirStatsParams, toRpcInput, PRESETS } from '@/lib/uir-stats/params'
import { resolveUirStatsScope } from '@/lib/uir-stats/scope'
import { fetchUirStatsKeys } from '@/lib/uir-stats/query'
import { UIR_SHELL_KEYS, UIR_ABOVE_FOLD_KEYS, UIR_COMPARE_KEYS } from '@/lib/uir-stats/keys'
import { loadUirStatsOptions } from '@/lib/uir-stats/options'
import { loadUirEarliestDate } from '@/lib/uir-stats/earliest'
import { compareHasNoPriorData } from '@/lib/stats/all-range'
import { uirAiRatesHint } from '@/lib/ai-grammar/uir-review-hint'
import { loadUirStatsTargets } from '@/lib/uir-stats/targets-server'
import UirStatsDashboard from './UirStatsDashboard'
import { UIR_SECTIONS } from '@/lib/uir/sections'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'

export const dynamic = 'force-dynamic'

type SearchParams = Record<string, string | string[] | undefined>

function toSearchParams(sp: SearchParams): URLSearchParams {
  const out = new URLSearchParams()
  for (const [k, v] of Object.entries(sp)) {
    if (typeof v === 'string') out.set(k, v)
    else if (Array.isArray(v) && v.length) out.set(k, v[0])
  }
  return out
}

export default async function UirStatsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  await requireSectionViewPage('reports-admin')
  const access = await requireSaOrAdminPage()

  const sp = toSearchParams(await searchParams)
  const supabase = await createClient()
  const today = getRequestTodayPHT()
  const scope = resolveUirStatsScope(access)
  // allStart: the All chip's start, read with the viewer's own client under the same scope as the RPC. Null on a failed read: no chip.
  const [options, targets, aiRatesHint, allStart] = await Promise.all([
    loadUirStatsOptions(supabase, access),
    loadUirStatsTargets(supabase),
    uirAiRatesHint(),
    loadUirEarliestDate(supabase, scope, today),
  ])

  // A preset id in ?preset= expands to its params (client name → id) and redirects to the plain URL.
  const presetId = sp.get('preset')
  if (presetId) {
    const preset = PRESETS.find((p) => p.id === presetId)
    if (preset) {
      const merged = presetParams(preset, today, options.clients)
      redirect(`/dashboard/reports/securityassistant/uir/stats?${serializeUirStatsParams(merged, today).toString()}`)
    }
  }

  const params = parseUirStatsParams(sp, getRequestTodayPHT())
  // Reviewer names are admin-only (spec §6). Set here, from the resolved role —
  // never parsed from the URL, or an SA could ask for them by typing it.
  const rpcOpts = { includeReviewers: access.isAdmin }

  // Statistics is one cross-client explorer, reachable from either client's UIR
  // tab bar. Point the tab bar back at whichever section the Client filter is
  // currently on, so Queue / Approved / Compliance lead where the user came
  // from rather than always to McDonald's.
  const selectedClientName = params.client
    ? (options.clients.find((c) => c.id === params.client)?.name ?? null)
    : null
  const tabSection = Object.values(UIR_SECTIONS).find((s) => s.clientName === selectedClientName)
    ?? UIR_SECTIONS.mcdonalds
  // TIER 1 — the shell. Everything that is mounted whatever the viewer has open and
  // wherever they have scrolled: the header count, the filter bar's status counts, and
  // every collapsed section's headline. ~187 ms against ~1,300 ms for all 33 keys, so
  // this is what first paint now waits for. It needs no compare window: nothing in it
  // is measured against the previous period.
  const current = await fetchUirStatsKeys(supabase, toRpcInput(params, scope, { ...rpcOpts, keys: UIR_SHELL_KEYS }))

  // TIER 2 — started here, on the same server render, and NOT awaited. The summary card,
  // Notable changes, the guard-day figures and the first section fill in when it lands.
  // Deliberately not wrapped in <Suspense> + use(): that suspends the whole dashboard,
  // which would hand back the shell tier's entire win. The client folds it into the
  // tiered store when it resolves and shows each waiting card's own skeleton meanwhile.
  //
  // It must never reject: nothing awaits it on the server, so a rejection would surface
  // as an unhandled promise rather than as a message on the card that is waiting for it.
  const deferred = Promise.all([
    fetchUirStatsKeys(supabase, toRpcInput(params, scope, { ...rpcOpts, keys: UIR_ABOVE_FOLD_KEYS })),
    // A previous window that ends before the earliest UIR is empty by construction (an All range): not fetched,
    // and the dashboard shows no comparison for it either (compareHasNoPriorData).
    params.cmp && !compareHasNoPriorData(params.from, allStart)
      ? fetchUirStatsKeys(supabase, toRpcInput({ ...params, ...previousWindow(params.from, params.to) }, scope, { ...rpcOpts, keys: UIR_COMPARE_KEYS }))
      : Promise.resolve(null),
  ]).then(
    ([c, p]) => ({ current: c, previous: p }),
    (e: unknown) => ({ error: e instanceof Error ? e.message : 'Could not load the rest of the page.' }),
  )

  return (
    <>
      <UirTabBar isAdmin={access.isAdmin} section={tabSection} clientId={params.client ?? null} />
      <UirStatsDashboard
        shell={current}
        deferred={deferred}
        initialSearch={sp.toString()}
        options={options}
        targets={targets}
        isAdmin={access.isAdmin}
        selfSaId={access.employeeId}
        today={today}
        allStart={allStart}
        aiRatesHint={aiRatesHint}
      />
    </>
  )
}
