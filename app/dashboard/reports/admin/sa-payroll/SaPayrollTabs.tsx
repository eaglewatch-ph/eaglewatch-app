// app/dashboard/reports/admin/sa-payroll/SaPayrollTabs.tsx
//
// The four admin SA-payroll views as one tab bar (Approval queue · Compliance · Open duties · Corrections). Server-safe: plain
// links, no hooks — the four pages render it, so the nav cannot drift between them.

import Link from 'next/link'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { CORRECTIONS_PAGE_PATH } from '@/lib/sa-payroll/corrections/links'

export type SaPayrollTab = 'queue' | 'compliance' | 'open-duties' | 'corrections'

const TABS: { key: SaPayrollTab; href: string; label: string }[] = [
  { key: 'queue', href: '/dashboard/reports/admin/sa-payroll', label: 'Approval queue' },
  { key: 'compliance', href: '/dashboard/reports/admin/sa-payroll/compliance', label: 'Compliance' },
  { key: 'open-duties', href: '/dashboard/reports/admin/sa-payroll/open-duties', label: 'Open duties' },
  { key: 'corrections', href: CORRECTIONS_PAGE_PATH, label: 'Corrections' },
]

/** A count badge shows only for a known, positive number: null / undefined is unknown (not zero) and 0 needs no badge. */
const badge = (n: number | null | undefined): string => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? ` (${n})` : '')

export default function SaPayrollTabs({ active, counts }: { active: SaPayrollTab; counts?: { corrections?: number | null } }) {
  return (
    <nav className="flex gap-2 overflow-x-auto border-b border-gray-200" aria-label="SA payroll views">
      {TABS.map((t) => {
        const label = t.key === 'corrections' ? `${t.label}${badge(counts?.corrections)}` : t.label
        return t.key === active ? (
          <span key={t.key} aria-current="page" className="whitespace-nowrap border-b-2 border-gray-900 px-3 py-2 text-sm text-gray-900">
            {label}
          </span>
        ) : (
          <Link
            key={t.key}
            href={t.href}
            className={cn('inline-flex items-center whitespace-nowrap border-b-2 border-transparent px-3 py-2 text-sm text-gray-600 hover:text-gray-900', TAP_MD)}
          >
            {label}
          </Link>
        )
      })}
    </nav>
  )
}
