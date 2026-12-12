import Link from 'next/link'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

// Shown at the end of the Messaging tab only (SettingsForm renders it). The pause state is
// resolved on the server in page.tsx and passed down as plain props.
export default function EmailNotificationsCard({
  paused,
  pauseUntil,
}: {
  paused: boolean
  pauseUntil: string | null
}) {
  return (
    <section className="mt-8">
      <h2 className="text-sm font-semibold text-gray-700 mb-2">Email notifications</h2>
      <ul className="space-y-2">
        <li>
          <Link
            href="/dashboard/admin/notifications/settings?view=email"
            className={cn(TAP_MD, 'block bg-white border border-gray-200 rounded-lg px-4 py-3 hover:bg-gray-50')}
          >
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold text-gray-900">Email digests &amp; alerts</span>
              {paused ? (
                <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-800">
                  Paused{pauseUntil ? ` until ${pauseUntil}` : ''}
                </span>
              ) : (
                <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-medium text-emerald-700">
                  Active
                </span>
              )}
            </div>
            <div className="text-xs text-gray-500 mt-0.5">
              See every automated email the app sends and switch each on or off. Weekly digests,
              critical alerts, movement &amp; arrival notices.
            </div>
          </Link>
        </li>
      </ul>
    </section>
  )
}
