import { formatShortDatePHT } from '@/lib/datetime/pht'

export type DayFlagNote = { workDate: string; note: string }

/** The open admin flags of one payroll, listed with their notes. `known = false` (the read failed) must never look like "no flags". */
export default function DayFlagNotes({ flags, known }: { flags: DayFlagNote[]; known: boolean }) {
  if (!known) {
    return <p role="status" className="text-xs text-gray-600">Couldn&apos;t check for admin day flags — reload to try again.</p>
  }
  if (flags.length === 0) return null
  return (
    <section aria-label="Days flagged by an admin" className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-900">
      <h2 className="font-medium">An admin flagged {flags.length === 1 ? 'a day' : `${flags.length} days`} on this payroll</h2>
      <ul className="mt-1 space-y-1">
        {flags.map((f) => (
          <li key={f.workDate}>
            <span className="font-medium">{formatShortDatePHT(f.workDate)}:</span>{' '}
            <span className="whitespace-pre-wrap">{f.note}</span>
          </li>
        ))}
      </ul>
    </section>
  )
}
