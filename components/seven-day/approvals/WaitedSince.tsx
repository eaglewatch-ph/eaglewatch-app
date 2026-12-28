// A wait in words ("11 days"), with the date it started in the tooltip and for screen readers.
import { PhtDate } from '@/components/datetime/PhtDate'
import { formatTimestampDatePHT } from '@/lib/datetime/pht'

export function WaitedSince({ since, text, prefix = '' }: { since: string; text: string; prefix?: string }) {
  const words = `${prefix}${text}`
  return (
    <span title={`Filed ${formatTimestampDatePHT(since)}`}>
      {words.charAt(0).toUpperCase() + words.slice(1)}
      <span className="sr-only">, filed <PhtDate instant={since} /></span>
    </span>
  )
}
