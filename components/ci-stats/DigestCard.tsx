import Link from 'next/link'
import { Card, CardContent } from '@/components/ui/card'
import { TAP_MD } from '@/lib/ui/tap-target'
export function DigestCard({ isAdmin }: { isAdmin: boolean }) {
  return (
    <Card className="min-w-0"><CardContent className="grid gap-2 p-4 text-sm text-gray-700">
      <h3 className="flex items-center gap-2 text-[13px] font-semibold text-gray-700">Morning digest <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-bold uppercase text-emerald-700">07:00 PHT</span></h3>
      <p>Every day at 07:00 PHT the operations admins get this board by email: open past target, awaiting email, CCTV outstanding, one line per case. Sent only when something is outstanding. Each owner with a case past target gets their own copy.</p>
      {isAdmin && <Link href="/dashboard/admin/notifications/settings" className={`${TAP_MD} inline-flex items-center text-xs font-medium text-blue-700 hover:underline`}>Recipients and channels → Notification rules (organisation)</Link>}
    </CardContent></Card>
  )
}
