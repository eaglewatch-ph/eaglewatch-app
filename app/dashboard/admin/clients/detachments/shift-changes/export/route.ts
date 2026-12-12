// app/dashboard/admin/clients/detachments/shift-changes/export/route.ts
//
// Legacy CSV link: the export moved with the page to /dashboard/admin/clients/idof/shift-changes/export. Same 'clients' gate, then a
// redirect that carries every query param (the real handler re-checks access).
import { NextRequest } from 'next/server'
import { redirect } from 'next/navigation'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { qs } from '../../../idof/tabs'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
  await requireAdminSection('clients')
  redirect(`/dashboard/admin/clients/idof/shift-changes/export${qs(Object.fromEntries(req.nextUrl.searchParams))}`)
}
