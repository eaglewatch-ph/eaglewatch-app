// components/dashboard/cards/Beyond12AwaitingAckCard.tsx
import { CardShell } from '../CardShell'
import { CardItemList } from '../CardItemList'
import { getBeyond12AwaitingAckData } from '@/lib/dashboard/actions/beyond-12-awaiting-ack'

export async function Beyond12AwaitingAckCard() {
  const data = await getBeyond12AwaitingAckData()
  return (
    <CardShell
      cardKey="beyond-12-awaiting-ack"
      title="Beyond 12 awaiting acknowledgement"
      subtitle="Final reports your department has not acknowledged · ≥10 = red"
      heroNum={data.heroNum}
      severity={data.severity}
      spanCols={4}
      viewAllHref={data.viewAllHref}
      viewAllLabel="Open awaiting reports →"
      asOfMs={data.asOfMs}
    >
      <CardItemList items={data.items} emptyMessage={data.emptyMessage ?? 'Empty.'} />
    </CardShell>
  )
}
