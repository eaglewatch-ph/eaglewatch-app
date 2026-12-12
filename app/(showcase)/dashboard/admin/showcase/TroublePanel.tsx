'use client'

import * as React from 'react'
import Link from 'next/link'
import { cn } from '@/lib/utils'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import type { ShowcaseTheme } from '@/lib/showcase/theme'
import { TROUBLE_CATEGORIES, CATEGORY_LABELS, CATEGORY_COLORS, type TroubleSite } from '@/lib/trouble/types'

const SECTION_HREF: Record<string, string> = {
  critical: '/dashboard/admin/discipline-cases',
  biometric: '/dashboard/admin/manhour/biometrics',
  discipline: '/dashboard/admin/discipline-cases',
  awol_unverified: '/dashboard/admin/deployment/awol-notices',
  awol: '/dashboard/admin/deployment/awol-notices',
  awol_notice_sent: '/dashboard/admin/deployment/awol-notices',
}

function Sparkline({ data, color }: { data: number[]; color: string }) {
  if (!data.length || data.every((v) => v === 0)) return null
  const max = Math.max(1, ...data)
  const w = 48, h = 14, step = data.length > 1 ? w / (data.length - 1) : w
  const pts = data.map((v, i) => `${(i * step).toFixed(1)},${(h - (v / max) * h).toFixed(1)}`).join(' ')
  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden className="shrink-0 opacity-80">
      <polyline points={pts} fill="none" stroke={color} strokeWidth={1.5} strokeLinejoin="round" />
    </svg>
  )
}

export function TroublePanel({ sites, onSelect, theme, trends }: { sites: TroubleSite[]; onSelect: (s: TroubleSite) => void; theme: ShowcaseTheme; trends?: Map<string, number[]> }) {
  return (
    <div className="pointer-events-auto w-full xl:w-56 rounded-xl p-3 backdrop-blur-md shadow-xl" style={{ background: theme.chrome.panel, border: `1px solid ${theme.chrome.panelBorder}` }}>
      <div className="mb-2 text-[10px] uppercase tracking-[0.18em]" style={{ color: theme.chrome.textMuted }}>Top trouble sites</div>
      {sites.length === 0 ? (
        <div className="py-2 text-xs" style={{ color: theme.chrome.textMuted }}>No trouble in this window</div>
      ) : sites.map((s) => (
        <button key={s.detachmentId} type="button" onClick={() => onSelect(s)} className={cn(TAP_ALWAYS, 'flex w-full items-center gap-2 py-1 text-left')}>
          <span className="min-w-0 flex-1 truncate text-[12.5px]" style={{ color: theme.chrome.text }}>{s.name}</span>
          <Sparkline data={trends?.get(s.detachmentId) ?? []} color={CATEGORY_COLORS[s.dominant]} />
          <span className="shrink-0 rounded-full px-2 text-[11px] font-bold tabular-nums text-white" style={{ background: CATEGORY_COLORS[s.dominant] }}>{s.rawTotal}</span>
        </button>
      ))}
    </div>
  )
}

export function TroubleSitePopup({ site, theme }: { site: TroubleSite; theme: ShowcaseTheme }) {
  return (
    <div className="min-w-44 rounded-lg p-2 text-xs backdrop-blur-md shadow-xl" style={{ background: theme.chrome.panel, border: `1px solid ${theme.chrome.panelBorder}`, color: theme.chrome.text }}>
      <div className="mb-1 font-semibold">{site.name}</div>
      {TROUBLE_CATEGORIES.filter((c) => site.byCategory[c] > 0).map((c) => (
        <Link key={c} href={SECTION_HREF[c]} className={cn(TAP_ALWAYS, 'flex items-center justify-between gap-3 py-0.5 hover:opacity-80')}>
          <span><span aria-hidden className="mr-1 inline-block h-2 w-2 rounded-full align-middle" style={{ background: CATEGORY_COLORS[c] }} />{CATEGORY_LABELS[c]}</span>
          <span className="tabular-nums opacity-80">{site.byCategory[c]}</span>
        </Link>
      ))}
      <Link href={`/dashboard/admin/clients/detachments?view=map&lens=workforce&focus=${site.detachmentId}`} className={cn(TAP_ALWAYS, 'mt-1 flex items-center border-t pt-1 text-[11px] hover:opacity-80')} style={{ borderColor: theme.chrome.panelBorder, color: theme.chrome.accent }}>
        Open site roster →
      </Link>
    </div>
  )
}
