'use client'

import Link from 'next/link'
import { AlertTriangle, Clock } from 'lucide-react'

export function TrainingGateBanner({
  mode,
  daysRemaining,
  deadlinePassed,
}: {
  mode: 'off' | 'soft' | 'hard'
  daysRemaining: number | null
  deadlinePassed: boolean
}) {
  if (mode === 'off') return null

  const overdue = deadlinePassed
  const tone = overdue
    ? 'border-red-300 bg-red-50 text-red-900'
    : 'border-amber-300 bg-amber-50 text-amber-900'
  const Icon = overdue ? AlertTriangle : Clock

  const line =
    daysRemaining === null
      ? 'Please start your required onboarding training. (Pakisimulan ang iyong onboarding training.)'
      : overdue
        ? 'Your onboarding training is overdue — please finish it. (Lampas na sa takdang araw — pakitapos na.)'
        : `${daysRemaining} day${daysRemaining === 1 ? '' : 's'} left to finish your onboarding training. (${daysRemaining} araw na lang para tapusin.)`

  return (
    <div role="status" className={`flex items-center gap-3 border-b px-4 py-3 text-sm ${tone}`}>
      <Icon className="h-5 w-5 shrink-0" aria-hidden />
      <span className="flex-1 font-medium">{line}</span>
      <Link
        href="/dashboard/training"
        className="inline-flex min-h-[44px] items-center rounded-md bg-white/70 px-3 font-medium underline underline-offset-2 hover:bg-white"
      >
        Go to training
      </Link>
    </div>
  )
}
