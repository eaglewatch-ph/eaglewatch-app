import { Suspense } from 'react'
import { CountdownButton } from './CountdownButton'

export const metadata = { title: 'Too Many Requests' }


export const dynamic = 'force-dynamic'

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ retryAfter?: string; returnTo?: string; limit?: string }>
}) {
  const params = await searchParams
  const retryAfter = Math.max(1, parseInt(params.retryAfter ?? '60', 10) || 60)
  const returnTo = params.returnTo && params.returnTo.startsWith('/') ? params.returnTo : '/'

  return (
    <main className="min-h-dvh flex items-center justify-center p-6 bg-gray-50">
      <div className="max-w-md w-full text-center space-y-6 bg-white rounded-2xl shadow-sm border border-gray-100 p-10">
        <h1 className="text-2xl font-semibold text-gray-900">Slow down for a moment.</h1>
        <p className="text-sm text-gray-600">
          You&apos;ve tried this too many times in a short period. Please wait before retrying.
        </p>
        <Suspense fallback={<div className="text-4xl font-mono tabular-nums">--:--</div>}>
          <CountdownButton retryAfter={retryAfter} returnTo={returnTo} />
        </Suspense>
        <p className="text-xs text-gray-400">
          If you keep seeing this, please contact your supervisor or the system administrator.
        </p>
      </div>
    </main>
  )
}
