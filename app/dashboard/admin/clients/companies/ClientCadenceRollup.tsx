'use client'
import { useEffect, useState } from 'react'
import { whenStreamSettled } from '@/lib/ui/stream-settled'
import Link from 'next/link'
import type { ClientTrack } from '@/lib/training/assignment'
import { getClientCadenceRollup } from './actions'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

function describe(t: ClientTrack): { text: string; source: string } {
  if (t.cadence) {
    if (t.cadence.mode === 'never') return { text: 'Never re-certify', source: 'client override' }
    if (t.cadence.value != null && t.cadence.unit) return { text: `Every ${t.cadence.value} ${t.cadence.unit}`, source: 'client override' }
    return { text: 'Unknown cadence', source: 'client override' }
  }
  return { text: 'Module defaults', source: 'module default' }
}

export default function ClientCadenceRollup({ clientId }: { clientId: string }) {
  const [state, setState] = useState<{ loading: boolean; tracks: ClientTrack[]; error: string | null }>({ loading: true, tracks: [], error: null })

  useEffect(() => {
    let alive = true
    // Not before the page has finished streaming in (lib/ui/stream-settled.ts).
    whenStreamSettled().then(() => (alive ? getClientCadenceRollup(clientId) : null)).then((r) => {
      if (!alive || !r) return
      if (r.ok) setState({ loading: false, tracks: r.data, error: null })
      else setState({ loading: false, tracks: [], error: r.error })
    })
    return () => { alive = false }
  }, [clientId])

  return (
    <div className="rounded-lg border border-gray-200 bg-white px-3 py-2">
      <div className="flex items-center justify-between">
        <span className="text-xs font-semibold text-gray-700">Training cadences</span>
        <Link href="/dashboard/admin/training" className={cn(TAP_MD, 'inline-flex items-center text-[11px] text-blue-600 hover:underline')}>Manage in Training →</Link>
      </div>
      {state.loading && <p className="mt-1 text-[11px] text-gray-400">Loading…</p>}
      {state.error && <p className="mt-1 text-[11px] text-red-600">{state.error}</p>}
      {!state.loading && !state.error && state.tracks.length === 0 && (
        <p className="mt-1 text-[11px] text-gray-400">No training tracks assigned to this client.</p>
      )}
      {state.tracks.length > 0 && (
        <ul className="mt-1.5 space-y-1">
          {state.tracks.map((t) => {
            const d = describe(t)
            return (
              <li key={t.curriculumId} className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px]">
                <span className="font-medium text-gray-700">{t.name}</span>
                <span className="text-gray-600">{d.text}</span>
                <span className="rounded bg-gray-100 px-1 py-0.5 text-[10px] uppercase tracking-wide text-gray-500">{d.source}</span>
                {t.hasDetachmentOverrides && <span className="rounded bg-amber-50 px-1 py-0.5 text-[10px] text-amber-700">per-store overrides</span>}
                {t.hasModuleOverrides && <span className="rounded bg-indigo-50 px-1 py-0.5 text-[10px] text-indigo-700">per-module overrides</span>}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
