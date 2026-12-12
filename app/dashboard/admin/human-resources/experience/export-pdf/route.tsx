// app/dashboard/admin/human-resources/experience/export-pdf/route.tsx
import { NextResponse } from 'next/server'
import { renderToBuffer } from '@react-pdf/renderer'
import { redirect } from 'next/navigation'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createAdminClient } from '@/lib/supabase/admin'
import { isPermanentOutStatus } from '@/lib/employee-statuses'
import { todayPHT } from '@/lib/datetime/pht'
import { loadExperienceData } from '@/lib/experience/load'
import { bandCounts } from '@/lib/experience/experience'
import { stockKpis, atRiskYears } from '@/lib/experience/stats'
import { gainedRows, lostRows, flowKpis, trailing12Months } from '@/lib/experience/flow'
import { monthEndDate } from '@/lib/experience/snapshot'
import { stockMonthlyRows, type StockSeriesRow } from '@/lib/experience/stock-series'
import { earlyAttrition } from '@/lib/experience/early-attrition'
import { buildReturnStarts, boomerangKpi } from '@/lib/experience/boomerang'
import { milestones } from '@/lib/experience/selectors'
import { experienceWindow } from '@/lib/experience/window'
import { monthTick } from '@/lib/experience/trend-clip'
import { resolveUnitFilter, resolveUnitIds } from '@/lib/experience/unit-filter'
import type { ExperienceScope } from '@/lib/experience/types'
import { ExperiencePdf, type ExperiencePdfData } from '@/lib/dashboard/export/pdf/ExperiencePdf'
import { pdfErrorResponse } from '@/lib/pdf/error-response'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

