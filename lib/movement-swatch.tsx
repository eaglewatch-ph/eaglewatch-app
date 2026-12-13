// Solid colour square for the movement-type / status dropdowns and form
// legends. The square colour is the solid fill of the status badge's tone,
// from the single tone map (`lib/employee-status-tone.ts`), so the picker
// preview always matches the badge the row will render.

import { employeeStatusDotClass } from '@/lib/employee-status-tone'

/** `bg-*` class for a movement-type / status swatch — the badge tone's solid fill. */
export function movementSwatchBg(value: string | null | undefined): string {
  return employeeStatusDotClass(value)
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
