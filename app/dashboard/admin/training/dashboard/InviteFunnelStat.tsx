import { getInviteFunnel } from '@/lib/training/invite-funnel'

/** Compact sent → clicked → linked line under the page heading, so
 *  the drive's conversion is visible without SQL. Hidden until the first
 *  invite is ever sent. Server component — renders into the client list's
 *  intro slot as plain markup. */
export default async function InviteFunnelStat() {
  // A line beside the list: figures that do not load leave it out, never the page.
  const f = await getInviteFunnel().catch((error: unknown) => {
    console.error('[training-dashboard] the invite figures did not load', { error })
    return null
  })
  if (!f || f.sent === 0) return null
  const pct = (n: number) => (f.sent ? Math.round((n / f.sent) * 100) : 0)
  return (
    <div className="text-xs text-muted-foreground">
      <p className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
        <span><span className="font-semibold text-foreground">{f.sent}</span> sent</span>
        <span aria-hidden="true">·</span>
        <span><span className="font-semibold text-foreground">{f.clicked}</span> clicked ({pct(f.clicked)}%)</span>
        <span aria-hidden="true">·</span>
        <span className="text-success-fg"><span className="font-semibold">{f.linked}</span> linked ({pct(f.linked)}%)</span>
        {f.expiredUnclicked > 0 && (
          <>
            <span aria-hidden="true">·</span>
            <span className="text-warning-fg">{f.expiredUnclicked} expired unclicked</span>
          </>
        )}
      </p>
      <p>All invites ever sent. Clicked = opened the link or asked for a code. Linked = account activated.</p>
    </div>
  )
}
