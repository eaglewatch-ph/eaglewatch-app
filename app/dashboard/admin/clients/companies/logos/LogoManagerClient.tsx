// app/dashboard/admin/clients/companies/logos/LogoManagerClient.tsx
'use client'

import { useEffect, useMemo, useState } from 'react'
import ClientLogoUpload from '@/components/clients/ClientLogoUpload'
import { setClientLogoPublic, setClientPartnerSince } from './actions'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export type LogoClient = {
  id: string
  name: string
  logo_url: string | null
  logo_public: boolean
  partner_since: string | null
}

export default function LogoManagerClient({ initial }: { initial: LogoClient[] }) {
  const [rows, setRows] = useState(initial)
  // Follow the server (R2): a router.refresh() re-sends `initial`; rows seeded once would keep a stale logo tile.
  useEffect(() => { setRows(initial) }, [initial])
  const [q, setQ] = useState('')
  const [missingOnly, setMissingOnly] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const withLogo = rows.filter((r) => r.logo_url).length
  const visible = useMemo(() => {
    const needle = q.trim().toLowerCase()
    return rows.filter(
      (r) =>
        (!missingOnly || !r.logo_url) &&
        (!needle || r.name.toLowerCase().includes(needle)),
    )
  }, [rows, q, missingOnly])

  function patch(id: string, p: Partial<LogoClient>) {
    setRows((prev) => prev.map((r) => (r.id === id ? { ...r, ...p } : r)))
  }

  async function togglePublic(row: LogoClient) {
    setError(null)
    const next = !row.logo_public
    patch(row.id, { logo_public: next }) // optimistic
    const res = await setClientLogoPublic(row.id, next)
    if ('error' in res) {
      patch(row.id, { logo_public: row.logo_public }) // revert
      setError(res.error)
    }
  }

  async function savePartnerSince(row: LogoClient, value: string) {
    setError(null)
    const date = value || null
    const prev = row.partner_since
    patch(row.id, { partner_since: date }) // optimistic
    const res = await setClientPartnerSince(row.id, date)
    if ('error' in res) {
      patch(row.id, { partner_since: prev }) // revert
      setError(res.error)
    }
  }

  return (
    <div className="space-y-4">
      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-2 text-sm text-red-600">{error}</div>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search clients…"
          aria-label="Search clients"
          className={cn(TAP_MD, 'h-10 w-full rounded-md border border-gray-300 bg-white px-3 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-400 sm:w-64')}
        />
        <button
          type="button"
          onClick={() => setMissingOnly((v) => !v)}
          aria-pressed={missingOnly}
          className={cn(TAP_MD, `inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-3 py-1.5 text-xs font-medium transition-colors ${
            missingOnly
              ? 'border-rose-500 bg-rose-100 text-rose-800'
              : 'border-rose-200 bg-rose-50 text-rose-700 hover:bg-rose-100'
          }`)}
        >
          Missing logo only ({rows.length - withLogo})
        </button>
        <p className="ml-auto text-sm text-gray-500">
          <span className="font-semibold text-gray-900">{withLogo}</span> of {rows.length} clients have logos
        </p>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-4">
        {visible.map((row) => (
          <div key={row.id} className="flex flex-col gap-3 rounded-xl border border-gray-200 bg-white p-4">
            <div className="flex items-start gap-3">
              <ClientLogoUpload
                clientId={row.id}
                name={row.name}
                logoUrl={row.logo_url}
                size={72}
                onChanged={(url) => patch(row.id, { logo_url: url })}
              />
              <div className="min-w-0">
                <p className="break-words text-sm font-semibold text-gray-900">{row.name}</p>
                <p className="text-xs text-gray-400">{row.logo_url ? 'Logo uploaded' : 'Monogram fallback'}</p>
              </div>
            </div>
            <label className={cn(TAP_MD, 'flex items-center gap-2 text-xs text-gray-700')}>
              {/* tap-ok: native checkbox — the wrapping <label> above is the 44px-tall row and forwards the tap */}
              <input
                type="checkbox"
                checked={row.logo_public}
                onChange={() => togglePublic(row)}
                className="h-4 w-4 rounded border-gray-300 text-blue-600"
              />
              Logo OK for public pages
            </label>
            <label className="flex items-center gap-2 text-xs text-gray-700">
              <span className="shrink-0">Partner since</span>
              <input
                type="date"
                value={row.partner_since ?? ''}
                onChange={(e) => savePartnerSince(row, e.target.value)}
                className={cn(TAP_MD, 'h-8 flex-1 rounded-md border border-gray-300 px-2 text-base md:text-xs focus:outline-none focus:ring-2 focus:ring-blue-400')}
              />
            </label>
          </div>
        ))}
      </div>
      {visible.length === 0 && <p className="py-8 text-center text-sm text-gray-400">No clients match.</p>}
    </div>
  )
}
