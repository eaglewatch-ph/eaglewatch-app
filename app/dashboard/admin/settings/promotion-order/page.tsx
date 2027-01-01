import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canEditSettings } from '@/lib/admin-rbac/access'
import SignatoriesEditor, { type Signatory } from './SignatoriesEditor'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export const metadata = { title: 'Promotion Order Settings' }


export default async function PromotionOrderSettingsPage() {
  await requireAdmin()
  const access = await getAdminAccess()
  const canEdit = canEditSettings(access)
  const supabase = await createClient()

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error, status } = await (supabase as any)
    .from('promotion_order_signatories')
    .select('id, role_label, name, title, sort_order')
    // The order the save function compares in.
    .order('sort_order', { ascending: true })
    .order('created_at', { ascending: true })
    .order('id', { ascending: true })
  // A list that did not load must not look empty: a save from it would be a different list.
  const failed = !!error || status === 0
  if (failed) console.error('[promotion-order] could not read the signatories', { error })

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

      {failed
        ? <LoadFailedAlert what="the signatories" />
        : <SignatoriesEditor initial={rows} canEdit={canEdit} />}
    </div>
  )
}
