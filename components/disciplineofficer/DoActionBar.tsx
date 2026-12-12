// components/disciplineofficer/DoActionBar.tsx
//
// Non-sticky desktop action bar for the Discipline dashboard.
// Discipline is an office surface (not mobile), so this renders inline — no
// fixed bottom bar. Mirrors the pill-button row used across admin pages.

import Link from 'next/link'

const btn =
  'inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-4 py-1.5 text-sm font-medium text-slate-700 shadow-sm transition-colors hover:bg-slate-50 hover:text-slate-900'

export function DoActionBar() {
  return (
    <nav aria-label="Discipline quick actions" className="flex flex-wrap gap-2">
      <Link href="/dashboard/admin/discipline-cases" className={btn}>
        Open Discipline Cases
      </Link>
      <Link href="/dashboard/admin/manhour/biometrics" className={btn}>
        Biometrics Audit
      </Link>
    </nav>
  )
}
