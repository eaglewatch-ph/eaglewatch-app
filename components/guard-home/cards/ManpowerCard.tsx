import { CardShell } from '@/components/dashboard/CardShell'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

// Entry point to the guard's read-only view of their Security Assistant's Manpower. No data of its own: the page does
// the (names-only) reads, so the home stays as cheap as it was. An admin previewing a guard (?as=) lands on that guard's
// Manpower, not their own.
export default function ManpowerCard({ ctx }: { ctx: RoleHomeContext }) {
  const href = ctx.previewEmployeeId
    ? `/dashboard/reports/guard/manpower?as=${encodeURIComponent(ctx.previewEmployeeId)}`
    : '/dashboard/reports/guard/manpower'
  return (
    <CardShell cardKey="gd-manpower" title="SA manpower" subtitle="Who is posted at your SA's stores"
      viewAllHref={href} viewAllLabel="Open manpower →">
      <p className="text-sm text-slate-600">See each store&apos;s guards, reliever and vacancies. View only.</p>
    </CardShell>
  )
}
