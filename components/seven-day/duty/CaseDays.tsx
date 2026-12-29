// The days of a case in a few words: "Day 9, Dec 29" · "Days 7 to 10, Dec 8 to 11" · with gaps "Days 7, 9, Dec 8 to 10".
import { formatShortDatePHT } from '@/lib/datetime/pht'
import type { SevenDayDay } from '@/lib/seven-day/types'

export function CaseDays({ days }: { days: readonly Pick<SevenDayDay, 'day_number' | 'work_date'>[] }) {
  if (days.length === 0) return null
  const numbers = days.map((d) => d.day_number)
  const first = days[0].work_date
  const last = days[days.length - 1].work_date
  const unbroken = numbers.every((n, i) => i === 0 || n === numbers[i - 1] + 1)
  const label = days.length === 1 ? `Day ${numbers[0]}` : unbroken ? `Days ${numbers[0]} to ${numbers[numbers.length - 1]}` : `Days ${numbers.join(', ')}`
  return (
    <span>
      {label}, <time dateTime={first}>{formatShortDatePHT(first)}</time>
      {/* The month is named once when both ends fall in it. */}
      {days.length > 1 && <> to <time dateTime={last}>{last.slice(0, 7) === first.slice(0, 7) ? String(Number(last.slice(8))) : formatShortDatePHT(last)}</time></>}
    </span>
  )
}
