import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canEditSettings } from '@/lib/admin-rbac/access'
import SignatoriesEditor, { type Signatory } from './SignatoriesEditor'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export const metadata = { title: 'Promotion Order Settings' }


export default async function PromotionOrderSettingsPage() {
  await requireAdmin()
  const access = await getAdminAccess()
  const canEdit = canEditSettings(access)
  const supabase = await createClient()

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (supabase as any)
    .from('promotion_order_signatories')
    .select('id, role_label, name, title, sort_order')
    .order('sort_order', { ascending: true })

  type Row = Signatory & { sort_order: number }
  const rows = ((data ?? []) as Row[]).map(({ id, role_label, name, title }) => ({
    id, role_label, name, title,
  }))

  return (
    <div className="p-6 max-w-3xl">
      <div className="mb-4">
        <Link
          href="/dashboard/admin/settings"
          className={cn(TAP_MD, 'inline-flex items-center md:inline text-sm text-slate-500 hover:text-slate-800')}
        >
          ← App Settings
        </Link>
      </div>

      <h1 className="text-xl font-bold text-slate-900 mb-1">Promotion Order — Signatories</h1>
      <p className="text-sm text-slate-500 mb-5">
        Edit the names and titles that appear in the signature block of every
        Promotion Order (HTML preview + downloadable PDF). The order set here
        is the order they render top-to-bottom on the sheet.
      </p>

      <SignatoriesEditor initial={rows} canEdit={canEdit} />
    </div>
  )
}
