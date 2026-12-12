import Image from 'next/image'
import { getAuthUser } from '@/lib/auth'
import { redirect } from 'next/navigation'
import LoginButton from './LoginButton'
import InAppBrowserBanner from '@/components/InAppBrowserBanner'
import SiteDataBlockedBanner from '@/components/SiteDataBlockedBanner'
import LoginOfflineHygiene from '@/components/auth/LoginOfflineHygiene'
import { sanitizeNextPath } from '@/lib/safe-redirect'

export const metadata = { title: 'Sign In' }


export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; next?: string }>
}) {
  // Local JWT read. middleware.ts has already asked the auth service about a signed-in visitor here and stripped a revoked
  // session's cookies from this request (#2034), so this only redirects a session that is really alive.
  const user = await getAuthUser()
  const { error, next } = await searchParams
  const safeNext = sanitizeNextPath(next)
  if (user) redirect(safeNext ?? '/dashboard')

  return (
    <div className="min-h-dvh flex items-center justify-center bg-gray-50">
      <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-10 w-full max-w-sm text-center">
        <Image src="/logo.png" alt="Eaglewatch" width={80} height={80}
          className="mx-auto mb-4" priority />
        <h1 className="text-2xl font-bold text-gray-900 mb-1">Eaglewatch</h1>
        <p className="text-sm text-gray-500 mb-8">Operations Management</p>

        {error === 'auth_failed' ? (
          <p className="text-sm text-red-600 bg-red-50 rounded-lg px-4 py-2 mb-6">
            Sign-in failed. Please try again.
          </p>
        ) : null}

        <InAppBrowserBanner />

        {/* Cookie/site-data block — the other reason a guard can tap "Sign in"
            and silently land back here (auth is cookie-based). */}
        <SiteDataBlockedBanner />

        {/* Tidies the last user's offline data when this page loads signed out (hygiene only). */}
        <LoginOfflineHygiene />

        <LoginButton next={safeNext} />

        <p className="mt-6 text-xs text-gray-400">
          Use your Eaglewatch Google account to sign in.
        </p>
      </div>
    </div>
  )
}
