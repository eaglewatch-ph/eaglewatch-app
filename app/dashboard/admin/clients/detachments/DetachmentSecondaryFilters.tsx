'use client'

import { useSearchParams } from 'next/navigation'
import { useUrlParams } from '@/lib/use-url-params'
import SearchableSelect from '@/components/SearchableSelect'
import ClientLogo from '@/components/clients/ClientLogo'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

// Static status options for the band Status control. Module-level so the array
// reference is stable across the frequent URL-param-driven re-renders. "All active"
// is the cleared state (the SearchableSelect placeholder), not an explicit option.
const STATUS_OPTIONS: { value: string; label: string }[] = [
  { value: 'operational', label: 'Operational' },
  { value: 'single_post', label: 'Single-post' },
  { value: 'terminated', label: 'Terminated' },
]

// Main / Sub grouping. "All" is the cleared state (the SearchableSelect placeholder), not an option. Module-level for a
// stable reference across URL-param-driven re-renders.
const RELATION_OPTIONS: { value: string; label: string }[] = [
  { value: 'main', label: 'Main detachments' },
  { value: 'sub', label: 'Sub-detachments' },
]

// Per-preset colour, dimmed when off (resting) and saturated when on (active).
// Each toggle gets a distinct hue so the filter band reads at a glance.
const PRESET_TONES = {
  rose:   { off: 'border-rose-200 bg-rose-50 text-rose-700 hover:bg-rose-100',       on: 'border-rose-500 bg-rose-100 text-rose-800' },
  amber:  { off: 'border-amber-200 bg-amber-50 text-amber-700 hover:bg-amber-100',   on: 'border-amber-500 bg-amber-100 text-amber-800' },
  violet: { off: 'border-violet-200 bg-violet-50 text-violet-700 hover:bg-violet-100', on: 'border-violet-500 bg-violet-100 text-violet-800' },
  yellow: { off: 'border-yellow-300 bg-yellow-50 text-yellow-800 hover:bg-yellow-100',  on: 'border-yellow-500 bg-yellow-200 text-yellow-900' },
} as const

type Props = {
  areas: string[]
  cities: string[]
  clients: { id: string; name: string; logo_url?: string | null }[]
  areaCounts: Record<string, number>
  cityCounts: Record<string, number>
  companyCounts: Record<string, number>
  /** Client Groups (by name) for the Group filter; groupCounts is keyed by group id, plus 'none' for ungrouped sites. */
  groups: { id: string; name: string }[]
  /** false while zero Client Groups exist: the Group control is hidden (unless a client_group URL param is active). */
  hasClientGroups?: boolean
  groupCounts: Record<string, number>
  pinnedCount: number
  showMySites: boolean
}

