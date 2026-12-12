// components/dashboard/cards/GuardsMultipleLoginsCard.tsx
import { CardShell } from '../CardShell'
import { CardItemList } from '../CardItemList'
import { getGuardsMultipleLoginsData } from '@/lib/dashboard/actions/guards-multiple-logins'

export async function GuardsMultipleLoginsCard() {
  const data = await getGuardsMultipleLoginsData()
  return (
    <CardShell
      cardKey="guards-multiple-logins"
      title="Guards with multiple logins"
      subtitle="Accounts with ≥2 linked logins · informational"
      heroNum={data.heroNum}
      severity={data.severity}
      viewAllHref={data.viewAllHref}
      viewAllLabel="Review in Users →"
      asOfMs={data.asOfMs}
    >
      <CardItemList items={data.items} emptyMessage={data.emptyMessage ?? 'None.'} />
    </CardShell>
  )
}
