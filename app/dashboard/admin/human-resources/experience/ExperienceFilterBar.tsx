// app/dashboard/admin/human-resources/experience/ExperienceFilterBar.tsx
'use client'
import { useRouter, useSearchParams, usePathname } from 'next/navigation'
import { useTransition } from 'react'
import { Button } from '@/components/ui/button'
import SearchableSelect from '@/components/SearchableSelect'
import { cn } from '@/lib/utils'
// `TAP_LG`, not `TAP_MD`: this page's layout switches at `lg` — the KPI strips
// go `grid-cols-2 → lg:grid-cols-6` and the chart grid `grid-cols-1 →
// lg:grid-cols-2`. Between `md` and `lg` the page is still one chart per row,
// i.e. still the narrow layout a thumb is used on. See lib/ui/tap-target.ts.
import { TAP_LG } from '@/lib/ui/tap-target'
import type { ExperienceScope } from '@/lib/experience/types'

const PRESETS = [
  { key: '7d', label: '7 days' },
  { key: '14d', label: '14 days' },
  { key: '30d', label: '30 days' },
] as const

export function ExperienceFilterBar({
  detachmentOptions, currentDetachment, currentScope, currentPreset, currentFrom, currentTo, currentGroup,
  currentClient, clientOptions,
}: {
  detachmentOptions: { id: string; name: string }[]
  currentDetachment: string | null
  currentScope: ExperienceScope
  currentPreset: string
  currentFrom: string | null
  currentTo: string | null
  currentGroup: 'det' | 'client'
  currentClient: string | null
  clientOptions: { id: string; name: string }[]
}) {
  const router = useRouter()
  const pathname = usePathname()
  const params = useSearchParams()
  const [isPending, startTransition] = useTransition()

  function pushUrl(mut: (sp: URLSearchParams) => void) {
    const next = new URLSearchParams(params?.toString() ?? '')
    mut(next)
    next.delete('gained_page')
    next.delete('lost_page')
    startTransition(() => router.replace(`${pathname}?${next.toString()}`))
  }

  const applyPreset = (key: string) =>
    pushUrl(sp => { sp.set('preset', key); sp.delete('from'); sp.delete('to') })
  const commitRange = (from: string, to: string) =>
    pushUrl(sp => { if (from && to) { sp.set('from', from); sp.set('to', to); sp.delete('preset') } })
  const setScope = (scope: ExperienceScope) => pushUrl(sp => sp.set('scope', scope))
  const setDetachment = (id: string) =>
    pushUrl(sp => {
      sp.delete('client') // det and client are mutually exclusive
      id === '__all__' ? sp.delete('detachment') : sp.set('detachment', id)
    })
  const setClient = (id: string) =>
    pushUrl(sp => {
      sp.delete('detachment') // det and client are mutually exclusive
      id === '__all__' ? sp.delete('client') : sp.set('client', id)
    })
  const setGroup = (g: 'det' | 'client') =>
    pushUrl(sp => {
      // Switching modes hides the other unit select — clear its filter so the
      // page is never scoped by an invisible param.
      if (g === 'client') { sp.set('group', 'client'); sp.delete('detachment') }
      else { sp.delete('group'); sp.delete('client') }
    })

  return (
    // Below `sm` every group is its own full-width row. It used to be one
    // `flex-wrap` row at every width, which does NOT fit a phone: the two date
    // inputs plus Apply are ~426px of unshrinkable content, so at 390px they
    // pushed the document to 470px and the browser zoomed the WHOLE page out
    // to fit — every chart, axis label and tile on the page rendered ~17%
    // smaller, and Apply sat off-screen entirely. `min-w-0` on each group is
    // what lets the flex row actually shrink from `sm` up.
    <div className={cn(
      'flex flex-col gap-3 rounded-lg border bg-white p-3 sm:flex-row sm:flex-wrap sm:items-end',
      isPending && 'opacity-60',
    )}>
      {/* Unit filter — mode-dependent: client select in client-grouping mode,
          detachment select otherwise (the two are mutually exclusive params).
          SearchableSelect: 600+ options need type-ahead, not a scroll */}
      {currentGroup === 'client' ? (
        <div className="min-w-0 space-y-1">
          <label className="text-xs font-medium text-gray-500">Client</label>
          <SearchableSelect
            value={currentClient ?? '__all__'}
            onChange={setClient}
            options={[
              { value: '__all__', label: 'All clients' },
              ...clientOptions.map(c => ({ value: c.id, label: c.name })),
            ]}
            ariaLabel="Filter by client"
            buttonClassName="w-full sm:w-56"
          />
        </div>
      ) : (
        <div className="min-w-0 space-y-1">
          <label className="text-xs font-medium text-gray-500">Detachment</label>
          <SearchableSelect
            value={currentDetachment ?? '__all__'}
            onChange={setDetachment}
            options={[
              { value: '__all__', label: 'All detachments' },
              ...detachmentOptions.map(d => ({ value: d.id, label: d.name })),
            ]}
            ariaLabel="Filter by detachment"
            buttonClassName="w-full sm:w-56"
          />
        </div>
      )}

      {/* Scope toggle. `flex-1` on each half so the pair fills the phone row
          instead of leaving a ragged edge; `basis-0` keeps the two halves
          equal even though their labels differ in length. */}
      <div className="min-w-0 space-y-1">
        <label className="text-xs font-medium text-gray-500">Scope</label>
        <div className="flex rounded-md border overflow-hidden">
          <button type="button" onClick={() => setScope('ew')} aria-pressed={currentScope === 'ew'}
            className={cn(
              'flex-1 basis-0 px-3 py-1.5 text-sm sm:flex-none sm:basis-auto', TAP_LG,
              currentScope === 'ew' ? 'bg-gray-900 text-white' : 'bg-white',
            )}>
            Within Eagle Watch
          </button>
          <button type="button" onClick={() => setScope('all')} aria-pressed={currentScope === 'all'}
            className={cn(
              'flex-1 basis-0 border-l px-3 py-1.5 text-sm sm:flex-none sm:basis-auto', TAP_LG,
              currentScope === 'all' ? 'bg-gray-900 text-white' : 'bg-white',
            )}>
            Include outside
          </button>
        </div>
      </div>

      {/* Leaderboard grouping */}
      <div className="min-w-0 space-y-1">
        <label className="text-xs font-medium text-gray-500">Leaderboards by</label>
        <div className="flex rounded-md border overflow-hidden">
          <button type="button" onClick={() => setGroup('det')} aria-pressed={currentGroup === 'det'}
            className={cn(
              'flex-1 basis-0 px-3 py-1.5 text-sm sm:flex-none sm:basis-auto', TAP_LG,
              currentGroup === 'det' ? 'bg-gray-900 text-white' : 'bg-white',
            )}>
            Detachment
          </button>
          <button type="button" onClick={() => setGroup('client')} aria-pressed={currentGroup === 'client'}
            className={cn(
              'flex-1 basis-0 border-l px-3 py-1.5 text-sm sm:flex-none sm:basis-auto', TAP_LG,
              currentGroup === 'client' ? 'bg-gray-900 text-white' : 'bg-white',
            )}>
            Client
          </button>
        </div>
      </div>

      {/* Period presets */}
      <div className="min-w-0 space-y-1">
        <label className="text-xs font-medium text-gray-500">Period</label>
        <div className="flex gap-1">
          {PRESETS.map(p => (
            <Button key={p.key} type="button" size="sm"
              variant={currentPreset === p.key ? 'default' : 'outline'}
              className={cn('flex-1 basis-0 sm:flex-none sm:basis-auto', TAP_LG)}
              onClick={() => applyPreset(p.key)}>
              {p.label}
            </Button>
          ))}
        </div>
      </div>

      {/* Custom range — ringed when it is the active period filter.
          `min-w-0 flex-1` on the two date inputs is load-bearing: a native
          `<input type="date">` has an intrinsic min-content width wider than
          half a phone screen, and without it the row refuses to shrink and
          carries Apply off the edge of the viewport. */}
      <div className="min-w-0 space-y-1">
        <label className="text-xs font-medium text-gray-500">Custom range</label>
        <div className="flex items-center gap-1">
          <input type="date" defaultValue={currentFrom ?? ''} id="exp-from"
            className={cn('min-w-0 flex-1 rounded border px-2 py-1 text-base sm:flex-none md:text-sm', TAP_LG,
              currentPreset === 'custom' && 'border-indigo-400 ring-1 ring-indigo-400')} />
          <span className="shrink-0 text-gray-400">→</span>
          <input type="date" defaultValue={currentTo ?? ''} id="exp-to"
            className={cn('min-w-0 flex-1 rounded border px-2 py-1 text-base sm:flex-none md:text-sm', TAP_LG,
              currentPreset === 'custom' && 'border-indigo-400 ring-1 ring-indigo-400')} />
          <Button type="button" size="sm" variant="outline"
            className={cn('shrink-0', TAP_LG)}
            onClick={() => {
              const from = (document.getElementById('exp-from') as HTMLInputElement)?.value
              const to = (document.getElementById('exp-to') as HTMLInputElement)?.value
              commitRange(from, to)
            }}>
            Apply
          </Button>
        </div>
      </div>

      {/* Exports. `sm:ml-auto`, not a bare `ml-auto` — in the phone column
          layout `ml-auto` would shove the PDF button to the right edge under
          a left-aligned label. */}
      <div className="min-w-0 space-y-1 sm:ml-auto">
        <label className="text-xs font-medium text-gray-500">Export</label>
        <div className="flex gap-1">
          <a
            href={`/dashboard/admin/human-resources/experience/export-pdf?${params?.toString() ?? ''}`}
            target="_blank" rel="noopener"
            className={cn(
              'inline-flex items-center justify-center gap-1 rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50',
              'w-full sm:w-auto', TAP_LG,
            )}
          >
            PDF
          </a>
        </div>
      </div>
    </div>
  )
}
