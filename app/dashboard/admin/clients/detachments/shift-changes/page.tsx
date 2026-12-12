// app/dashboard/admin/clients/detachments/shift-changes/page.tsx
//
// Shift-Time Changes moved into the IDOF Command Center hub (/dashboard/admin/clients/idof/shift-changes). Old bookmarks and
// notification links land here and are forwarded with every query param intact. Gate ('clients') comes from
// ../layout.tsx, so a viewer who could not open the old page still cannot learn anything from this redirect.
import { redirect } from 'next/navigation'
import { qs } from '../../idof/tabs'

export const dynamic = 'force-dynamic'

export default async function LegacyShiftChangesRedirect({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  redirect(`/dashboard/admin/clients/idof/shift-changes${qs(await searchParams)}`)
}
