'use client'

// components/shortcuts/ModKey.tsx
//
// The modifier key as printed on this device, as a component. Detection, the
// server/first-render 'Ctrl' and the hydration reasoning live in lib/ui/platform.

import { formatModChord, usePlatformModKey } from '@/lib/ui/platform'

/** The modifier alone ('⌘' / 'Ctrl'), or — with `then` — the whole chord
 *  ('⌘K' / 'Ctrl+K'). */
export function ModKey({ then }: { then?: string }) {
  const mod = usePlatformModKey()
  return <>{then === undefined ? mod : formatModChord(mod, then)}</>
}
