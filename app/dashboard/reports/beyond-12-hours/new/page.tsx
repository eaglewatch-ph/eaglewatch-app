import Link from 'next/link'
import { redirect } from 'next/navigation'
import { getAuthUser, requireSupervisorOrAdmin } from '@/lib/auth'
import { BEYOND_12_GUARD_MESSAGE } from '@/lib/beyond-12/action-types'
import { BEYOND_12_LIST_PATH, BEYOND_12_NEW_PATH } from '@/lib/beyond-12/paths'
import { isNextRedirect } from '@/lib/offline/queue-handlers'

export const metadata = { title: 'New Beyond 12 Hours Report' }

// Guards no longer file this report themselves: a supervisor or SIC does, in the supervisor portal (where the detachment is picked).
export default async function NewBeyond12HoursPage({ searchParams }: { searchParams?: Promise<{ det?: string }> }) {
  const user = await getAuthUser()
  if (!user) redirect('/login')
  let staff = false
  try {
    await requireSupervisorOrAdmin()
    staff = true
  } catch (error) {
    if (isNextRedirect(error)) throw error
  }
  if (staff) {
    const det = (await searchParams)?.det
    redirect(det ? `${BEYOND_12_NEW_PATH}?det=${encodeURIComponent(det)}` : BEYOND_12_NEW_PATH)
  }
  return (
    <div className="p-6 max-w-2xl space-y-3">
      <h1 className="text-xl font-bold text-gray-900">Beyond 12 Hours / Unmanned Post</h1>
      <p className="text-sm text-gray-700">{BEYOND_12_GUARD_MESSAGE}</p>
      <Link href={BEYOND_12_LIST_PATH} className="text-sm text-blue-600 hover:underline">Back to the reports</Link>
    </div>
  )
}
