// lib/experience/window.ts
// Date-range window resolution shared by the Experience page and its CSV export route.
// Presets 7d/14d/30d (default 30d); a custom from+to pair wins over the preset.

const PRESET_DAYS: Record<string, number> = { '7d': 7, '14d': 14, '30d': 30 }

export function experienceWindow(
  today: string,
  opts: { from?: string | null; to?: string | null; preset?: string | null },
): { start: string; end: string; label: string } {
  const { from, to, preset } = opts
  if (from && to) return { start: from, end: to, label: `${from} → ${to}` }
  const days = PRESET_DAYS[preset ?? '30d'] ?? 30
  const [y, m, d] = today.split('-').map(Number)
  const start = new Date(Date.UTC(y, m - 1, d - (days - 1), 12)).toISOString().slice(0, 10)
  return { start, end: today, label: `Last ${days} days` }
}
