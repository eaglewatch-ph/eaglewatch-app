'use client'

import * as React from 'react'
import Link from 'next/link'
import { cn } from '@/lib/utils'
import { TAP_ALWAYS, TAP_ICON_ALWAYS } from '@/lib/ui/tap-target'
import type { ShowcaseTheme } from '@/lib/showcase/theme'
import { TCWS_COLORS, type SignalLevel } from '@/lib/pagasa/colors'
import type { TyphoonData } from './load'
import type { TyphoonSite } from '@/lib/pagasa/sites-under-signal'

const LEVELS: SignalLevel[] = [1, 2, 3, 4, 5]

function Legend({ theme }: { theme: ShowcaseTheme }) {
  return (
    <div className="mb-2 flex items-center gap-2 text-[10px]" style={{ color: theme.chrome.textMuted }}>
      <span className="uppercase tracking-[0.16em]">Signal</span>
      {LEVELS.map((l) => (
        <span key={l} className="flex items-center gap-0.5">
          <span aria-hidden className="inline-block h-2 w-2 rounded-sm" style={{ background: TCWS_COLORS[l] }} />
          <span className="tabular-nums">{l}</span>
        </span>
      ))}
    </div>
  )
}

export function TyphoonPanel({
  data, onSelect, onExportCsv, theme,
}: {
  data: TyphoonData
  onSelect: (s: TyphoonSite) => void
  onExportCsv: () => void
  theme: ShowcaseTheme
}) {
  const { status, sites, rollup } = data
  const sorted = React.useMemo(
    () => [...sites].sort((a, b) => b.level - a.level || a.name.localeCompare(b.name)),
    [sites],
  )

  return (
    <div className="pointer-events-auto w-full xl:w-72 rounded-xl p-3 backdrop-blur-md shadow-xl" style={{ background: theme.chrome.panel, border: `1px solid ${theme.chrome.panelBorder}` }}>
      {!status.active ? (
        <div>
          <div className="mb-1 text-[12.5px] font-semibold" style={{ color: theme.chrome.text }}>✓ All clear</div>
          <div className="text-xs" style={{ color: theme.chrome.textMuted }}>
            No active tropical cyclone in the Philippine Area of Responsibility. Monitoring PAGASA.
          </div>
        </div>
      ) : (
        <>
          <div className="mb-1 text-[12.5px] font-semibold" style={{ color: theme.chrome.text }}>
            ⛈ {status.cyclone ? `${status.cyclone.category} "${status.cyclone.name}"` : 'Tropical cyclone'}
          </div>
          <div className="mb-2 text-[11px]" style={{ color: theme.chrome.textMuted }}>
            {rollup.guards} on duty across {rollup.sites} site{rollup.sites === 1 ? '' : 's'} under signal
          </div>
          <Legend theme={theme} />
          {sorted.length === 0 ? (
            <div className="py-2 text-xs" style={{ color: theme.chrome.textMuted }}>No Eaglewatch sites in the signalled areas.</div>
          ) : (
            <div className="max-h-64 overflow-y-auto">
              {sorted.map((s) => (
                <div key={s.id} className="flex items-center gap-2 py-1">
                  <button type="button" onClick={() => onSelect(s)} className={cn(TAP_ALWAYS, 'flex min-w-0 flex-1 items-center gap-2 text-left')}>
                    <span className="shrink-0 rounded px-1.5 text-[11px] font-bold tabular-nums text-white" style={{ background: TCWS_COLORS[s.level] }}>{s.level}</span>
                    <span className="min-w-0 flex-1 truncate text-[12.5px]" style={{ color: theme.chrome.text }}>{s.name}</span>
                    <span className="shrink-0 text-[11px] tabular-nums" style={{ color: theme.chrome.textMuted }}>{s.pooled ? 'pooled' : `${s.onDuty}/${s.authorized}`}</span>
                  </button>
                  <Link href={`/dashboard/admin/clients/detachments?view=map&lens=workforce&focus=${s.id}`} title="Open site roster" className={cn(TAP_ICON_ALWAYS, 'inline-flex shrink-0 items-center justify-center text-[11px] hover:opacity-80')} style={{ color: theme.chrome.accent }}>↗</Link>
                </div>
              ))}
            </div>
          )}
          {data.notAssessed > 0 && (
            <div className="mt-1 text-[10px]" style={{ color: theme.chrome.textMuted }}>
              +{data.notAssessed} active site{data.notAssessed === 1 ? '' : 's'} not geocoded — not assessed
            </div>
          )}
          <div className="mt-2 flex items-center justify-between border-t pt-2 text-[11px]" style={{ borderColor: theme.chrome.panelBorder }}>
            <button type="button" onClick={onExportCsv} className={cn(TAP_ALWAYS, 'hover:opacity-80')} style={{ color: theme.chrome.accent }}>Export CSV</button>
            <Link href="/dashboard/admin/anomalies/storm-signal" className={cn(TAP_ALWAYS, 'inline-flex items-center hover:opacity-80')} style={{ color: theme.chrome.accent }}>Storm anomaly →</Link>
          </div>
        </>
      )}
    </div>
  )
}
