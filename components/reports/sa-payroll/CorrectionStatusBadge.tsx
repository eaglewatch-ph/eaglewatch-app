// components/reports/sa-payroll/CorrectionStatusBadge.tsx
// The status chip for a sound-off correction row, shared by the admin history list (CorrectionHistory) and the SA's "My requests" list so the two cannot drift.
// No hooks, no 'use client': renders the same in server and client trees.
import type { CorrectionStatus } from '@/lib/sa-payroll/corrections/history'   // type only: erased at build, history.ts stays server-only

const BADGE: Record<CorrectionStatus, { text: string; cls: string }> = {
  requested: { text: 'Waiting for review', cls: 'bg-amber-50 text-amber-900' },
  applied: { text: 'Applied', cls: 'bg-green-50 text-green-800' },
  rejected: { text: 'Declined', cls: 'bg-red-50 text-red-800' },
  cancelled: { text: 'Withdrawn', cls: 'bg-gray-100 text-gray-700' },
  reverted: { text: 'Reverted', cls: 'bg-gray-100 text-gray-700' },
}

export default function CorrectionStatusBadge({ status }: { status: CorrectionStatus }) {
  const b = BADGE[status]
  return <span className={`rounded-full px-2 py-0.5 ${b.cls}`}>{b.text}</span>
}
