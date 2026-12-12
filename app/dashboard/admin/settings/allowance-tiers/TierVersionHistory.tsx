// app/dashboard/admin/settings/allowance-tiers/TierVersionHistory.tsx
'use client'

import { useState } from 'react'
import type { TierRow } from '@/lib/allowance/types'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

interface VersionGroup {
  version: number
  effective_from: string
  effective_to: string
  rows: TierRow[]
}

export default function TierVersionHistory({ versions }: { versions: VersionGroup[] }) {
  const [expanded, setExpanded] = useState<number | null>(null)

  if (versions.length === 0) {
    return null
  }

  return (
    <section className="bg-white border border-gray-200 rounded-xl overflow-hidden">
      <header className="px-4 py-3 bg-gray-50 border-b border-gray-200">
        <h2 className="text-sm font-semibold text-gray-800">Tier version history</h2>
      </header>
      <ul className="divide-y divide-gray-100">
        {versions.map((v) => (
          <li key={v.version} className="px-4 py-3">
            <button onClick={() => setExpanded(expanded === v.version ? null : v.version)}
                    className={cn(TAP_MD, 'w-full flex items-center justify-between text-left text-sm hover:bg-gray-50 rounded')}>
              <span><b>v{v.version}</b> · {v.effective_from} → {v.effective_to || '(current)'}</span>
              <span className="text-gray-400">{expanded === v.version ? '▾' : '▸'}</span>
            </button>
            {expanded === v.version && (
              <table className="mt-2 w-full text-xs border">
                <thead className="bg-gray-50"><tr><th className="text-left px-2 py-1">≥</th><th className="text-right px-2 py-1">Amount</th><th className="text-right px-2 py-1">Per-guard</th></tr></thead>
                <tbody>
                  {v.rows.map((r) => (
                    <tr key={r.threshold}>
                      <td className="px-2 py-1">{r.threshold}</td>
                      <td className="text-right px-2 py-1">₱{r.amount.toLocaleString()}</td>
                      <td className="text-right px-2 py-1">₱{r.per_guard_addl}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}
