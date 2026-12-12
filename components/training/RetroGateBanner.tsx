'use client'

import Link from 'next/link'
import { AlertTriangle, Clock } from 'lucide-react'

export function RetroGateBanner({
  reason, curriculumName, daysLeft,
}: {
  reason: 'incomplete' | 'overdue'
  curriculumName: string | null
  // Server-computed (retroDaysLeft) — never derive it from Date.now() here, or
  // the server HTML and the device clock can disagree and fail hydration.
  daysLeft: number | null
}) {
  const name = curriculumName || 'your assigned training'
  const willRestrict = daysLeft !== null && daysLeft > 0
  const tone = willRestrict ? 'border-red-300 bg-red-50 text-red-900' : 'border-amber-300 bg-amber-50 text-amber-900'
  const Icon = willRestrict ? AlertTriangle : Clock

  const base = reason === 'overdue'
    ? `Your ${name} certification has lapsed — retake it to stay compliant.`
    : `Finish your assigned ${name} training.`
  const tail = willRestrict
    ? ` Access will be restricted in ${daysLeft} day${daysLeft === 1 ? '' : 's'}.`
    : ''

  return (
    <div role="status" className={`flex items-center gap-3 border-b px-4 py-3 text-sm ${tone}`}>
      <Icon className="h-5 w-5 shrink-0" aria-hidden />
      <span className="flex-1 font-medium">{base}{tail}</span>
      <Link href="/dashboard/training" className="inline-flex min-h-[44px] items-center rounded-md bg-white/70 px-3 font-medium underline underline-offset-2 hover:bg-white">Go to training</Link>
    </div>
  )
}
