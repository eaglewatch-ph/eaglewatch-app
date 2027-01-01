// app/dashboard/admin/discipline-cases/overview/page.tsx
import { redirect } from 'next/navigation'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { requireDisciplineViewer } from '@/lib/admin-rbac/access'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import { getDoHomeScope } from '@/lib/dashboard/role-home/fetchers/discipline-officer/scope'
import { RoleHomeHeader } from '@/components/dashboard/role-home/RoleHomeHeader'
import { RoleHomeGrid } from '@/components/dashboard/role-home/RoleHomeGrid'
import { DoActionBar } from '@/components/disciplineofficer/DoActionBar'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

export const metadata = { title: 'Discipline Dashboard' }


export const dynamic = 'force-dynamic'

export default async function DisciplineDashboardPage() {
  // Kept on the page (not removed) so the exact discipline-viewer gate travels
  // with the relocated route per RBAC trap #1 (a relocation silently un-gates
  // unless the gate moves with it). The parent discipline-cases/layout.tsx
  // additionally gates the subtree on requireAdminSection('discipline').
  const gate = await requireDisciplineViewer()
  if (!gate.ok) redirect('/dashboard')

  const { access } = gate
  const supabase = await createClient()

  // Resolve viewer display name + DO home data in parallel.
  // Employees table is tried first (mirrors the SA home pattern); admins who
  // are not on the employee roster fall back to profiles.full_name, then the
  // sign-in email's prefix, then a generic greeting target.
  const [empRow, profileRow, user, scope] = await Promise.all([
    (supabase as any)
      .from('employees')
      .select('full_name')
      .eq('user_id', access.userId)
      .maybeSingle(),
    (supabase as any)
      .from('profiles')
      .select('full_name')
      .eq('id', access.userId)
      .maybeSingle(),
    getAuthUser(),
    getDoHomeScope({ months: 12 }),
  ])

  const empName: string | null = empRow?.data?.full_name ?? null
  const profData = profileRow?.data as { full_name?: string | null } | null | undefined
  const profName: string | null = profData?.full_name ?? null
  const emailPrefix: string | null = user?.email ? user.email.split('@')[0] : null
  const viewerName = empName ?? profName ?? emailPrefix ?? 'Discipline'

  const { kpis } = scope
  const statusPill: { label: string; tone: 'ok' | 'warn' | 'muted' } =
    kpis.needsActionStalled > 0
      ? { label: `${kpis.needsActionStalled} stalled`, tone: 'warn' }
      : kpis.needsAction > 0
        ? { label: `${kpis.needsAction} need action`, tone: 'warn' }
        : { label: 'All clear', tone: 'ok' }

  const ctx: RoleHomeContext = {
    role: 'discipline_officer',
    viewerUserId: access.userId,
    detachmentIds: [],
    employeeId: null,
    do: scope,
  }

  return (
    <div className={cn(WIDE_PAGE, 'py-4 sm:py-6 space-y-4')}>
      <RoleHomeHeader
        name={viewerName}
        roleLabel="Discipline Dashboard"
        statusPill={statusPill}
      />
      <DoActionBar />
      <RoleHomeGrid ctx={ctx} />
    </div>
  )
}
