import { createClient } from '@/lib/supabase/server'
import { CardShell } from '@/components/dashboard/CardShell'
import { getMyUirs } from '@/lib/dashboard/role-home/fetchers/guard/uirs'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

export default async function UirsCard({ ctx }: { ctx: RoleHomeContext }) {
  const supabase = await createClient()
  const u = await getMyUirs(supabase, ctx.viewerUserId)
  // In super-admin preview, this reads the admin's own UIRs (RLS-self), not the
  // subject guard's — flag it in the subtitle so the previewer isn't misled.
  const subtitle = ctx.previewEmployeeId ? 'for revision (your data)' : 'for revision'
  return (
    <CardShell cardKey="gd-uirs" title="My UIRs" subtitle={subtitle}
      heroNum={u.forRevision} severity={u.forRevision > 0 ? 'warn' : 'ok'}
      viewAllHref="/dashboard/reports/guard/uir">
      <p className="text-sm text-slate-600">{u.total} filed · {u.pending} pending review</p>
    </CardShell>
  )
}
