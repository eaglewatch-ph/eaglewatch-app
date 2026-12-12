import { cn } from '@/lib/utils'
/** One bullet: bands poor / ok / good behind a value bar and a target marker. Values 0–1. */
export function Bullet({ label, value, target, format }: { label: string; value: number | null; target: number; format: (v: number) => string }) {
  const v = value ?? 0
  // A null value is NOT a zero: no bar is drawn for it, and it is neither met nor
  // missed. `v` exists only so the width arithmetic has a number.
  const na = value == null
  const met = !na && v >= target
  return (
    <div className="grid grid-cols-[minmax(0,180px)_1fr_120px] items-center gap-2 text-[13px]" role="img"
      // "met" / "not met" in words. The colour says it to everyone else; without
      // this the label read out two numbers and left the comparison to be done.
      aria-label={`${label}: ${na ? `no data for this filter, so its target of ${format(target)} is neither met nor missed` : `${format(v)} against a target of ${format(target)}, ${met ? 'met' : 'not met'}`}`}>
      <span>{label}</span>
      <span className="relative h-5 overflow-hidden rounded bg-[linear-gradient(to_right,#fee2e2_0,#fee2e2_50%,#fef3c7_50%,#fef3c7_80%,#dcfce7_80%)]">
        {/* A missed target was bg-gray-700, which reads as "no opinion" sitting on
            top of a red/amber/green track — the one state the track is there to
            call out was the one drawn in neutral. Amber, like the uir-stats bullet
            and like every other missed figure on both dashboards. */}
        <span className={cn('absolute inset-y-1 left-0 rounded-sm', met ? 'bg-emerald-700' : 'bg-amber-600')} style={{ width: `${Math.min(100, v * 100)}%`, display: na ? 'none' : undefined }} />
        <span className="absolute inset-y-0 w-0.5 bg-gray-900" style={{ left: `calc(${Math.min(100, target * 100)}% - 1px)` }} title={`target ${format(target)}`} />
      </span>
      <span className="tabular-nums"><b>{value == null ? '—' : format(v)}</b> <small className="text-gray-500">target {format(target)}</small></span>
    </div>
  )
}
