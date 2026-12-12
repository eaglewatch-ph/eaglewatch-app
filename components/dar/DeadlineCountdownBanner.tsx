'use client'
// components/dar/DeadlineCountdownBanner.tsx
//
// Top-of-form banner showing time-to-deadline. Polls every 30s so the
// countdown stays fresh while the form is open.

import { useEffect, useState } from 'react'
import { Clock, AlertTriangle } from 'lucide-react'
import { formatCountdown, minutesToDeadline, type DarDutyWindows } from '@/lib/dar/deadline'

type Props = {
  workDate: string
  deadlineMinutes: number | null
  // The site's duty windows. The deadline is minutes after the LAST SHIFT ENDS
  // (§5.10), so the countdown cannot be computed from the work date alone.
  dutyWindows: DarDutyWindows | null
  // Server-computed Date.now() from the page — seeds the countdown so the
  // first client render matches the server HTML. A guard phone with a skewed
  // clock reading Date.now() directly here would fail hydration (#418).
  nowMs: number
}

const TONE_STYLES: Record<'green' | 'amber' | 'red', string> = {
  green: 'bg-green-50 border-green-200 text-green-900',
  amber: 'bg-amber-50 border-amber-200 text-amber-900',
  red:   'bg-red-50 border-red-200 text-red-900',
}

export function DeadlineCountdownBanner({ workDate, deadlineMinutes, dutyWindows, nowMs }: Props) {
  const [now, setNow] = useState(() => new Date(nowMs))

  useEffect(() => {
    if (!deadlineMinutes || deadlineMinutes <= 0) return
    const id = setInterval(() => setNow(new Date()), 30_000)
    return () => clearInterval(id)
  }, [deadlineMinutes])

  if (!deadlineMinutes || deadlineMinutes <= 0) return null

  const mins = minutesToDeadline(now, workDate, deadlineMinutes, dutyWindows)
  const { text, tone } = formatCountdown(mins)
  const Icon = tone === 'red' ? AlertTriangle : Clock

  return (
    <div className={`flex items-center gap-2 rounded-md border px-3 py-2 text-sm ${TONE_STYLES[tone]}`}>
      <Icon className="h-4 w-4 flex-shrink-0" />
      <span className="font-medium">{text}</span>
    </div>
  )
}
