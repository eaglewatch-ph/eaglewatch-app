export const MODE_OPTIONS = [
  'Walking',
  'Bicycle',
  'Tricycle',
  'Jeep',
  'Personal Motorcycle',
  'Personal Vehicle',
] as const

export type ModeOption = typeof MODE_OPTIONS[number]

const OPTION_LOOKUP = new Map(MODE_OPTIONS.map((o) => [o.toLowerCase(), o]))

export type ModeSelection = {
  selected: ModeOption[]
  other: string
}

// Parse a stored mode_of_transportation string into checkbox state. Existing
// free-text values from before this widget existed are preserved as the
// "Other" custom value so they don't silently disappear on first save.
export function parseModes(value: string | null | undefined): ModeSelection {
  const text = (value ?? '').trim()
  if (!text) return { selected: [], other: '' }

  const parts = text.split(',').map((p) => p.trim()).filter(Boolean)
  const selected: ModeOption[] = []
  const seen = new Set<ModeOption>()
  const otherParts: string[] = []

  for (const part of parts) {
    const stripped = part.replace(/^other\s*:\s*/i, '').trim()
    const matched = OPTION_LOOKUP.get(stripped.toLowerCase())
    if (matched && stripped.toLowerCase() === part.toLowerCase()) {
      // Plain known option
      if (!seen.has(matched)) { seen.add(matched); selected.push(matched) }
    } else if (/^other\s*:/i.test(part)) {
      if (stripped) otherParts.push(stripped)
    } else if (matched) {
      if (!seen.has(matched)) { seen.add(matched); selected.push(matched) }
    } else {
      otherParts.push(part)
    }
  }

  return { selected, other: otherParts.join(', ') }
}

// Serialize back to the canonical comma-joined string. Selected options are
// emitted in the canonical MODE_OPTIONS order so the diff against the prior
// snapshot stays stable regardless of click order.
export function serializeModes(sel: ModeSelection): string {
  const ordered = MODE_OPTIONS.filter((o) => sel.selected.includes(o))
  const out: string[] = [...ordered]
  const other = sel.other.trim()
  if (other) out.push(`Other: ${other}`)
  return out.join(', ')
}
