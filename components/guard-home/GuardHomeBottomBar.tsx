'use client'
import Link from 'next/link'

const slot = 'flex flex-1 flex-col items-center justify-center gap-0.5 min-h-[44px] py-1.5 text-[11px] font-medium leading-tight text-blue-700'

export default function GuardHomeBottomBar({ showGuide = false }: { showGuide?: boolean }) {
  return (
    <nav aria-label="Guard quick actions"
      className="fixed inset-x-0 bottom-0 z-40 md:hidden border-t border-gray-200 bg-white pb-[env(safe-area-inset-bottom)]">
      <div className="flex items-stretch">
        <Link href="/dashboard/reports/guard/soundoff/new" className={slot}>
          <span aria-hidden>🕒</span>File Sound-off
        </Link>
        <Link href="/dashboard/reports/guard/uir/new" className={slot}>
          <span aria-hidden>📝</span>File UIR
        </Link>
        {showGuide && (
          <Link href="/dashboard/reports/guard/guide" className={slot}>
            <span aria-hidden>📖</span>Guard Guide
          </Link>
        )}
      </div>
    </nav>
  )
}
