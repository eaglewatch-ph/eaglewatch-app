import { getInviteFunnel } from '@/lib/training/invite-funnel'

/** Compact sent → clicked → linked chip under the page heading, so
 *  the drive's conversion is visible without SQL. Hidden until the first
 *  invite is ever sent. Server component — renders into the client list's
 *  intro slot as plain markup. */
export default async function InviteFunnelStat() {
  // A chip beside the list: figures that do not load leave it out, never the page.
  const f = await getInviteFunnel().catch((error: unknown) => {
    console.error('[training-dashboard] the invite figures did not load', { error })
    return null
  })
  if (!f || f.sent === 0) return null
  const pct = (n: number) => (f.sent ? Math.round((n / f.sent) * 100) : 0)
  return (
    <span
      className="inline-flex flex-wrap items-center gap-1.5 rounded-md border border-slate-200 bg-slate-50 px-2 py-1.5 text-xs text-slate-600"
      title="Invite funnel — every invite ever sent. Clicked = opened the link or requested a code; linked = account activated."
    >
      <span><span className="font-semibold text-slate-800">{f.sent}</span> sent</span>
      <span aria-hidden>·</span>
      <span><span className="font-semibold text-slate-800">{f.clicked}</span> clicked ({pct(f.clicked)}%)</span>
      <span aria-hidden>·</span>
      <span className="text-emerald-700"><span className="font-semibold">{f.linked}</span> linked ({pct(f.linked)}%)</span>
      {f.expiredUnclicked > 0 && (
        <>
          <span aria-hidden>·</span>
          <span className="text-amber-700">{f.expiredUnclicked} expired unclicked</span>
        </>
      )}
    </span>
  )
}
