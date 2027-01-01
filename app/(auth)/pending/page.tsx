import { createAdminClient } from '@/lib/supabase/admin'
import { getAuthUser } from '@/lib/auth'
import { redirect } from 'next/navigation'
import Link from 'next/link'
import SignOutButton from './SignOutButton'
import CheckAgain from './CheckAgain'
import GuideOfflineSeeder from '@/components/offline/GuideOfflineSeeder'
import type { Profile } from '@/types/auth'
import { TAP_MD } from '@/lib/ui/tap-target'

export const metadata = { title: 'Account Pending' }


export default async function PendingPage() {
  const user = await getAuthUser()
  if (!user) redirect('/login')

  // The person's own sign-up answers, read by the server: only ever by the session's own id.
  const { data: profile } = await createAdminClient()
    .from('profiles')
    .select('profile_form_submitted_at, status, guard_code_input, first_name, middle_name, last_name, suffix, contact_number')
    .eq('id', user.id)
    .maybeSingle<Pick<Profile, 'profile_form_submitted_at' | 'status' | 'guard_code_input' | 'first_name' | 'middle_name' | 'last_name' | 'suffix' | 'contact_number'>>()
  const submitted = !!profile?.profile_form_submitted_at
  // 'inactive' = the account was deactivated (e.g. the linked guard was
  // offboarded — dismissed/resigned/backout/awol_permanent/deceased). That's
  // a different state from a brand-new signup awaiting approval, so show a
  // distinct message rather than "Awaiting approval".
  const deactivated = profile?.status === 'inactive'
  const fullName = [profile?.first_name, profile?.middle_name, profile?.last_name, profile?.suffix]
    .map((p) => (p ?? '').trim()).filter(Boolean).join(' ')

  if (deactivated) {
    return (
      <div className="min-h-dvh flex items-center justify-center bg-gray-50">
        {/* A deactivated user lands here, never on the dashboard layout: revalidating revokes their saved guide copy (#2428). */}
        <GuideOfflineSeeder />
        <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-10 w-full max-w-sm text-center">
          <div className="w-12 h-12 bg-rose-100 rounded-full flex items-center justify-center mx-auto mb-4">
            <svg className="w-6 h-6 text-rose-600" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M18.364 18.364A9 9 0 005.636 5.636m12.728 12.728A9 9 0 015.636 5.636m12.728 12.728L5.636 5.636" />
            </svg>
          </div>
          <h1 className="text-xl font-bold text-gray-900 mb-2">Account deactivated</h1>
          <p className="text-sm text-gray-500 mb-8">
            Access for {user!.email} has been turned off because this account is no longer
            tied to an active employee. If you believe this is a mistake, please contact
            your supervisor or the admin team.
          </p>
          <SignOutButton label="Sign out" />
        </div>
      </div>
    )
  }

  return (
    <div className="min-h-dvh flex items-center justify-center bg-gray-50">
      <GuideOfflineSeeder />
      <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-10 w-full max-w-sm text-center">
        <div className="w-12 h-12 bg-yellow-100 rounded-full flex items-center justify-center mx-auto mb-4">
          <svg className="w-6 h-6 text-yellow-600" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
          </svg>
        </div>
        <h1 className="text-xl font-bold text-gray-900 mb-2">Awaiting approval</h1>
        {submitted ? (
          <p className="text-sm text-gray-500 mb-8">
            Thanks — we&apos;ve received your details for {user!.email}. An admin will review them
            and link your account shortly. You&apos;ll be able to sign in to the dashboard once
            that&apos;s done.
          </p>
        ) : (
          <>
            <p className="text-sm text-gray-500 mb-2">
              We couldn&apos;t find an employee record matching {user!.email}.
            </p>
            <p className="text-sm text-gray-400 mb-8">
              An admin must link your account before you can access the dashboard.
              If you think this is a mistake, please contact your supervisor.
            </p>
          </>
        )}
        {submitted && (
          <div className="mb-8 text-left">
            <h2 className="text-xs font-semibold uppercase tracking-wide text-gray-500 mb-2">Your details</h2>
            <dl className="text-sm text-gray-700 space-y-1">
              <div className="flex justify-between gap-3">
                <dt className="text-gray-500">Guard code</dt>
                {/* A submitted profile always has a code except an office-staff one (the database stores NULL for it), so no extra column is read here. */}
                <dd className="font-medium text-right">{profile?.guard_code_input || 'Office staff — no guard code'}</dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-gray-500">Name</dt>
                <dd className="font-medium text-right">{fullName || '—'}</dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-gray-500">Contact number</dt>
                <dd className="font-medium text-right">{profile?.contact_number || '—'}</dd>
              </div>
            </dl>
            <p className="text-xs text-gray-400 mt-3">
              If something is wrong, fix it here before an admin links your account.
            </p>
            <Link
              href="/profile-setup?edit=1"
              className={`mt-2 inline-flex items-center text-sm font-medium text-blue-600 hover:underline ${TAP_MD}`}
            >
              Edit my details
            </Link>
          </div>
        )}
        <CheckAgain />
        <SignOutButton label="Sign out and use a different account" />
      </div>
    </div>
  )
}
