'use client'
import Link from 'next/link'
import { SUPERVISOR_GUIDE_HREF } from '@/lib/guard-guide/paths'

const slot = 'flex flex-1 flex-col items-center justify-center gap-0.5 min-h-[44px] py-1.5 text-[11px] font-medium leading-tight text-blue-700'

export default function SAHomeBottomBar({ inspectionHref, showGuide = false }: { inspectionHref: string; showGuide?: boolean }) {
  return (
    <nav aria-label="SA quick actions"
      className="fixed inset-x-0 bottom-0 z-40 md:hidden border-t border-gray-200 bg-white pb-[env(safe-area-inset-bottom)]">
      <div className="flex items-stretch">
        <Link href="/dashboard/reports/securityassistant/soundoff/new" className={slot}><span aria-hidden>🕒</span>Sound-off</Link>
        <Link href={inspectionHref} className={slot}><span aria-hidden>🔍</span>Inspection</Link>
        <Link href="/dashboard/reports/securityassistant/uir" className={slot}><span aria-hidden>📋</span>UIRs</Link>
        <Link href="/dashboard/reports/securityassistant/critical-incident/new" className={slot}><span aria-hidden>⚠️</span>Incident</Link>
        {showGuide && <Link href={SUPERVISOR_GUIDE_HREF} className={slot}><span aria-hidden>📖</span>SA Guide</Link>}
      </div>
    </nav>
  )
}
