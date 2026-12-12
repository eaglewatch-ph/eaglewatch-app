'use client'
import type { FindingKind, FindingSeverity } from '@/lib/post-inspections/findings'
import type { FindingStatus } from '@/lib/post-inspections/load-findings'
import { KIND_LABELS } from '@/lib/post-inspections/findings'
export { KIND_LABELS }

export function SeverityChip({ severity }: { severity: FindingSeverity }) {
  const cls = severity === 'serious' ? 'bg-rose-100 text-rose-700' : 'bg-amber-100 text-amber-700'
  return <span className={`inline-flex rounded px-1.5 py-0.5 text-xs font-medium ${cls}`}>{severity}</span>
}

export function KindChip({ kind }: { kind: FindingKind }) {
  return <span className="inline-flex rounded bg-stone-100 px-1.5 py-0.5 text-xs text-stone-700">{KIND_LABELS[kind]}</span>
}

export function StatusPill({ status }: { status: FindingStatus }) {
  const map: Record<FindingStatus, string> = {
    open: 'bg-rose-50 text-rose-600', reviewed: 'bg-blue-100 text-blue-700', resolved: 'bg-emerald-100 text-emerald-700',
  }
  return <span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${map[status]}`}>{status}</span>
}
