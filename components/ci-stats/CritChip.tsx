// Criticality: a number on a light → dark blue ramp; the severe chip sits on the
// darker accent ink so white text passes 4.5:1 (spec §7, §13).
export function CritChip({ value }: { value: number | null }) {
  if (value == null) return <span className="text-gray-400">—</span>
  const bg = value >= 9 ? '#1e3a8a' : value >= 7 ? '#1d4ed8' : value >= 4 ? '#93c5fd' : '#dbeafe'
  const fg = value >= 7 ? '#fff' : '#1e3a8a'
  return <span title={`Criticality ${value} of 10`} style={{ background: bg, color: fg }} className="inline-flex h-6 min-w-6 items-center justify-center rounded px-1 text-xs font-bold tabular-nums">{value}</span>
}
