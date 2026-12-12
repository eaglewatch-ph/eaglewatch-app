// components/dashboard/SourceStatusChip.tsx
// 12px (text-xs): the app-wide text floor. `desc` is the hover title; leave it out wherever a popover or a
// visible note already says the same thing (a native tooltip would pop over its own popover).
// The shared source/readiness pill used by the statistics tables, the
// Overview tiles, and any other dashboard surface that wants one —
// originally extracted from KpiTableView's AppDataChip so badge systems
// cannot drift apart. No hooks, no directives: server and client
// components both import it.

export type ChipTone = 'emerald' | 'indigo' | 'amber' | 'gray' | 'slate' | 'sky'

const TONE_CLASS: Record<ChipTone, string> = {
  emerald: 'border-emerald-200 bg-emerald-50 text-emerald-700',
  indigo: 'border-indigo-200 bg-indigo-50 text-indigo-700',
  amber: 'border-amber-200 bg-amber-50 text-amber-700',
  gray: 'border-gray-200 bg-gray-100 text-gray-500',
  slate: 'border-slate-200 bg-slate-100 text-slate-600',
  sky: 'border-sky-200 bg-sky-50 text-sky-700',
}

export function SourceStatusChip({
  label,
  desc,
  tone,
}: {
  label: string
  desc?: string
  tone: ChipTone
}) {
  return (
    <span
      className={`inline-flex items-center whitespace-nowrap rounded-full border px-1.5 py-px text-xs font-medium not-italic ${TONE_CLASS[tone]}`}
      title={desc || undefined}
    >
      {label}
    </span>
  )
}
