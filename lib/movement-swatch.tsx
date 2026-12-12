// Solid colour square for the movement-type / status dropdowns and form
// legends. The square colour is the SAME as the soft status pill's dot, pulled
// from the single shared map (`lib/status-pill-colors.ts`), so the picker
// preview always matches the pill the row will render.

import { statusPillColors } from '@/lib/status-pill-colors'

/** `bg-*` class for a movement-type / status swatch — the shared pill dot colour. */
export function movementSwatchBg(value: string | null | undefined): string {
  return statusPillColors(value).dot
}

export function MovementSwatch({
  value,
  size = 'sm',
}: {
  value: string | null | undefined
  size?: 'sm' | 'md'
}) {
  const dim = size === 'md' ? 'w-4 h-4' : 'w-3.5 h-3.5'
  return <span className={`inline-block ${dim} rounded-sm ${movementSwatchBg(value)}`} />
}
