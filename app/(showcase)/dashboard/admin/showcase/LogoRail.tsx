// app/(showcase)/dashboard/admin/showcase/LogoRail.tsx
'use client'

// Bottom logo rail = the company filter (spec §7 D1). One tile per client
// with ≥1 mapped site (ordering by deployment size comes from railClients).
// Click toggles the spotlight; the active tile gets an accent ring. Logos use
// ClientLogo (real logo or deterministic monogram — PR2).

import * as React from 'react'
import ClientLogo from '@/components/clients/ClientLogo'
import type { ShowcaseClient } from '@/lib/showcase/aggregate'
import type { ShowcaseTheme } from '@/lib/showcase/theme'
import { cn } from '@/lib/utils'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

type Props = {
  clients: ShowcaseClient[]
  activeId: string | null
  onSelect: (id: string | null) => void
  theme: ShowcaseTheme
}

export default function LogoRail({ clients, activeId, onSelect, theme }: Props) {
  const railRef = React.useRef<HTMLDivElement>(null)

  // Keep the active tile visible while ←/→ cycling.
  React.useEffect(() => {
    if (!activeId) return
    railRef.current
      ?.querySelector(`[data-client-id="${CSS.escape(activeId)}"]`)
      ?.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' })
  }, [activeId])

  if (clients.length === 0) return null
  return (
    <div
      className="pointer-events-auto rounded-2xl border backdrop-blur-md"
      style={{ background: theme.chrome.panel, borderColor: theme.chrome.panelBorder }}
    >
      <div ref={railRef} className="flex items-stretch gap-1.5 overflow-x-auto px-3 py-2.5" role="group" aria-label="Spotlight a client">
        {clients.map((c) => {
          const active = c.id === activeId
          return (
            <button
              key={c.id}
              data-client-id={c.id}
              type="button"
              aria-pressed={active}
              onClick={() => onSelect(active ? null : c.id)}
              className={cn(TAP_ALWAYS, 'flex w-[72px] shrink-0 flex-col items-center gap-1.5 rounded-xl px-1.5 py-2 transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400')}
              style={{
                outline: active ? `2px solid ${theme.chrome.accent}` : 'none',
                outlineOffset: 2,
                opacity: activeId && !active ? 0.45 : 1,
              }}
              title={c.name}
            >
              <ClientLogo name={c.name} logoUrl={c.logoUrl} size={40} />
              <span className="w-full truncate text-center text-[10px] leading-tight" style={{ color: theme.chrome.textMuted }}>
                {c.name}
              </span>
            </button>
          )
        })}
      </div>
    </div>
  )
}
