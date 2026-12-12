import { requireAdminSection, requireSectionEdit } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { PlacementFinderClient } from './PlacementFinderClient'

export const metadata = { title: 'Placement Finder' }


export default async function PlacementFinderPage({ searchParams }: { searchParams: Promise<{ employeeId?: string }> }) {
  await requireAdminSection('human-resources')
  const edit = await requireSectionEdit('human-resources')
  const { employeeId } = await searchParams

  let employeeLabel: string | null = null
  if (employeeId) {
    const supabase = await createClient()
    const { data } = await (supabase as any).from('employees').select('full_name').eq('id', employeeId).maybeSingle()
    employeeLabel = data?.full_name ?? null
  }

  return (
    <div className={`${WIDE_PAGE} py-6 space-y-4`}>
      <div>
        <h1 className="text-xl font-semibold">Placement Finder</h1>
        <p className="text-sm text-gray-500">Find the nearest sites with real hiring need and screen credentials against each site&apos;s criteria.</p>
      </div>
      <PlacementFinderClient canEdit={edit.ok} initialEmployeeId={employeeId ?? null} initialEmployeeLabel={employeeLabel} />
    </div>
  )
}
