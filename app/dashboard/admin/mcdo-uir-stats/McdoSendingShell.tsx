// The frame every McDo UIR Stats tab shares: page title, one-line purpose, the tab bar, then the tab's own content.
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import McdoSendingTabs, { type McdoSendingTab, type McdoTabCounts } from './McdoSendingTabs'

export default function McdoSendingShell({ active, counts, children }: { active: McdoSendingTab; counts?: McdoTabCounts; children: React.ReactNode }) {
  return (
    <div className={cn(WIDE_PAGE, 'space-y-4 py-6')}>
      <header className="space-y-1">
        <h1 className="text-2xl font-bold text-gray-900">McDo UIR Stats</h1>
        <p className="text-sm text-gray-600">
          Approved McDo incident reports go into McDonald&apos;s incident form from here. Nothing is sent until a switch in Settings is on.
        </p>
      </header>
      <McdoSendingTabs active={active} counts={counts} />
      {children}
    </div>
  )
}
