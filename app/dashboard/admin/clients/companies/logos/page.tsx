// app/dashboard/admin/clients/companies/logos/page.tsx
import { createClient } from '@/lib/supabase/server'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { cn } from '@/lib/utils'
import { DOCUMENT_PAGE } from '@/lib/ui/page-width'
import LogoManagerClient, { type LogoClient } from './LogoManagerClient'

export const metadata = { title: 'Logo Manager' }


export const dynamic = 'force-dynamic'

export default async function LogoManagerPage() {
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) {
    return <div className="p-6 text-sm text-red-600">You don&apos;t have permission to manage client logos.</div>
  }
  const supabase = await createClient()
  const { data } = await supabase
    .from('clients')
    .select('id, name, logo_url, logo_public, partner_since')
    .order('name')
  const clients = (data ?? []) as LogoClient[]

  return (
    <div className={cn(DOCUMENT_PAGE, 'py-6')}>
      <h1 className="mb-1 text-lg font-semibold text-gray-900">Client Logo Manager</h1>
      <p className="mb-4 text-sm text-gray-600">
        Upload brand logos for each client — they appear on the client list, the map&apos;s company
        filter, the client signing portal, and the upcoming showcase map. Clients without a logo get a
        colored-initials monogram automatically. &ldquo;OK for public pages&rdquo; records the client&apos;s
        consent before a logo can ever appear on public-facing surfaces.
      </p>
      <LogoManagerClient initial={clients} />
    </div>
  )
}
