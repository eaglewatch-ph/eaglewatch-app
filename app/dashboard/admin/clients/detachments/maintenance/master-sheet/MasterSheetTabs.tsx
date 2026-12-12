'use client'

import type { ReactNode } from 'react'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { ScrollHintRow } from '@/components/ui/ScrollHintRow'
import { MS_TABS, type MsListTab, type MsTab } from '@/lib/master-sheet/page-params'
import { useUrlParams } from '@/lib/use-url-params'

const LABEL: Record<MsTab, string> = { pair: 'To pair', auto: 'Check auto-pairs', differences: 'Differences', paired: 'Paired & skipped', import: 'Import' }

/** The five tabs with their counts (plain 12-px text after the label); the URL's ?tab is the state, and a tab change starts that tab on page 1 with no search or filter. */
export default function MasterSheetTabs({ tab, counts, children }: { tab: MsTab; counts: Record<MsListTab, number>; children: ReactNode }) {
  const { writeParams } = useUrlParams()
  return (
    <Tabs value={tab} onValueChange={(v) => writeParams((sp) => {
      sp.set('tab', v)
      sp.set('page', '1')
      for (const k of ['q', 'kind', 'field', 'show']) sp.delete(k)
    }, { push: true })}>
      <ScrollHintRow>
        <TabsList>
          {MS_TABS.map((t) => (
            <TabsTrigger key={t} value={t}>
              {LABEL[t]}
              {/* The space keeps the accessible name "To pair 60", not "To pair60"; the flex gap draws the visual space. */}
              {t !== 'import' && ' '}
              {t !== 'import' && <span className="text-xs font-medium tabular-nums text-muted-foreground">{counts[t]}</span>}
            </TabsTrigger>
          ))}
        </TabsList>
      </ScrollHintRow>
      <TabsContent value={tab} className="space-y-3 pt-2">{children}</TabsContent>
    </Tabs>
  )
}
