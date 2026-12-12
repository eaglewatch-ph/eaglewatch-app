// app/(showcase)/dashboard/admin/showcase/SpotlightCard.tsx
'use client'

// Spotlighted-client card (spec §7 D1): sites / guards on duty / partner
// since. Values come from clientAggregates over the mapped pins — the same
// per-site on_duty numbers the pins themselves show.

import ClientLogo from '@/components/clients/ClientLogo'
import { partnerYear, type ClientAggregate, type ShowcaseClient } from '@/lib/showcase/aggregate'
import type { ShowcaseTheme } from '@/lib/showcase/theme'
import type { PinRecord } from '@/app/dashboard/admin/clients/detachments/map/pin-record'

type Props = {
  client: ShowcaseClient
  aggregate: ClientAggregate
  theme: ShowcaseTheme
  onClose: () => void
  // The specific site the user clicked on the map (null = whole-client view).
  highlightedPin: PinRecord | null
}

export default function SpotlightCard({ client, aggregate, theme, onClose, highlightedPin }: Props) {
  const since = partnerYear(client.partnerSince)
  return (
    <div
      className="pointer-events-auto w-[300px] rounded-2xl border p-4 backdrop-blur-md"
      style={{ background: theme.chrome.panel, borderColor: theme.chrome.panelBorder, color: theme.chrome.text }}
    >
      <div className="flex items-start gap-3">
        <ClientLogo name={client.name} logoUrl={client.logoUrl} size={44} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-base font-semibold">{client.name}</div>
          {since && (
            <div className="text-xs" style={{ color: theme.chrome.textMuted }}>
              Partner since {since}
            </div>
          )}
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Clear spotlight"
          className="-m-2 flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg text-lg leading-none transition-opacity hover:opacity-70"
          style={{ color: theme.chrome.textMuted }}
        >
          ×
        </button>
      </div>
      <div className="mt-3 grid grid-cols-2 gap-2">
        <div className="rounded-xl border px-3 py-2" style={{ borderColor: theme.chrome.panelBorder }}>
          <div className="text-xl font-bold tabular-nums" style={{ color: theme.chrome.accent }}>{aggregate.sites.toLocaleString()}</div>
          <div className="text-[10px] uppercase tracking-[0.15em]" style={{ color: theme.chrome.textMuted }}>Sites</div>
        </div>
        <div className="rounded-xl border px-3 py-2" style={{ borderColor: theme.chrome.panelBorder }}>
          <div className="text-xl font-bold tabular-nums" style={{ color: theme.chrome.accent }}>{aggregate.guards.toLocaleString()}</div>
          <div className="text-[10px] uppercase tracking-[0.15em]" style={{ color: theme.chrome.textMuted }}>Guards on duty</div>
        </div>
      </div>

      {/* The specific site clicked on the map (dot or logo badge). */}
      {highlightedPin && (
        <div className="mt-2">
          <div className="mb-1 text-[10px] uppercase tracking-[0.15em]" style={{ color: theme.chrome.textMuted }}>Selected site</div>
          <div className="flex items-center gap-2 rounded-xl border px-3 py-2" style={{ borderColor: theme.chrome.panelBorder }}>
            <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: theme.pin[highlightedPin.health] }} />
            <div className="min-w-0 flex-1">
              <div className="truncate text-xs font-medium">{highlightedPin.name}</div>
              <div className="text-[10px]" style={{ color: theme.chrome.textMuted }}>
                {highlightedPin.health === 'pooled'
                  ? `Pooled with ${highlightedPin.pooledIntoName ?? 'its main detachment'}`
                  : `${highlightedPin.onDuty}/${highlightedPin.authorized} on duty`}
                {[highlightedPin.city, highlightedPin.area].filter(Boolean).length > 0 &&
                  ` · ${[highlightedPin.city, highlightedPin.area].filter(Boolean).join(', ')}`}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