async function handleGET(req: Request) {
  const access = await requireAdminSection('human-resources')
  // requireAdminSection also admits a profile with admin_classifications but no admin role; the service-role read below needs the admin tier.
  if (!access.isAdmin) redirect('/dashboard')
  const admin = createAdminClient()
  const sp = new URL(req.url).searchParams

  const scope: ExperienceScope = sp.get('scope') === 'all' ? 'all' : 'ew'

  // Monthly stock block: the whole roster reconstructed at each of the
  // trailing 12 month-ends, in ONE call. Fired in PARALLEL with the main load
  // (it only needs the raw filter ids — resolveUnitIds — not the resolved
  // detachment set that would first require `data.detToClient`), so the block
  // costs the report no extra wall-clock. Same call the page makes.
  const sparkMonths = trailing12Months(todayPHT())
  const { clientFilter: sparkClient, detFilter: sparkDet } = resolveUnitIds({
    client: sp.get('client'), detachment: sp.get('detachment'), group: sp.get('group'),
  })

  const [data, stockSeriesRes] = await Promise.all([
    loadExperienceData(admin),
    (admin as any).rpc('get_experience_stock_series', {
      p_months: sparkMonths.map(m => monthEndDate(m, todayPHT())),
      p_detachment_id: sparkDet,
      p_client_id: sparkClient,
    }),
  ])
  const win = experienceWindow(data.today, { from: sp.get('from'), to: sp.get('to'), preset: sp.get('preset') })
  const { clientFilter, detFilter, inUnit } = resolveUnitFilter(
    { client: sp.get('client'), detachment: sp.get('detachment'), group: sp.get('group') },
    data.detToClient,
  )

  const facts = data.facts.filter(f => inUnit(f.det))
  const activeFacts = facts.filter(f => !isPermanentOutStatus(f.st))
  const name = (id: string) => data.guardMeta.get(id)?.name ?? 'Unknown'
  const code = (id: string) => data.guardMeta.get(id)?.code ?? null
  const det = (id: string | null) => (id ? data.detNames.get(id) ?? 'Unknown' : 'Unassigned')
  const clientName = (id: string) => [...data.detToClient.values()].find(c => c.id === id)?.name ?? null

  const gainedEps = data.gainedEpisodes.filter(e => inUnit(data.factsById.get(e.employee_id)?.det ?? null))
  const lostEps = data.lostEpisodes.filter(e => inUnit(e.detachment_id ?? data.factsById.get(e.employee_id)?.det ?? null))
  const gained = gainedRows(gainedEps, data.factsById, win, scope, data.today, name, code, det)
  // Deliberately ignores the page's `?reason=` drill-down. This PDF is a
  // page-level SUMMARY — its KPIs, bands, milestones and top-10 lists are all
  // computed unfiltered, exactly like the on-screen charts. Narrowing only the
  // lost list would leave the PDF disagreeing with its own KPI block. The
  // reason filter belongs to the Lost table, whose mirror is the CSV export.
  const lost = lostRows(lostEps, data.factsById, win, scope, name, code, det)
  // Early attrition is trailing-12-month everywhere (page.tsx says why), so it
  // needs its own unwindowed pass rather than reusing `lost` above. The
  // episode set is already loaded and capped at 12 months by the loader — this
  // is pure math, no extra query.
  const lost12 = lostRows(lostEps, data.factsById, { start: '0001-01-01', end: data.today }, scope, name, code, det)

  // Degrades to null (the report keeps every other section) rather than
  // failing the whole PDF over one supporting series — the page takes the
  // same posture with the same read.
  if (stockSeriesRes?.error) console.error('[experience] stock-series PDF RPC failed', stockSeriesRes.error)
  const stockSeriesRaw = (stockSeriesRes?.error ? [] : (stockSeriesRes?.data ?? [])) as StockSeriesRow[]
  const stockSeries = stockSeriesRaw.length > 0
    ? stockMonthlyRows(stockSeriesRaw, sparkMonths, todayPHT())
    : null

  const pdfData: ExperiencePdfData = {
    windowLabel: win.label,
    scopeLabel: scope === 'all' ? 'Including outside' : 'Within Eagle Watch',
    detachmentLabel: clientFilter
      ? (clientName(clientFilter) ?? 'Client')
      : detFilter ? det(detFilter) : 'All detachments',
    generatedAt: new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' PHT',
    stock: stockKpis(activeFacts, scope),
    flow: flowKpis(gained, lost),
    atRiskYears: atRiskYears(activeFacts, scope),
    early: earlyAttrition(lost12),
    // Return lookup deliberately UNFILTERED by unit — a leaver who resurfaces
    // at any other site is still a boomerang (page.tsx, same call).
    boomerang: boomerangKpi(lost12, buildReturnStarts(data.gainedEpisodes, data.today), data.today),
    bands: bandCounts(activeFacts, scope),
    gained: gained.slice(0, 10),
    lost: lost.slice(0, 10),
    milestones: milestones(activeFacts, data.today, name, code, det),
    milestoneMonthLabel: monthTick(data.today.slice(0, 7)),
    stockSeries,
    // The reconstruction is Eagle-Watch-only whatever `?scope=` says
    // (employee_prior_employment carries no as-of encoding), so under
    // "Include outside" the monthly block legitimately reads lower than the
    // KPI boxes above it. Printed, because a PDF has no tooltip to explain it.
    stockSeriesEwOnly: scope === 'all',
  }

  const buffer = await renderToBuffer(<ExperiencePdf data={pdfData} />)
  const filename = `guard-experience-${data.today}.pdf`
  return new NextResponse(new Uint8Array(buffer), {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${filename}"`,
      'Cache-Control': 'private, no-store',
    },
  })
}

/** PDF routes open in a new tab via plain <a> — an unhandled throw shows
 *  Next's raw 500. Catch everything except Next control-flow errors
 *  (redirect/notFound re-throw inside pdfErrorResponse). */
export async function GET(...args: Parameters<typeof handleGET>) {
  try {
    return await handleGET(...args)
  } catch (err) {
    return pdfErrorResponse('/dashboard/admin/human-resources/experience/export-pdf', err)
  }
}
