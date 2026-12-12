// app/dashboard/page.tsx
import { redirect } from 'next/navigation'
import { getDisplayPrefs, getCurrentUserRoles } from '@/lib/settings/get-display-prefs'
import { resolveLandingPath } from '@/lib/settings/landing-options'
import { withQueryParam } from '@/lib/safe-redirect'

export const metadata = { title: 'Dashboard' }


/** Flash keys are map lookups in components/FlashToast.tsx, never rendered as
 *  text. Bound the shape anyway so this redirect can't reflect arbitrary
 *  caller-supplied junk into the landing URL. */
const FLASH_KEY = /^[a-z0-9_]{1,64}$/i

export default async function DashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ flash?: string | string[] }>
}) {
  const [{ defaultLandingPath }, roles, sp] = await Promise.all([
    getDisplayPrefs(),
    getCurrentUserRoles(),
    searchParams,
  ])
  // resolveLandingPath validates against the curated whitelist + role access
  // and falls back to the caller's role home (open-redirect guard).
  const dest = resolveLandingPath(defaultLandingPath, roles)

  // This page is a pure redirect, so a ?flash= arriving here died at the door —
  // every submit that landed on /dashboard confirmed nothing. Carry it to the
  // page the user actually ends up on.
  const raw = Array.isArray(sp.flash) ? sp.flash[0] : sp.flash
  redirect(raw && FLASH_KEY.test(raw) ? withQueryParam(dest, 'flash', raw) : dest)
}
