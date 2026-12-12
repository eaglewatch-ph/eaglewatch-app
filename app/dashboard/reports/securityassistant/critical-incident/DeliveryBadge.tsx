// app/dashboard/reports/securityassistant/critical-incident/DeliveryBadge.tsx
// Per-address delivery badge for the "Last Emailed" card. Compact by design —
// the address list is the content; this annotates it. No badge = no data for
// that address (never imply non-delivery from absence).
export type DeliveryInfo = { status: 'sent' | 'delayed' | 'delivered' | 'bounced' | 'complained' | 'failed'; occurredAt: string; bounceMessage?: string }

const STYLE: Record<DeliveryInfo['status'], { label: string; cls: string }> = {
  delivered:  { label: '✓ delivered',  cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  sent:       { label: '⏳ sent',      cls: 'bg-gray-50 text-gray-600 border-gray-200' },
  delayed:    { label: '⚠ delayed',    cls: 'bg-amber-50 text-amber-700 border-amber-200' },
  bounced:    { label: '✗ bounced',    cls: 'bg-red-50 text-red-700 border-red-200' },
  complained: { label: '✗ marked spam', cls: 'bg-red-50 text-red-700 border-red-200' },
  failed:     { label: '✗ failed',     cls: 'bg-red-50 text-red-700 border-red-200' },
}

function fmtDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-PH', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'Asia/Manila' })
}

export function DeliveryBadge({ info }: { info: DeliveryInfo | undefined }) {
  if (!info) return null
  const s = STYLE[info.status]
  const title = `${s.label.replace(/^[^ ]+ /, '')} · ${fmtDate(info.occurredAt)}${info.bounceMessage ? ` — ${info.bounceMessage}` : ''}`
  return (
    <span title={title} className={`inline-flex items-center rounded-full border px-1.5 py-0.5 text-[10px] font-medium whitespace-nowrap ${s.cls}`}>
      {s.label}
    </span>
  )
}
