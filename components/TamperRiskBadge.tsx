import type { TamperRisk } from '@/lib/tamper-risk'

export default function TamperRiskBadge({
  risk,
  verifiedFallback = false,
}: {
  risk: TamperRisk | null
  // Render a small green "Verified" pill when risk is null. Useful on
  // on-duty rows where the absence of a risk badge would otherwise look
  // like the check just isn't running.
  verifiedFallback?: boolean
}) {
  if (!risk) {
    if (!verifiedFallback) return null
    return (
      <span
        title="GPS captured + photo on record"
        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold border bg-green-50 text-green-700 border-green-200 whitespace-nowrap"
      >
        <svg className="w-3 h-3 flex-shrink-0" fill="currentColor" viewBox="0 0 20 20">
          <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clipRule="evenodd" />
        </svg>
        Verified
      </span>
    )
  }
  const cls = risk.level === 'high'
    ? 'bg-red-50 text-red-700 border-red-200'
    : 'bg-amber-50 text-amber-700 border-amber-200'
  const summary = risk.reasons[0]
  const extra = risk.reasons.length > 1 ? ` +${risk.reasons.length - 1}` : ''
  return (
    <span
      title={risk.reasons.join(' • ')}
      className={`inline-flex max-w-full min-w-0 items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold border ${cls} whitespace-nowrap`}
    >
      <svg className="w-3 h-3 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v2m0 4h.01M5.07 19h13.86c1.54 0 2.5-1.67 1.73-3L13.73 4a2 2 0 00-3.46 0L3.34 16c-.77 1.33.19 3 1.73 3z" />
      </svg>
      {/* Only the reason truncates (full text is in the title); the "+N" count stays visible so the chip never overflows its card on a phone. */}
      <span className="min-w-0 truncate">Risk: {summary}</span>
      {extra && <span className="flex-shrink-0">{extra.trim()}</span>}
    </span>
  )
}
