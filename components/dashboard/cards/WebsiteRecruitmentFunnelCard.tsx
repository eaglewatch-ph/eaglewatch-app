// components/dashboard/cards/WebsiteRecruitmentFunnelCard.tsx
import { CardShell } from '../CardShell'
import { FunnelHeroSlot } from './funnel/FunnelHeroSlot'
import { FunnelCardView } from './funnel/FunnelCardView'
import { getWebsiteFunnels } from '@/lib/dashboard/website-funnel/load'

export async function WebsiteRecruitmentFunnelCard() {
  const { recruitment } = await getWebsiteFunnels()
  return (
    <CardShell
      cardKey="website-recruitment-funnel"
      title="Website Recruitment Funnel"
      subtitle="Website job-applicant pipeline (pre-hire) — separate from the Hiring Funnel card"
      heroSlot={<FunnelHeroSlot summary={recruitment} />}
      severity="ok"
      spanCols={2}
      asOfMs={recruitment.asOfMs}
      viewAllHref="/dashboard/admin/website-leads/analytics"
    >
      <FunnelCardView summary={recruitment} />
    </CardShell>
  )
}
