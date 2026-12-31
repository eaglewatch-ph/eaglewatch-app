import Link from 'next/link'
import { requireAdmin } from '@/lib/auth'
import { PageHeading } from '@/components/ui/page-heading'
import { DOCUMENT_PAGE } from '@/lib/ui/page-width'
import { cn } from '@/lib/utils'

export const metadata = { title: 'Master lists' }


const SECTIONS = [
  { href: '/dashboard/admin/clients/companies',             label: 'Clients',             description: 'Manage client accounts' },
  { href: '/dashboard/admin/master-lists/stores',           label: 'Manpower',            description: 'Guard slots and duty per site' },
  { href: '/dashboard/admin/master-lists/store-types',         label: 'Store types',         description: 'Define store categories' },
  { href: '/dashboard/admin/clients/batches',             label: 'Batches',             description: 'Payroll + billing batch schedules' },
  { href: '/dashboard/admin/clients/detachments',         label: 'Detachments',         description: 'All detachments (standard + single post)' },
  { href: '/dashboard/admin/human-resources/employees',                        label: 'Employees',           description: 'Guards, supervisors, SAs with status breakdown' },
]

export default async function MasterListsIndexPage() {
  await requireAdmin()

  return (
    <div className={cn(DOCUMENT_PAGE, 'py-6 space-y-6')}>
      <PageHeading title="Master lists" caption="Manage the core reference data for the app." />
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        {SECTIONS.map((s) => (
          // tap-ok: already ≥44px at every width — a `block` card with `p-4`
          // padding around a title + description, comfortably taller than 44px
          <Link
            key={s.href}
            href={s.href}
            className="block min-w-0 rounded-lg border bg-card p-4 transition-colors hover:bg-muted"
          >
            <p className="font-semibold mb-1">{s.label}</p>
            <p className="text-sm text-muted-foreground">{s.description}</p>
          </Link>
        ))}
      </div>
    </div>
  )
}
