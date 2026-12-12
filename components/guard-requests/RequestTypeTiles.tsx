'use client'

// components/guard-requests/RequestTypeTiles.tsx
//
// Shared pieces for the admin "file a request" flow, used by both entry
// points (NewRequestButton on the queue + FileRequestShortcut on the employee
// profile) so they stay identical:
//   - RequestType / TILES   — the four request-type definitions
//   - RequestTypeTiles      — the 2×2 tile picker (with consec-DO gating)
//   - RequestFormOverlay    — backdrop + sizing wrapper for the bare
//                             RequestFormShell the four forms render
//   - useConsecDoPolicy     — one-shot fetch of the detachment's consec-DO flag

import { useEffect, useState, type ReactNode } from 'react'
import { Calendar, Repeat, CalendarPlus, ArrowRightLeft } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { REQUEST_TYPE_LABEL, type RequestType } from '@/lib/guard-requests/types'
import { TAP_MD } from '@/lib/ui/tap-target'
export type { RequestType }

type TileSpec = { type: RequestType; label: string; hint: string; Icon: typeof Calendar }

export const TILES: TileSpec[] = [
  { type: 'vacation_leave',      label: REQUEST_TYPE_LABEL.vacation_leave,      hint: 'Filed leave with date range',     Icon: Calendar },
  { type: 'swap_day_off',        label: REQUEST_TYPE_LABEL.swap_day_off,        hint: 'Swap day-off with another guard', Icon: Repeat },
  { type: 'consecutive_day_off', label: REQUEST_TYPE_LABEL.consecutive_day_off, hint: 'Two adjacent rest days',          Icon: CalendarPlus },
  { type: 'transfer',            label: REQUEST_TYPE_LABEL.transfer,            hint: 'Move to another detachment',      Icon: ArrowRightLeft },
]

/** One-shot fetch of the detachment's consecutive-day-off policy. Returns null
 *  until loaded; gates the Consec-DO tile. `enabled` defers the fetch until
 *  the picker is actually shown. */
export function useConsecDoPolicy(detachmentId: string, enabled: boolean): boolean | null {
  const [allows, setAllows] = useState<boolean | null>(null)
  useEffect(() => {
    if (!enabled || allows !== null || !detachmentId) return
    let cancelled = false
    ;(async () => {
      const supabase = createClient()
      const { data } = await supabase
        .from('detachments')
        .select('allows_consecutive_do')
        .eq('id', detachmentId)
        .maybeSingle<{ allows_consecutive_do: boolean | null }>()
      if (!cancelled) setAllows(!!data?.allows_consecutive_do)
    })()
    return () => { cancelled = true }
  }, [enabled, detachmentId, allows])
  return allows
}

export function RequestTypeTiles({
  allowsConsecDo,
  onPick,
}: {
  allowsConsecDo: boolean | null
  onPick: (type: RequestType) => void
}) {
  return (
    <div className="grid grid-cols-2 gap-2">
      {TILES.map((t) => {
        const disabled = t.type === 'consecutive_day_off' && allowsConsecDo === false
        return (
          <button
            key={t.type}
            type="button"
            onClick={() => onPick(t.type)}
            disabled={disabled}
            className={`flex flex-col items-start gap-1 rounded-md border p-3 text-left transition-colors focus:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 ${TAP_MD} ${
              disabled
                ? 'border-gray-200 bg-gray-50 text-gray-400 cursor-not-allowed'
                : 'border-gray-300 hover:border-blue-500 hover:bg-blue-50'
            }`}
            aria-label={t.label}
            title={disabled ? "This detachment doesn't allow consecutive day-off" : undefined}
          >
            <t.Icon className="h-4 w-4" aria-hidden="true" />
            <span className="text-sm font-semibold">{t.label}</span>
            <span className="text-xs text-gray-500">{t.hint}</span>
          </button>
        )
      })}
    </div>
  )
}

/** Backdrop + sizing wrapper for the bare RequestFormShell the four forms
 *  render (they don't bring their own modal chrome). Near-full-screen on
 *  mobile (p-2), centered card at >=sm. Clicking the backdrop closes. */
export function RequestFormOverlay({ children, onClose }: { children: ReactNode; onClose: () => void }) {
  return (
    <div
      // tap-ok: full-screen backdrop — click-anywhere-to-close, not a discrete tap target
      className="fixed inset-0 z-50 bg-black/40 flex items-start justify-center p-2 sm:p-4 overflow-y-auto"
      onClick={onClose}
    >
      <div className="w-full max-w-2xl my-auto" onClick={(e) => e.stopPropagation()}>
        {children}
      </div>
    </div>
  )
}
