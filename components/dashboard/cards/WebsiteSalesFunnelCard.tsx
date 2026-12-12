// components/dashboard/cards/WebsiteSalesFunnelCard.tsx
import { CardShell } from '../CardShell'
import { FunnelHeroSlot } from './funnel/FunnelHeroSlot'
import { FunnelCardView } from './funnel/FunnelCardView'
import { getWebsiteFunnels } from '@/lib/dashboard/website-funnel/load'

export async function WebsiteSalesFunnelCard() {
  const { sales } = await getWebsiteFunnels()
  return (
    <CardShell
      cardKey="website-sales-funnel"
      title="Website Sales Funnel"
      subtitle="Client inquiry pipeline — reach & conversion by stage"
      heroSlot={<FunnelHeroSlot summary={sales} />}
      severity="ok"
      spanCols={2}
      asOfMs={sales.asOfMs}
      viewAllHref="/dashboard/admin/website-leads/analytics"
    >
      <FunnelCardView summary={sales} />
    </CardShell>
  )
}
