'use client'
import { useEffect, useMemo, useRef, useState, useTransition } from 'react'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { serializeUirStatsParams, type UirStatsParams } from '@/lib/uir-stats/params'
import { fmtHours, fmtInt } from '@/lib/uir-stats/format'
import { COMPARE_METRICS, compareValues, bestWorst, type CompareKey } from '@/lib/uir-stats/where-when'
import type { UirStatsResult } from '@/lib/uir-stats/types'
import type { UirStatsOptions } from '@/lib/uir-stats/options'
import { getUirStatsAction } from '@/app/dashboard/reports/securityassistant/uir/stats/actions'
import { UIR_COMPARE_COLUMN_KEYS } from '@/lib/uir-stats/keys'
import { activeFilterChips } from './FilterChips'
import { ChartCard, type ChartTable } from '@/components/stats/ChartCard'
import { whenStreamSettled } from '@/lib/ui/stream-settled'

export type Pick = { kind: 'det' | 'sa' | 'pc'; id: string; label: string }

/**
 * The narrowed request for ONE picked column: the page's filters, with this column's own
 * dimension SET to the pick.
 *
 * `.set()`, never `` `${search}&${kind}=${id}` `` — appending is what shipped, and when
 * the page already carried a filter on that same dimension it produced `sa=A&sa=B`.
 * parseUirStatsParams reads `sp.get('sa')`, which returns the FIRST value, so the column
 * headed "Ben" showed Ana's numbers. Nothing errored and the benchmark column still
 * looked right; it only ever misreported while that dimension was already filtered.
 */
export function compareColumnSearch(search: string, pick: Pick): string {
  const sp = new URLSearchParams(search)
  sp.set(pick.kind, pick.id)
  return sp.toString()
}

type Column = { pick: Pick; values: Record<CompareKey, number | null> | null }
const MAX = 4

function fmtValue(kind: 'ratio' | 'pct' | 'count' | 'hours', v: number | null): string {
  if (v === null) return '—'
  if (kind === 'pct') return `${(v * 100).toFixed(1)} %`
  if (kind === 'hours') return fmtHours(v)
  if (kind === 'count') return fmtInt(v)
  return v.toFixed(2)
}

type Props = { result: UirStatsResult; params: UirStatsParams; options: UirStatsOptions; today: string; showTable: boolean; onToggleTable: (id: string) => void; onViewAll?: (id: string) => void }

