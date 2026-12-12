import { redirect } from 'next/navigation'
import { getCurrentUserRoles } from '@/lib/settings/get-display-prefs'
import { roleHomePath } from '@/lib/settings/landing-options'

export const metadata = { title: 'Overview' }


// The old Overview stub is gone — every role now lands on its own home.
// Kept as a redirect (not deleted) because ~12 admin pages use
// redirect('/dashboard/overview') as their access-denied fallback.
export const dynamic = 'force-dynamic'

export default async function OverviewPage() {
  const roles = await getCurrentUserRoles()
  redirect(roleHomePath(roles))
}
