// app/(showcase)/dashboard/admin/showcase/TourLowerThird.tsx
'use client'

// Broadcast lower-third for Tour mode (spec §7 D2): rotating client
// spotlight band + live activity ticker. Replaces the SpotlightCard +
// LogoRail while touring. The ticker marquee duplicates its track for a
// seamless -50% translate loop; reduced-motion gets a static row.

import * as React from 'react'
import ClientLogo from '@/components/clients/ClientLogo'
import { partnerYear, type ClientAggregate, type ShowcaseClient } from '@/lib/showcase/aggregate'
import type { ShowcaseTheme } from '@/lib/showcase/theme'
import { CATEGORY_LABELS, CATEGORY_COLORS, TROUBLE_CATEGORIES, type TroubleSite } from '@/lib/trouble/types'

export type TickerItem = { id: string; kind: string; siteName: string | null; at: string }

const KIND_LABEL: Record<string, string> = {
  start: 'TIME IN',
  end: 'TIME OUT',
  day_off: 'DAY OFF',
}

// PHT-pinned (CLAUDE.md hard rule for client-side timestamp formatting).
function fmtTime(iso: string): string {
  return new Date(iso).toLocaleTimeString('en-PH', {
    timeZone: 'Asia/Manila', hour: 'numeric', minute: '2-digit',
  })
}

function Ticker({ items, theme }: { items: TickerItem[]; theme: ShowcaseTheme }) {
  if (items.length === 0) return null
  const track = (dup: number) => (
    <div key={dup} className="flex shrink-0 items-center gap-8 px-4" aria-hidden={dup === 1}>
      {items.map((it) => (
        <span key={`${dup}-${it.id}`} className="text-[11px] uppercase tracking-[0.15em]" style={{ color: theme.chrome.textMuted }}>
          <span className="font-semibold" style={{ color: theme.chrome.accent }}>
            {KIND_LABEL[it.kind] ?? it.kind}
          </span>{' '}
          {it.siteName ?? 'Unknown site'} · {fmtTime(it.at)}
        </span>
      ))}
    </div>
  )
  return (
    <div
      className="overflow-hidden rounded-2xl border backdrop-blur-md"
      style={{ background: theme.chrome.panel, borderColor: theme.chrome.panelBorder }}
      aria-label="Live activity"
    >
      <style>{`@keyframes showcase-ticker { from { transform: translateX(0); } to { transform: translateX(-50%); } }
@media (prefers-reduced-motion: reduce) { .showcase-ticker-track { animation: none !important; } }`}</style>
      <div className="showcase-ticker-track flex w-max items-center py-2" style={{ animation: 'showcase-ticker 45s linear infinite' }}>
        {track(0)}
        {track(1)}
      </div>
    </div>
  )
}

type Props = {
  client: ShowcaseClient | null
  aggregate: ClientAggregate | null
  ticker: TickerItem[]
  theme: ShowcaseTheme
  /** When set, renders a trouble-site headline instead of the client spotlight block. */
  troubleSite?: TroubleSite | null
  /** When set, renders a typhoon tour headline (site name + signal level + province). */
  typhoonSite?: { name: string; level: number; province: string } | null
}

export default function TourLowerThird({ client, aggregate, ticker, theme, troubleSite, typhoonSite }: Props) {
  const since = client ? partnerYear(client.partnerSince) : null
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 flex flex-col gap-2 p-4">
      {typhoonSite && (
        <div className="text-xs font-medium" style={{ color: theme.chrome.text }}>
          ⛈ {typhoonSite.name} · Signal No. {typhoonSite.level} · {typhoonSite.province}
        </div>
      )}
      {troubleSite ? (
        /* Trouble-flavored spotlight: show the worst site's event breakdown */
        <div
          className="flex flex-col gap-1.5 rounded-2xl border px-5 py-3 backdrop-blur-md"
          style={{ background: theme.chrome.panel, borderColor: theme.chrome.panelBorder }}
        >
          <div className="flex items-baseline gap-3">
            <div className="truncate text-xl font-semibold" style={{ color: theme.chrome.text }}>
              {troubleSite.name}
            </div>
            <div className="shrink-0 text-sm font-medium" style={{ color: theme.chrome.textMuted }}>
              {troubleSite.rawTotal.toLocaleString()} event{troubleSite.rawTotal !== 1 ? 's' : ''}
            </div>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {TROUBLE_CATEGORIES
              .filter((cat) => (troubleSite.byCategory[cat] ?? 0) > 0)
              .map((cat) => (
                <span
                  key={cat}
                  className="rounded-full px-2 py-0.5 text-[11px] font-medium"
                  style={{ background: CATEGORY_COLORS[cat] + '33', color: CATEGORY_COLORS[cat], border: `1px solid ${CATEGORY_COLORS[cat]}55` }}
                >
                  {CATEGORY_LABELS[cat]} · {troubleSite.byCategory[cat]}
                </span>
              ))
            }
          </div>
        </div>
      ) : (
        client && aggregate && (
          <div
            className="flex items-center gap-4 rounded-2xl border px-5 py-3 backdrop-blur-md"
            style={{ background: theme.chrome.panel, borderColor: theme.chrome.panelBorder }}
          >
            <ClientLogo name={client.name} logoUrl={client.logoUrl} size={52} />
            <div className="min-w-0 flex-1">
              <div className="truncate text-xl font-semibold" style={{ color: theme.chrome.text }}>
                {client.name}
              </div>
              <div className="text-xs uppercase tracking-[0.2em]" style={{ color: theme.chrome.textMuted }}>
                {aggregate.sites.toLocaleString()} sites · {aggregate.guards.toLocaleString()} guards on duty
                {since && ` · partner since ${since}`}
              </div>
            </div>
          </div>
        )
      )}
      <Ticker items={ticker} theme={theme} />
    </div>
  )
}
