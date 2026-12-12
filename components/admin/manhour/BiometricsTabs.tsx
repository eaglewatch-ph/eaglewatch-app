// components/admin/manhour/BiometricsTabs.tsx — Audit | Trends switch shared by
// the admin Biometrics Audit list and Crosscheck Trends pages. Same segmented
// control the supervisor portal's Audits | Trends pair uses.
import Link from 'next/link'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { BIOMETRICS_AUDIT_PATH, CROSSCHECK_TRENDS_PATH } from '@/lib/manhour/biometrics-links'

const TABS = [
  { key: 'audit', label: 'Audit', href: BIOMETRICS_AUDIT_PATH },
  { key: 'trends', label: 'Trends', href: CROSSCHECK_TRENDS_PATH },
] as const

export function BiometricsTabs({ active }: { active: (typeof TABS)[number]['key'] }) {
  return (
    <nav aria-label="Biometrics" className="mb-4 inline-flex overflow-hidden rounded-md border border-gray-200 text-sm">
      {TABS.map((t) =>
        t.key === active ? (
          <span key={t.key} aria-current="page" className={`inline-flex items-center bg-indigo-600 px-3 py-1 text-white ${TAP_ALWAYS}`}>{t.label}</span>
        ) : (
          <Link key={t.key} href={t.href} className={`inline-flex items-center px-3 py-1 text-gray-700 hover:bg-gray-50 ${TAP_ALWAYS}`}>{t.label}</Link>
        ),
      )}
    </nav>
  )
}