export default function DetachmentSecondaryFilters({ areas, cities, clients, areaCounts, cityCounts, companyCounts, groups, hasClientGroups = true, groupCounts, pinnedCount, showMySites }: Props) {
  const params = useSearchParams()
  const { writeParams } = useUrlParams()

  const status = params.get('status') ?? ''
  const area = params.get('area') ?? ''
  const city = params.get('city') ?? ''
  const company = params.get('company') ?? ''
  const clientGroup = params.get('client_group') ?? ''
  const mySites = params.get('my_sites') === '1'
  const preset = params.get('preset') ?? ''
  const relation = params.get('relation') ?? ''

  const PRESETS: { key: string; label: string; tone: keyof typeof PRESET_TONES }[] = [
    { key: 'understaffed', label: 'Understaffed today', tone: 'rose' },
    { key: 'dar_off', label: 'DAR not enabled', tone: 'amber' },
    { key: 'no_supervisor', label: 'No supervisor', tone: 'violet' },
    { key: 'drifting', label: 'Drifting', tone: 'yellow' },
    { key: 'no_client_emails', label: 'No client emails', tone: 'amber' },
    { key: 'no_phone', label: 'No site phone', tone: 'amber' },
    { key: 'no_commander', label: 'No commander', tone: 'violet' },
  ]

  function setParam(key: string, value: string | null) {
    writeParams((sp) => {
      if (value) sp.set(key, value)
      else sp.delete(key)
      for (const k of ['operational_page', 'single_post_page', 'terminated_page']) sp.delete(k)
    })
  }

  // Returns a fragment of two siblings rendered into the FilterBar's controls
  // row (which is `flex flex-wrap`): the dropdowns group (grows to fill the row
  // beside the search), then the chips as a `basis-full` row that wraps onto its
  // own full-width line — so the pills start at the bar's LEFT edge (under the
  // Detachment search), not indented under the first dropdown.
  return (
    <>
      {/* Dropdown filters — one wrapping row beside the search. */}
      <div className="flex flex-col gap-3 md:flex-row md:flex-wrap md:items-end md:gap-2 md:flex-1 md:min-w-0">
      <div className="min-w-[150px]">
        <label className="block text-xs text-gray-500 mb-1">Status</label>
        <SearchableSelect
          value={status}
          onChange={(v) => setParam('status', v || null)}
          options={STATUS_OPTIONS}
          placeholder="All active"
          ariaLabel="Status"
        />
      </div>
      <div className="min-w-[150px]">
        <label className="block text-xs text-gray-500 mb-1">Area</label>
        <SearchableSelect
          value={area}
          onChange={(v) => setParam('area', v || null)}
          options={areas.map((r) => ({ value: r, label: r, count: areaCounts[r] }))}
          placeholder="All Areas"
          ariaLabel="Area"
        />
      </div>
      <div className="min-w-[150px]">
        <label className="block text-xs text-gray-500 mb-1">City</label>
        <SearchableSelect
          value={city}
          onChange={(v) => setParam('city', v || null)}
          options={cities.map((c) => ({ value: c, label: c, count: cityCounts[c] }))}
          placeholder="All Cities"
          ariaLabel="City"
        />
      </div>
      <div className="min-w-[160px]">
        <label className="block text-xs text-gray-500 mb-1">Company</label>
        <SearchableSelect
          value={company}
          onChange={(v) => setParam('company', v || null)}
          options={clients.map((c) => ({
              value: c.id,
              label: c.name,
              count: companyCounts[c.id],
              icon: <ClientLogo name={c.name} logoUrl={c.logo_url} size={18} />,
            }))}
          placeholder="All Companies"
          ariaLabel="Company"
        />
      </div>
      {(hasClientGroups || clientGroup) && (
      <div className="min-w-[160px]">
        <label className="block text-xs text-gray-500 mb-1">Group</label>
        <SearchableSelect
          value={clientGroup}
          onChange={(v) => setParam('client_group', v || null)}
          options={[
            { value: 'none', label: 'No group', count: groupCounts.none },
            ...groups.map((g) => ({ value: g.id, label: g.name, count: groupCounts[g.id] })),
          ]}
          placeholder="All Groups"
          ariaLabel="Group"
        />
      </div>
      )}
      <div className="min-w-[150px]">
        <label className="block text-xs text-gray-500 mb-1">Main / Sub</label>
        <SearchableSelect
          value={relation}
          onChange={(v) => setParam('relation', v || null)}
          options={RELATION_OPTIONS}
          placeholder="All"
          ariaLabel="Main / Sub"
        />
      </div>
      </div>
      {/* Toggle filters — a full-width row (basis-full) that wraps to its own
          line, so the coloured pills start at the bar's LEFT edge under the
          Detachment search. justify-start + whitespace-nowrap keeps each pill on
          a single line, hugging the left (never centred). */}
      <div className="flex flex-row flex-wrap items-center justify-start gap-1.5 md:basis-full">
        {(showMySites || mySites) && (
          <button
            type="button"
            onClick={() => setParam('my_sites', mySites ? null : '1')}
            aria-pressed={mySites}
            className={cn(
              TAP_MD,
              'inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium border transition-colors whitespace-nowrap text-left',
              mySites
                ? 'border-amber-500 bg-amber-100 text-amber-800'
                : 'border-amber-200 bg-amber-50 text-amber-700 hover:bg-amber-100',
            )}
          >
            <span aria-hidden>{mySites ? '★' : '☆'}</span>
            <span>My Sites</span>
            <span className="text-[10px] opacity-70">({pinnedCount})</span>
          </button>
        )}
        {PRESETS.map((p) => {
          const on = preset === p.key
          const tone = PRESET_TONES[p.tone]
          return (
            <button
              key={p.key}
              type="button"
              onClick={() => setParam('preset', on ? null : p.key)}
              aria-pressed={on}
              className={cn(TAP_MD, `inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium border transition-colors whitespace-nowrap text-left ${on ? tone.on : tone.off}`)}
            >
              <span aria-hidden>{on ? '●' : '○'}</span>
              <span>{p.label}</span>
            </button>
          )
        })}
      </div>
    </>
  )
}
