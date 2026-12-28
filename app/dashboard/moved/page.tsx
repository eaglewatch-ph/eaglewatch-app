// app/dashboard/moved/page.tsx
//
// Where a phone lands after moving from the old address (#397). Each address keeps its own sign-in, so on a shared
// phone this one may belong to someone else: the same account goes straight on, a different one is asked first.
// Inside /dashboard on purpose: middleware refreshes an expired session here and sends a signed-out visitor to
// /login?next=<this URL>, so whoever signs in lands on the same check. Not under /auth, which skips the session.

import { redirect } from 'next/navigation'
import { getAuthUser, getMyProfile } from '@/lib/auth'
import { accountTag } from '@/lib/auth/account-tag'
import { movedDestination, movedReturnPath } from '@/lib/moved-address'
import { HideBreadcrumbs } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import MovedQuestion from './MovedQuestion'

export const metadata = { title: 'Is this you?' }

export default async function MovedPage({ searchParams }: {
  searchParams: Promise<{ to?: string | string[]; who?: string | string[] }>
}) {
  const { to, who } = await searchParams
  if (typeof who !== 'string' || !/^[0-9a-f]{16}$/.test(who)) redirect('/dashboard')
  const user = await getAuthUser()
  if (!user) redirect('/login')
  const destination = movedDestination(to)
  if (accountTag(user.id) === who) redirect(destination)
  const profile = await getMyProfile()
  return (
    <>
      <HideBreadcrumbs />
      <MovedQuestion
        userId={user.id}
        name={profile?.full_name || user.email || 'another account'}
        to={destination}
        back={movedReturnPath(destination, who)}
      />
    </>
  )
}
