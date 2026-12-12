'use client'
import * as React from 'react'
import type { PinRecord } from '@/app/dashboard/admin/clients/detachments/map/pin-record'
import type { ShowcaseTheme } from '@/lib/showcase/theme'
import { cn } from '@/lib/utils'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

// Minimal site search for the Showcase MapLibre map (Map PR8 §4.9 parity).
// Pure substring match over the loaded/visible pins (name + client + city); no
// fetch. Selecting calls the parent's existing select + camera handlers.
export default function ShowcaseSearchBox({ pins, onPick, theme }: {
  pins: PinRecord[]
  onPick: (pin: PinRecord) => void
  theme: ShowcaseTheme
}) {
  const [q, setQ] = React.useState('')
  const [open, setOpen] = React.useState(false)
  const results = React.useMemo(() => {
    const term = q.trim().toLowerCase()
    if (term.length < 2) return []
    return pins
      .filter((p) => `${p.name} ${p.clientName ?? ''} ${p.city ?? ''}`.toLowerCase().includes(term))
      .slice(0, 8)
  }, [q, pins])

  return (
    <div className="relative w-56">
      <input
        type="search"
        value={q}
        placeholder="Search sites…"
        aria-label="Search sites"
        onChange={(e) => { setQ(e.target.value); setOpen(true) }}
        onFocus={() => setOpen(true)}
        className={cn(TAP_ALWAYS, 'w-full rounded-xl border px-3 py-2 text-xs backdrop-blur-md outline-none')}
        style={{ background: theme.chrome.panel, borderColor: theme.chrome.panelBorder, color: theme.chrome.text }}
      />
      {open && results.length > 0 && (
        <ul
          className="absolute z-20 mt-1 max-h-60 w-full overflow-auto rounded-xl border backdrop-blur-md"
          style={{ background: theme.chrome.panel, borderColor: theme.chrome.panelBorder }}
        >
          {results.map((p) => (
            <li key={p.id}>
              <button
                type="button"
                onClick={() => { onPick(p); setOpen(false); setQ(p.name) }}
                className={cn(TAP_ALWAYS, 'flex w-full flex-col justify-center px-3 py-1.5 text-left text-xs transition-opacity hover:opacity-80')}
                style={{ color: theme.chrome.text }}
              >
                <span className="font-medium">{p.name}</span>
                {p.clientName && <span className="block text-[10px]" style={{ color: theme.chrome.textMuted }}>{p.clientName}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
