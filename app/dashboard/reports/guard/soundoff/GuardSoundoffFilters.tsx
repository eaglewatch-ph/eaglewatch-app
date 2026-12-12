'use client'

import { useSearchParams } from 'next/navigation'
import { useMemo } from 'react'
import SearchableSelect from '@/components/SearchableSelect'
import { useUrlParams } from '@/lib/use-url-params'
import { TAP_MD } from '@/lib/ui/tap-target'

export type FilterOption = { id: string; name: string; client_id?: string | null }

interface Props {
  clients: FilterOption[]
  detachments: FilterOption[]
  supervisors: FilterOption[]
}

export default function GuardSoundoffFilters({ clients, detachments, supervisors }: Props) {
  const sp = useSearchParams()
  const params = sp ?? new URLSearchParams()
  const { writeParams } = useUrlParams()

  const client = params.get('client') ?? ''
  const det    = params.get('det') ?? ''
  const from   = params.get('from') ?? ''
  const to     = params.get('to') ?? ''
  const sa     = params.get('sa') ?? ''

  const filteredDetachments = useMemo(() => {
    if (!client) return detachments
    return detachments.filter((d) => d.client_id === client)
  }, [detachments, client])

  function setParam(key: string, value: string) {
    writeParams((next) => {
      if (value) next.set(key, value)
      else next.delete(key)
      // Reset to page 1 whenever filters change.
      next.delete('page')
    }, { push: true })
  }

  function clearAll() {
    writeParams((sp) => {
      const ps = sp.get('pageSize')
      for (const k of [...sp.keys()]) sp.delete(k) // snapshot keys first — do not mutate while iterating
      if (ps) sp.set('pageSize', ps)
    }, { push: true })
  }

  const hasFilters = !!(client || det || from || to || sa)

  return (
    <div className="bg-white rounded-xl border border-gray-200 p-4">
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
        <Field label="Company">
          <SearchableSelect
            value={client}
            onChange={(v) => {
              setParam('client', v)
              const stillOk = detachments.some((d) => d.id === det && d.client_id === v)
              if (det && !stillOk) setParam('det', '')
            }}
            options={clients.map((c) => ({ value: c.id, label: c.name }))}
            placeholder="All companies"
          />
        </Field>

        <Field label="Detachment">
          <SearchableSelect
            value={det}
            onChange={(v) => setParam('det', v)}
            options={filteredDetachments.map((d) => ({ value: d.id, label: d.name }))}
            placeholder="All detachments"
          />
        </Field>

        <Field label="Security Assistant / Supervisor">
          <SearchableSelect
            value={sa}
            onChange={(v) => setParam('sa', v)}
            options={supervisors.map((s) => ({ value: s.id, label: s.name }))}
            placeholder="All SAs / Supervisors"
          />
        </Field>

        <Field label="Date from">
          <input
            type="date"
            value={from}
            onChange={(e) => setParam('from', e.target.value)}
            className={selectCls}
          />
        </Field>

        <Field label="Date to">
          <input
            type="date"
            value={to}
            onChange={(e) => setParam('to', e.target.value)}
            className={selectCls}
          />
        </Field>
      </div>

      {hasFilters && (
        <div className="mt-3 flex justify-end">
          <button
            type="button"
            onClick={clearAll}
            className={`inline-flex items-center text-xs text-gray-500 hover:text-gray-700 border border-gray-300 rounded-lg px-3 py-1.5 hover:bg-gray-50 transition-colors ${TAP_MD}`}
          >
            Clear filters
          </button>
        </div>
      )}
    </div>
  )
}

// Despite the name, this is spread onto native <input type="date"> elements
// below, not a <select> — so it takes the min-height TAP_MD, not TAP_SELECT_MD.
// This page (the guard sound-off list, app/dashboard/reports/guard/soundoff/page.tsx)
// switches at `md` (`md:hidden` card list paired with `hidden md:block` table),
// matching the "Clear filters" button below.
const selectCls =
  `w-full text-base md:text-sm border border-gray-300 rounded-md px-2 py-1.5 focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_MD}`

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="block text-xs font-medium text-gray-500 mb-1">{label}</span>
      {children}
    </label>
  )
}
