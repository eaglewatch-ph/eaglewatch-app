import Link from 'next/link'
import { requireAdmin } from '@/lib/auth'

export const metadata = { title: 'Master Lists' }


const SECTIONS = [
  { href: '/dashboard/admin/clients/companies',             label: 'Clients',             description: 'Manage client accounts' },
  { href: '/dashboard/admin/master-lists/store-types',         label: 'Store Types',         description: 'Define store categories' },
  { href: '/dashboard/admin/clients/batches',             label: 'Batches',             description: 'Payroll + billing batch schedules' },
  { href: '/dashboard/admin/clients/detachments',         label: 'Detachments',         description: 'All detachments (standard + single post)' },
  { href: '/dashboard/admin/human-resources/employees',                        label: 'Employees',           description: 'Guards, supervisors, SAs with status breakdown' },
]

export default async function MasterListsIndexPage() {
  await requireAdmin()

  return (
    <div className="p-6">
      <h1 className="text-xl font-bold text-gray-900 mb-1">Headquarters</h1>
      <p className="text-sm text-gray-500 mb-6">Manage the core reference data for the app.</p>
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        {SECTIONS.map((s) => (
          // tap-ok: already ≥44px at every width — a `block` card with `p-5`
          // padding around a title + description, comfortably taller than 44px
          <Link
            key={s.href}
            href={s.href}
            className="block bg-white rounded-xl border border-gray-200 p-5 hover:border-blue-300 hover:shadow-sm transition-all"
          >
            <p className="font-semibold text-gray-900 mb-1">{s.label}</p>
            <p className="text-sm text-gray-500">{s.description}</p>
          </Link>
        ))}
      </div>
    </div>
  )
}
