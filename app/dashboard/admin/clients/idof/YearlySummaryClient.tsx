'use client'
import { useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { buildYearlySummary, type YearlyInput } from '@/lib/idof/yearly-summary'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'

export function YearlySummaryClient({
  year,
  years,
  includeTemporary,
  entries,
}: {
  year: number
  years: number[]
  includeTemporary: boolean
  entries: YearlyInput[]
}) {
  const router = useRouter()
  const [temp, setTemp] = useState(includeTemporary)
  const summary = useMemo(() => buildYearlySummary(entries, { year, includeTemporary: temp }), [entries, year, temp])

  const exportHref = `/dashboard/admin/clients/idof/export?view=yearly&year=${year}${temp ? '&temp=1' : ''}`

  function pickYear(y: string) {
    router.push(`/dashboard/admin/clients/idof/yearly?year=${y}${temp ? '&temp=1' : ''}`)
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <select aria-label="Select year" value={year} onChange={(e) => pickYear(e.target.value)} className={cn(TAP_SELECT_MD, 'border border-gray-300 rounded-lg px-3 py-1.5 text-base md:text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500')}>
          {(years.length ? years : [year]).map((y) => <option key={y} value={y}>{y}</option>)}
        </select>
        <label className={cn(TAP_MD, 'flex items-center gap-1.5 text-sm')}>
          {/* tap-ok: native checkbox — the wrapping <label> above is the 44px-tall row and forwards the tap */}
          <input type="checkbox" checked={temp} onChange={(e) => setTemp(e.target.checked)} /> Include temporary
        </label>
        <a href={exportHref} className={cn(TAP_MD, 'inline-flex items-center text-sm rounded-lg border border-gray-300 px-3 py-1.5 hover:bg-gray-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500')}>Export CSV</a>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <div className="rounded-xl border bg-white p-4"><div className="text-xs text-gray-500">Increases</div><div className="text-2xl font-semibold text-green-700 tabular-nums">+{summary.totalIncrease}</div></div>
        <div className="rounded-xl border bg-white p-4"><div className="text-xs text-gray-500">Decreases</div><div className="text-2xl font-semibold text-red-700 tabular-nums">−{summary.totalDecrease}</div></div>
        <div className="rounded-xl border bg-white p-4"><div className="text-xs text-gray-500">Net change</div><div className={`text-2xl font-semibold tabular-nums ${summary.netChange < 0 ? 'text-red-700' : 'text-green-700'}`}>{summary.netChange >= 0 ? '+' : ''}{summary.netChange}</div></div>
        <div className="rounded-xl border bg-white p-4"><div className="text-xs text-gray-500">Entries</div><div className="text-2xl font-semibold tabular-nums">{summary.increases.length + summary.decreases.length}</div></div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <YearList title={`Increases (${summary.increases.length})`} tone="green" rows={summary.increases} sign="+" />
        <YearList title={`Decreases (${summary.decreases.length})`} tone="red" rows={summary.decreases} sign="−" />
      </div>

      {summary.running.length > 0 && (
        <div className="rounded-xl border bg-white overflow-hidden">
          <div className="px-3 py-2 border-b text-sm font-medium">Running total ({summary.year})</div>
          <div className="max-h-[24rem] overflow-y-auto">
            <table className="w-full text-sm">
              <thead className="bg-gray-50 text-gray-500 text-xs sticky top-0"><tr>
                <th scope="col" className="text-left px-3 py-2">Date</th>
                <th scope="col" className="text-left px-3 py-2">Site</th>
                <th scope="col" className="text-right px-3 py-2">Change</th>
                <th scope="col" className="text-right px-3 py-2">Running</th>
              </tr></thead>
              <tbody>
                {summary.running.map((p) => (
                  <tr key={p.entryId} className="border-t border-gray-100">
                    <td className="px-3 py-2 tabular-nums text-gray-500">{p.date}</td>
                    <td className="px-3 py-2">{p.site}</td>
                    <td className={`px-3 py-2 text-right tabular-nums ${p.delta < 0 ? 'text-red-700' : 'text-green-700'}`}>{p.delta >= 0 ? '+' : ''}{p.delta}</td>
                    <td className={`px-3 py-2 text-right tabular-nums font-medium ${p.cumulative < 0 ? 'text-red-700' : 'text-green-700'}`}>{p.cumulative >= 0 ? '+' : ''}{p.cumulative}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {summary.byClient.length > 0 && (
        <div className="rounded-xl border bg-white overflow-hidden">
          <div className="px-3 py-2 border-b text-sm font-medium">Per-client net change</div>
          <table className="w-full text-sm">
            <thead className="bg-gray-50 text-gray-500 text-xs"><tr><th scope="col" className="text-left px-3 py-2">Client</th><th scope="col" className="text-right px-3 py-2">+</th><th scope="col" className="text-right px-3 py-2">−</th><th scope="col" className="text-right px-3 py-2">Net</th></tr></thead>
            <tbody>
              {summary.byClient.map((c) => (
                <tr key={c.client} className="border-t border-gray-100">
                  <td className="px-3 py-2">{c.client}</td>
                  <td className="px-3 py-2 text-right text-green-700 tabular-nums">+{c.increases}</td>
                  <td className="px-3 py-2 text-right text-red-700 tabular-nums">−{c.decreases}</td>
                  <td className={`px-3 py-2 text-right tabular-nums font-medium ${c.net < 0 ? 'text-red-700' : 'text-green-700'}`}>{c.net >= 0 ? '+' : ''}{c.net}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

function YearList({ title, tone, rows, sign }: { title: string; tone: 'green' | 'red'; rows: { entryId: string; site: string; client: string | null; heads: number; date: string; editHref: string }[]; sign: string }) {
  return (
    <div className="rounded-xl border bg-white overflow-hidden">
      <div className={`px-3 py-2 border-b text-sm font-medium ${tone === 'green' ? 'text-green-700' : 'text-red-700'}`}>{title}</div>
      <div className="divide-y divide-gray-100 max-h-[28rem] overflow-y-auto">
        {rows.map((r) => (
          <Link key={r.entryId} href={r.editHref} className={cn(TAP_MD, 'flex items-center justify-between px-3 py-2 hover:bg-gray-50 text-sm')}>
            <span><span className="font-medium">{r.site}</span>{r.client && <span className="text-gray-400"> · {r.client}</span>}</span>
            <span className="flex items-center gap-3"><span className="text-gray-400 tabular-nums text-xs">{r.date}</span><span className={`tabular-nums font-medium ${tone === 'green' ? 'text-green-700' : 'text-red-700'}`}>{sign}{r.heads}</span></span>
          </Link>
        ))}
        {rows.length === 0 && <div className="px-3 py-6 text-center text-gray-400 text-sm">None this year.</div>}
      </div>
    </div>
  )
}