export function CompareTable({ result, params, options, today, showTable, onToggleTable, onViewAll }: Props) {
  const [picks, setPicks] = useState<Pick[]>([])
  const [cols, setCols] = useState<Column[]>([])
  const [open, setOpen] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()
  // True only while a load is parked behind the stream (dims the table like a pending load).
  const [waiting, setWaiting] = useState(false)
  const loadKey = useRef('')

  // The benchmark column is `compareValues(result)` — the PAGE result, which carries
  // every active filter. "All clients" / "All McDonald's" is therefore only true while
  // nothing but the client narrows the view; with an area, an SA, a risk code or a
  // status chip set, the column IS the filtered view and the heading denied it.
  // The date window and the date basis are excluded on purpose: the picked columns
  // share them, so they are the comparison's common ground, not a narrowing this
  // column applies and its label hides.
  const narrowedBeyondClient = activeFilterChips(params, options, today)
    .some((c) => c.key !== 'client' && c.key !== 'range' && c.key !== 'basis')
  const benchmarkLabel = narrowedBeyondClient
    ? 'Current view'
    : params.client ? `All ${options.clients.find((c) => c.id === params.client)?.name ?? 'client'}` : 'All clients'
  const benchmark = useMemo(() => compareValues(result), [result])
  const search = useMemo(() => serializeUirStatsParams({ ...params, tbl: [] }, today).toString(), [params, today])

  // Re-fetch the picked columns whenever the picks or the page filters change.
  useEffect(() => {
    const key = `${search}::${picks.map((p) => `${p.kind}=${p.id}`).join(',')}`
    loadKey.current = key
    if (picks.length === 0) { setCols([]); setWaiting(false); return }
    setError(null)
    // Picks can arrive from the URL on page load: not before the page has
    // finished streaming in (lib/ui/stream-settled.ts). The wait is OUTSIDE the
    // transition: an async transition held open keeps every other router update
    // on the page entangled behind it.
    setWaiting(true)
    void whenStreamSettled().then(() => {
      if (loadKey.current !== key) return
      setWaiting(false)
      startTransition(async () => {
        // Only what compareValues reads: a picked column used to cost a full uir_stats.
        const res = await Promise.all(picks.map((p) => getUirStatsAction(compareColumnSearch(search, p), UIR_COMPARE_COLUMN_KEYS)))
        if (loadKey.current !== key) return
        const bad = res.find((r) => 'error' in r)
        if (bad && 'error' in bad) return setError(bad.error)
        setCols(picks.map((p, i) => { const r = res[i]; return { pick: p, values: 'error' in r ? null : compareValues(r.data.current as UirStatsResult) } }))
      })
    })
  }, [picks, search])

  const candidates = useMemo(() => ({
    sites: result.sites.filter((s) => s.detachment_id).map((s) => ({ kind: 'det' as const, id: s.detachment_id as string, label: s.site })),
    sas: options.sas.map((s) => ({ kind: 'sa' as const, id: s.id, label: s.name })),
    pcs: options.pcs.map((p) => ({ kind: 'pc' as const, id: p, label: p })),
  }), [result, options])
  const toggle = (p: Pick) => setPicks((cur) => cur.some((x) => x.kind === p.kind && x.id === p.id) ? cur.filter((x) => !(x.kind === p.kind && x.id === p.id)) : cur.length >= MAX ? cur : [...cur, p])
  const picked = (p: Pick) => picks.some((x) => x.kind === p.kind && x.id === p.id)

  const table: ChartTable = { columns: ['Metric', ...cols.map((c) => c.pick.label), benchmarkLabel], rows: COMPARE_METRICS.map((m) => [m.label, ...cols.map((c) => fmtValue(m.kind, c.values?.[m.key] ?? null)), fmtValue(m.kind, benchmark[m.key])]) }
  const state = result.kpis.total ? 'ready' : 'empty'
  return (
    <ChartCard id="compare" title="Compare sites" tag="client" table={cols.length ? table : undefined} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={state}
      summary={cols.length ? `Comparing ${cols.map((c) => c.pick.label).join(', ')} against ${benchmarkLabel}.` : 'Pick two to four sites, SAs or PCs to compare.'}
      actions={
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <button type="button" className={cn(TAP_MD, 'rounded-md border px-2 text-xs font-medium')} aria-expanded={open}>{picks.length ? `Change selection (${picks.length}/${MAX})` : 'Pick 2–4 to compare'}</button>
          </PopoverTrigger>
          <PopoverContent className="w-[320px] p-0" align="end">
            <Command>
              <CommandInput placeholder="Search sites, SAs, PCs…" />
              <CommandList>
                <CommandEmpty>Nothing matches.</CommandEmpty>
                {([['Sites', candidates.sites], ['Security Assistants', candidates.sas], ['McDonald’s PCs', candidates.pcs]] as const).map(([heading, list]) => list.length > 0 && (
                  <CommandGroup key={heading} heading={heading}>
                    {list.map((p) => (
                      <CommandItem key={`${p.kind}-${p.id}`} value={`${heading} ${p.label}`} onSelect={() => toggle(p)} disabled={!picked(p) && picks.length >= MAX} className={TAP_MD}>
                        <span className={cn('mr-2 inline-block h-3.5 w-3.5 rounded-sm border', picked(p) ? 'border-blue-600 bg-blue-600' : 'border-gray-300')} aria-hidden="true" />
                        <span className="truncate">{p.label}</span>
                      </CommandItem>
                    ))}
                  </CommandGroup>
                ))}
              </CommandList>
            </Command>
          </PopoverContent>
        </Popover>
      }>
      {error && <p role="alert" className="rounded-md bg-rose-50 p-2 text-xs text-rose-800">{error}</p>}
      {picks.length < 2 && !cols.length && <p className="py-4 text-center text-sm text-gray-500">Pick two to four sites, SAs or PCs. Every figure is normalised per guard-day so a 6-guard store and a 2-guard store compare fairly.</p>}
      {cols.length > 0 && (
        <div className="-mx-1 overflow-x-auto">
          <table className="w-full text-[13px]">
            <thead><tr className="text-[11px] font-semibold uppercase tracking-wide text-gray-500">
              <th className="px-2 py-1.5 text-left">Metric</th>
              {cols.map((c) => <th key={`${c.pick.kind}-${c.pick.id}`} className="px-2 py-1.5 text-right">{c.pick.label}</th>)}
              <th className="px-2 py-1.5 text-right text-gray-400">{benchmarkLabel}</th>
            </tr></thead>
            <tbody className={isPending || waiting ? 'opacity-60' : ''}>
              {COMPARE_METRICS.map((m) => {
                const vals = cols.map((c) => c.values?.[m.key] ?? null)
                const { best, worst } = bestWorst(vals, m.better)
                return (
                  <tr key={m.key} className="border-t border-gray-100">
                    <td className="px-2 py-1.5 text-gray-700">{m.label}</td>
                    {vals.map((v, i) => <td key={i} className={cn('px-2 py-1.5 text-right font-semibold tabular-nums', i === best && 'text-emerald-700', i === worst && 'text-rose-700')}>{fmtValue(m.kind, v)}</td>)}
                    <td className="px-2 py-1.5 text-right tabular-nums text-gray-500">{fmtValue(m.kind, benchmark[m.key])}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
      {cols.length > 0 && <p className="text-xs text-gray-500">Green = best of the picks, red = worst (store-side findings are neither). The last column is the benchmark: {narrowedBeyondClient ? 'everything the page filters currently select, not a client-wide or org-wide average' : params.client ? 'the client average' : 'all clients'}.</p>}
    </ChartCard>
  )
}
