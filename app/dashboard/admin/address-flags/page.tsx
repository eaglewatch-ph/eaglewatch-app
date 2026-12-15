import { requireAdmin } from '@/lib/auth'
import { PageHeading } from '@/components/ui/page-heading'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { normalizeFlagsView } from '@/lib/accessibility/config'
import AddressFlagsView from '@/components/accessibility/address-flags/AddressFlagsView'

export const metadata = { title: 'Address flags' }

// The Address flags queue for ANY active admin (owner 2026-12-05), outside the Deployment layout: an admin whose classification hides Deployment cannot
// reach the Accessibility tab, and the new-flag notification links here. It renders the same panel as that tab.
export default async function AddressFlagsPage({ searchParams }: { searchParams?: Promise<{ view?: string; page?: string; field?: string }> }) {
  await requireAdmin()
  const sp = (await searchParams) ?? {}
  return (
    <div className={cn(WIDE_PAGE, 'space-y-4 py-4 sm:py-6')}>
      <PageHeading title="Address flags" caption="Guard addresses a supervisor flagged, and updates nobody could check in time." />
      <AddressFlagsView basePath="/dashboard/admin/address-flags" baseParams={{}} view={normalizeFlagsView(sp.view)} pageRaw={sp.page} fieldRaw={sp.field} />
    </div>
  )
}
