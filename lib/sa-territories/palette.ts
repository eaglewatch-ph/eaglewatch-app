// Deterministic SA colours. Same set of employee ids -> same colours, whatever
// the input order. Greys are reserved for non-SA buckets and never handed out.

import type { StoreAssignee } from './types'

export const UNASSIGNED_COLOR = '#9ca3af'
/** Grey-violet used for "TBD" SAs not yet in the app. */
export const TBD_COLOR = '#8e86a8'
/** Darker neutral for stores that need review (no single SA to colour by). */
export const NEEDS_REVIEW_COLOR = '#4b5563'

/**
 * "Colour by unfilled posts" pins: the hex of the success-solid (green-700), warning-icon (amber-600) and danger-fg
 * (red-700) tokens (the PNG canvas cannot read CSS variables), grey for unknown. The labels carry the meaning, so the
 * legend never rests on colour alone.
 */
export const UNFILLED_LEGEND = [
  { bucket: 'none', label: '0 unfilled posts', color: '#008236' },
  { bucket: 'one', label: '1 unfilled post', color: '#e17100' },
  { bucket: 'many', label: '2 or more unfilled posts', color: '#c10007' },
  { bucket: 'unknown', label: 'Not available', color: UNASSIGNED_COLOR },
] as const

export type UnfilledBucket = (typeof UNFILLED_LEGEND)[number]['bucket']

export function unfilledBucket(count: number | null): UnfilledBucket {
  if (count === null) return 'unknown'
  return count <= 0 ? 'none' : count === 1 ? 'one' : 'many'
}

export function unfilledColor(count: number | null): string {
  const bucket = unfilledBucket(count)
  return UNFILLED_LEGEND.find((e) => e.bucket === bucket)!.color
}

const BASE_HUES = 12
// Stepping by 150 degrees visits 12 distinct 30-degree slots and keeps
// neighbouring ids far apart on the wheel.
const HUE_STEP = 150
// Lightness per lap round the wheel, so SAs beyond the 12th stay distinguishable.
const LAP_LIGHTNESS = [44, 62, 31, 74]
const SATURATION = 72

function hslToHex(h: number, s: number, l: number): string {
  const sat = s / 100
  const lig = l / 100
  const a = sat * Math.min(lig, 1 - lig)
  const channel = (n: number) => {
    const k = (n + h / 30) % 12
    const v = lig - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))
    return Math.round(v * 255)
      .toString(16)
      .padStart(2, '0')
  }
  return `#${channel(0)}${channel(8)}${channel(4)}`
}

/** Hue in degrees (0-360) of a #rrggbb colour. */
export function hueOf(hex: string): number {
  const r = parseInt(hex.slice(1, 3), 16) / 255
  const g = parseInt(hex.slice(3, 5), 16) / 255
  const b = parseInt(hex.slice(5, 7), 16) / 255
  const max = Math.max(r, g, b)
  const d = max - Math.min(r, g, b)
  if (d === 0) return 0
  let h: number
  if (max === r) h = ((g - b) / d) % 6
  else if (max === g) h = (b - r) / d + 2
  else h = (r - g) / d + 4
  return (h * 60 + 360) % 360
}

/** employeeId -> colour, assigned by position in the sorted, de-duplicated id list. */
export function buildPalette(employeeIds: readonly string[]): Map<string, string> {
  const sorted = [...new Set(employeeIds)].sort()
  const palette = new Map<string, string>()
  sorted.forEach((id, i) => {
    const slot = i % BASE_HUES
    const lap = Math.floor(i / BASE_HUES)
    const hue = (slot * HUE_STEP) % 360
    const lightness = LAP_LIGHTNESS[lap % LAP_LIGHTNESS.length]
    palette.set(id, hslToHex(hue, SATURATION, lightness))
  })
  return palette
}

export function colorForAssignee(palette: ReadonlyMap<string, string>, assignee: StoreAssignee): string {
  switch (assignee.kind) {
    case 'sa':
      return palette.get(assignee.employeeId) ?? UNASSIGNED_COLOR
    case 'label':
      return TBD_COLOR
    case 'needs_review':
      return NEEDS_REVIEW_COLOR
    case 'unassigned':
      return UNASSIGNED_COLOR
  }
}
