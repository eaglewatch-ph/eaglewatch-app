// app/dashboard/admin/human-resources/experience/awards/page.tsx
import Link from 'next/link'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createAdminClient } from '@/lib/supabase/admin'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { TAP_MD } from '@/lib/ui/tap-target'
import { loadAwardsWorklist } from './data'
import { AwardsWorklistClient } from './AwardsWorklistClient'

export const metadata = { title: 'Experience — Awards' }


export const dynamic = 'force-dynamic'

export default async function AwardsWorklistPage() {
  await requireAdminSection('human-resources')
  const admin = createAdminClient()
  const worklist = await loadAwardsWorklist(admin)

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
      <header className="space-y-1">
        <Link
          href="/dashboard/admin/human-resources/experience"
          className={cn('text-sm text-gray-500 hover:text-gray-700 inline-flex items-center', TAP_MD)}
        >
          ← Experience
        </Link>
        <h1 className="text-2xl font-bold">Loyalty awards</h1>
        <p className="text-sm text-gray-500">
          Service-milestone anniversaries for the trailing 12 months — acknowledge each award once it has been issued.
        </p>
      </header>

      <AwardsWorklistClient today={worklist.today} months={worklist.months} rows={worklist.rows} />
    </div>
  )
}
