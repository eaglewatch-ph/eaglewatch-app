// components/dar/DarPageMetaStrip.tsx
//
// Compact payroll-context band shown above the cards/matrix on both the DC
// portal and the admin DAR form. Keeps Day · Date · Batch · Period · Cut-off
// visible at a glance so the encoder always knows what payroll window the
// DAR rolls up into.

const MONTHS = ['', 'Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']
const WEEKDAYS = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday']

function formatShortDate(iso: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso
  const [, m, d] = iso.split('-')
  return `${MONTHS[Number(m)] ?? m} ${Number(d)}`
}

function formatCutoff(start: string, end: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) return `${start} – ${end}`
  const startY = start.slice(0, 4)
  const endY = end.slice(0, 4)
  if (startY === endY) return `${formatShortDate(start)} – ${formatShortDate(end)}, ${endY}`
  return `${formatShortDate(start)}, ${startY} – ${formatShortDate(end)}, ${endY}`
}

function weekdayOf(iso: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return ''
  // PHT-noon UTC for stable DOW (CLAUDE.md invariant #5)
  return WEEKDAYS[new Date(iso + 'T12:00:00Z').getUTCDay()] ?? ''
}

type Props = {
  workDate: string                          // 'YYYY-MM-DD'
  batchNumber?: number | null
  periodCode?: string | null
  cutoffStart?: string | null
  cutoffEnd?: string | null
  // Optional: client + detachment name lines shown on the right.
  detachmentName?: string
  clientName?: string | null
}

export function DarPageMetaStrip({
  workDate, batchNumber, periodCode, cutoffStart, cutoffEnd, detachmentName, clientName,
}: Props) {
  const dayName = weekdayOf(workDate)
  const cutoff = cutoffStart && cutoffEnd ? formatCutoff(cutoffStart, cutoffEnd) : null

  return (
    <div className="rounded-md bg-slate-50 border-l-4 border-[#0b2545] px-3 py-2 text-xs">
      <div className="flex flex-wrap items-baseline gap-x-5 gap-y-1.5">
        <Cell label="Day" value={dayName || '—'} />
        <Cell label="Date" value={workDate} />
        {batchNumber != null && <Cell label="Batch" value={`B${batchNumber}`} />}
        {periodCode && <Cell label="Period" value={periodCode} />}
        {cutoff && <Cell label="Cut-off" value={cutoff} />}
        {clientName && <Cell label="Client" value={clientName} />}
      </div>
    </div>
  )
}

function Cell({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col leading-tight">
      <span className="text-[9px] uppercase tracking-wide text-slate-500">{label}</span>
      <span className="text-sm font-semibold text-[#0b2545]">{value}</span>
    </div>
  )
}
