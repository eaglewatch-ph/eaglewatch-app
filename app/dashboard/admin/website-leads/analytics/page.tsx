// app/dashboard/admin/website-leads/analytics/page.tsx
import { Suspense } from 'react'
import Link from 'next/link'
import { getWebsiteFunnels } from '@/lib/dashboard/website-funnel/load'
import { HealthLineChart, type HealthLineChartRow, type LineSeries } from '@/components/dashboard/charts/HealthLineChart'
import { fmtPct, fmtDays, type FunnelSummary } from '@/lib/dashboard/website-funnel/types'
import { WindowSelector } from './WindowSelector'

export const metadata = { title: 'Website Leads — Analytics' }


export const dynamic = 'force-dynamic'

function parseWindow(v: string | undefined): number | null {
  if (!v || v === 'all') return null
  const n = parseInt(v, 10)
  return Number.isFinite(n) ? n : null
}

function weekLabel(iso: string): string {
  return new Date(iso).toLocaleDateString('en-US', { timeZone: 'Asia/Manila', month: '2-digit', day: '2-digit' })
}

function FunnelSection({ summary, targetBase, targetLabel }: { summary: FunnelSummary; targetBase: string; targetLabel: string }) {
  const trendRows: HealthLineChartRow[] = summary.throughput.map((b) => ({ week: weekLabel(b.weekStartIso), created: b.created, won: b.won }))
  const trendSeries: LineSeries[] = [
    { dataKey: 'created', label: 'Created', color: 'hsl(var(--chart-1))' },
    { dataKey: 'won', label: summary.kind === 'sales' ? 'Won' : 'Hired', color: 'hsl(var(--chart-4))' },
  ]
  return (
    <section className="bg-white border border-gray-200 rounded-2xl shadow-sm p-4 mb-5">
      <h2 className="text-base font-semibold text-slate-900 mb-1">{summary.kind === 'sales' ? 'Sales funnel (inquiries)' : 'Recruitment funnel (applications)'}</h2>
      <p className="text-xs text-gray-500 mb-3">{fmtPct(summary.overallConversionPct)} overall · {summary.total} leads · {summary.wonTotal} {summary.kind === 'sales' ? 'won' : 'hired'} · {summary.lostTotal} {summary.kind === 'sales' ? 'lost' : 'rejected'} · {summary.openTotal} open{summary.decidedTotal > 0 && <> · <span className="font-semibold text-gray-700">{fmtPct(summary.winRatePct)}</span> win-rate of {summary.decidedTotal} decided</>}</p>

      <table className="w-full text-sm border-collapse mb-4">
        <thead><tr className="text-[11px] uppercase tracking-wide text-gray-500 text-left">
          <th className="py-1.5 px-2 border-b">Stage</th><th className="py-1.5 px-2 border-b text-right">Reach</th>
          <th className="py-1.5 px-2 border-b text-right">Conv%</th><th className="py-1.5 px-2 border-b text-right">Median dwell</th>
          <th className="py-1.5 px-2 border-b text-right">Open</th>
        </tr></thead>
        <tbody>
          {summary.stages.map((s) => (
            <tr key={s.stage}>
              <td className="py-1.5 px-2 border-b">{s.label}</td>
              <td className="py-1.5 px-2 border-b text-right">{s.reach}</td>
              <td className="py-1.5 px-2 border-b text-right">{fmtPct(s.conversionPct)}</td>
              <td className="py-1.5 px-2 border-b text-right">{fmtDays(s.medianDwellDays)} {s.dwellSampleSize > 0 && <span className="text-gray-400 text-xs">n={s.dwellSampleSize}</span>}</td>
              <td className="py-1.5 px-2 border-b text-right">{s.openNow}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="grid md:grid-cols-2 gap-4">
        <div>
          <h3 className="text-[11px] uppercase tracking-wide text-gray-500 mb-1">Throughput &amp; wins (weekly)</h3>
          {trendRows.length >= 2
            ? <HealthLineChart rows={trendRows} xKey="week" series={trendSeries} height={140} />
            : <p className="text-xs text-gray-400">Not enough history yet.</p>}
        </div>
        <div>
          <h3 className="text-[11px] uppercase tracking-wide text-gray-500 mb-1">Source attribution</h3>
          <table className="w-full text-sm border-collapse">
            <thead><tr className="text-[11px] uppercase tracking-wide text-gray-500 text-left">
              <th className="py-1.5 px-2 border-b">Source</th><th className="py-1.5 px-2 border-b text-right">Total</th>
              <th className="py-1.5 px-2 border-b text-right">{summary.kind === 'sales' ? 'Won' : 'Hired'}</th><th className="py-1.5 px-2 border-b text-right">Conv%</th>
            </tr></thead>
            <tbody>
              {summary.sources.slice(0, 8).map((s) => (
                <tr key={s.source}><td className="py-1.5 px-2 border-b">{s.source}</td><td className="py-1.5 px-2 border-b text-right">{s.total}</td><td className="py-1.5 px-2 border-b text-right">{s.won}</td><td className="py-1.5 px-2 border-b text-right">{fmtPct(s.conversionPct)}</td></tr>
              ))}
              {summary.sources.length === 0 && <tr><td colSpan={4} className="py-2 px-2 text-gray-400 text-xs">No leads yet.</td></tr>}
            </tbody>
          </table>
        </div>
      </div>

      <div className="mt-4 bg-slate-50 border border-gray-200 rounded-xl p-3">
        <h3 className="text-sm font-semibold text-slate-900 mb-1">Closed-loop outcomes</h3>
        <p className="text-[13px] mb-2">
          <b>{summary.wonTotal} {summary.kind === 'sales' ? 'won' : 'hired'}</b> · <b className="text-green-700">{summary.loopClosedCount} {targetLabel}</b>
          {summary.loopOpenCount > 0 && <> · <span className="text-amber-700 font-semibold"><span aria-hidden="true">⚠ </span>{summary.loopOpenCount} not yet</span></>}
          {summary.kind === 'sales' && <> &nbsp;|&nbsp; {summary.proposalsSentCount} proposals sent · {summary.surveysScheduledCount} surveys scheduled</>}
          {summary.kind === 'recruitment' && <> &nbsp;|&nbsp; {summary.offersAcceptedCount} offers accepted · {summary.withDocumentsCount} with documents</>}
        </p>
        <ul className="list-disc pl-5 text-[13px] space-y-0.5">
          {summary.loopRefs.slice(0, 8).map((r) => (
            // tap-ok: inline prose link mid-sentence ("{leadName} → {targetName}")
            <li key={r.leadId}>{r.leadName} → <Link className="text-blue-600 hover:underline" href={`${targetBase}${r.targetId}`}>{r.targetName ?? r.targetId}</Link></li>
          ))}
        </ul>
        {summary.loopRefs.length > 8 && (
          <p className="mt-1 text-xs text-gray-500">+{summary.loopRefs.length - 8} more</p>
        )}
        {/* tap-ok: inline prose link mid-sentence, followed by "(Activity · Coverage tab)" */}
        <p className="mt-2 text-xs"><Link className="text-blue-600 hover:underline" href="/dashboard/admin/activity">See the event stream →</Link> (Activity · Coverage tab)</p>
      </div>
    </section>
  )
}

export default async function Page({ searchParams }: { searchParams?: Promise<{ window?: string }> }) {
  const sp = await searchParams
  const windowDays = parseWindow(sp?.window)
  const { sales, recruitment } = await getWebsiteFunnels(windowDays)
  return (
    <div className="p-4 md:p-6 max-w-5xl mx-auto">
      <div className="flex items-center justify-between flex-wrap gap-3 mb-4">
        <div>
          <h1 className="text-xl font-bold text-slate-900">Lead-funnel analytics</h1>
          <p className="text-sm text-gray-500">Website inquiry &amp; application pipelines — conversion, dwell, sources, and closed-loop outcomes.</p>
        </div>
        <Suspense fallback={<div className="h-7 w-40 animate-pulse rounded-lg bg-gray-100" />}>
          <WindowSelector />
        </Suspense>
      </div>
      <FunnelSection summary={sales} targetBase="/dashboard/admin/clients/detachments/" targetLabel="became detachments" />
      <FunnelSection summary={recruitment} targetBase="/dashboard/admin/human-resources/employees/" targetLabel="added as employees" />
    </div>
  )
}
