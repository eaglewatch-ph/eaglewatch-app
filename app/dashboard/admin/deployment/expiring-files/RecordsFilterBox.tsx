'use client'

// The All-records tab's own filters (Window / Document type / Guard status / Lapsed age / Search), drawn like the cross-tab
// ExpiringFilesFilterBar above the tabs (same box, labels and chips) and writing through the parent's URL writer.

import { useEffect, useRef, useState } from 'react'
import SearchableSelect, { type SearchableOption } from '@/components/SearchableSelect'
import type { DocumentType } from '@/lib/employees/document-types'
import { TAP_MD, TAP_ICON_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import FilterChipRow from './FilterChipRow'
import GuardStatusFilter from './GuardStatusFilter'
import { activeFilterChips, LAPSED_AGE_OPTIONS, parseRecordStatusFilter } from './filter-params'

const WINDOW_OPTIONS: { value: string; label: string }[] = [
  { value: 'expiring', label: 'Expiring (expired + ≤90d)' },
  { value: 'expired', label: 'Expired' },
  { value: 'current', label: 'Not expired' },
  { value: '7', label: 'Within 7 days' },
  { value: '14', label: 'Within 14 days' },
  { value: '30', label: 'Within 30 days' },
  { value: '60', label: 'Within 60 days' },
  { value: '90', label: 'Within 90 days' },
  { value: 'all', label: 'All (with expiry)' },
]

export default function RecordsFilterBox({ window, documentTypes, filters, onChange }: {
  window: string
  documentTypes: DocumentType[]
  filters: { type: string; age: string; estatus: string; includeInactive: boolean; q: string }
  onChange: (overrides: Record<string, string | null>) => void
}) {
  const typeOptions: SearchableOption[] = documentTypes.map((t) => ({ value: t.id, label: t.label }))
  const statuses = parseRecordStatusFilter({ estatus: filters.estatus, includeInactive: filters.includeInactive ? '1' : null })
  const chips = activeFilterChips({
    detachment: '', detachmentLabel: '', guard: '', guardLabel: '',
    estatus: filters.estatus, includeInactive: filters.includeInactive ? '1' : '',
    type: filters.type, typeLabel: documentTypes.find((t) => t.id === filters.type)?.label, age: filters.age,
  })

  // Search (?q=): debounced so a 9,500-row query doesn't fire per keystroke. `typing` gates the effect so a URL change from elsewhere
  // (Back button, a filter link) repopulates the box instead of being pushed straight back out.
  const [search, setSearch] = useState(filters.q)
  const typing = useRef(false)
  useEffect(() => {
    if (!typing.current) { setSearch(filters.q); return }
    if (search === filters.q) { typing.current = false; return }
    const t = setTimeout(() => { typing.current = false; onChange({ q: search || null }) }, 350)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search, filters.q])

  return (
    <div className="space-y-2 rounded-lg border bg-muted px-3 py-3">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <div>
          <label htmlFor="records-window" className="mb-1 block text-xs font-medium text-muted-foreground">Window</label>
          <select
            id="records-window"
            value={window}
            onChange={(e) => onChange({ window: e.currentTarget.value === 'expiring' ? null : e.currentTarget.value, month: null, from: null })}
            className={cn(TAP_SELECT_MD, 'w-full rounded-md border border-input bg-background px-3 text-base md:text-sm text-foreground')}
          >
            {WINDOW_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>{o.label}</option>
            ))}
          </select>
        </div>
        <div>
          <label className="mb-1 block text-xs font-medium text-muted-foreground">Document type</label>
          <SearchableSelect
            value={filters.type}
            onChange={(v) => onChange({ type: v || null })}
            options={typeOptions}
            placeholder="All document types"
            ariaLabel="Filter by document type"
          />
        </div>
        <div>
          <label className="mb-1 block text-xs font-medium text-muted-foreground">Guard status</label>
          <GuardStatusFilter selected={statuses} onApply={(estatus) => onChange({ estatus, includeInactive: null })} />
        </div>
      </div>

      {/* "Lapsed age" chips: bucket by time SINCE expiry (not time until), so they narrow toward already-expired documents on top of
          whatever Window/Month filter is active (see records-query.ts). */}
      <div
        role="group"
        aria-label="Filter by how long a document has been lapsed"
        title="Buckets by time since the document expired, not time until it expires"
        className="flex flex-wrap items-center gap-1.5"
      >
        <span className="text-xs font-medium text-muted-foreground">Lapsed:</span>
        {LAPSED_AGE_OPTIONS.map((o) => {
          const active = filters.age === o.value
          return (
            <button
              key={o.value}
              type="button"
              aria-pressed={active}
              onClick={() => onChange({ age: active ? null : o.value })}
              className={cn(TAP_MD, 'inline-flex items-center rounded-full border px-3 py-1 text-xs font-medium focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50', active ? 'border-primary bg-primary text-primary-foreground' : 'border-input bg-background text-muted-foreground hover:bg-accent')}
            >
              {o.label}
            </button>
          )
        })}
      </div>

      {/* Search: guard name / code / detachment / document number. Runs in the DB (see records-query.ts), so it narrows the count and
          every page, not just the rows on screen. */}
      <div className="relative max-w-md">
        <input
          type="search"
          value={search}
          onChange={(e) => { typing.current = true; setSearch(e.currentTarget.value) }}
          placeholder="Search this table — name, code, detachment or document no.…"
          aria-label="Search this table"
          // `type="search"` for the mobile keyboard's Search key, but WebKit's built-in clear glyph is suppressed: we render our own ×
          // so the affordance matches every other search box in the app (and the two don't sit side by side).
          className={cn(TAP_MD, 'w-full h-10 rounded-md border border-input bg-background pl-3 pr-10 text-sm text-foreground placeholder:text-muted-foreground [&::-webkit-search-cancel-button]:appearance-none')}
        />
        {search !== '' && (
          <button
            type="button"
            onClick={() => { typing.current = true; setSearch('') }}
            aria-label="Clear search"
            className={cn(TAP_ICON_MD, 'absolute right-1 top-1/2 -translate-y-1/2 inline-flex items-center justify-center rounded-full text-lg leading-none text-muted-foreground hover:bg-muted hover:text-foreground')}
          >
            ×
          </button>
        )}
      </div>

      <FilterChipRow chips={chips} onChange={onChange} />
    </div>
  )
}
