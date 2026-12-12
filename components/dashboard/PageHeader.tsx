// components/dashboard/PageHeader.tsx
import { ModKey } from '@/components/shortcuts/ModKey'

type PageHeaderProps = {
  userName: string
  asOfLabel: string
}

export function PageHeader({ userName, asOfLabel }: PageHeaderProps) {
  return (
    <header className="grid grid-cols-1 md:grid-cols-[1fr_1.5fr_1.5fr] gap-3 md:gap-4 items-center pb-3 border-b border-gray-200 mb-3 px-1">
      <div>
        <div className="text-xl font-bold text-gray-900">Dashboard</div>
        <div className="text-xs text-gray-500">{asOfLabel}</div>
      </div>
      <div className="hidden md:block">
        <div className="bg-white border border-gray-200 rounded-lg px-3 py-2 text-xs text-gray-400 flex items-center gap-2">
          <span aria-hidden="true">🔍</span><span>Search guards, detachments, jump…</span>
          <kbd className="ml-auto px-1.5 py-0.5 bg-gray-100 rounded text-[10px] font-mono text-gray-600"><ModKey then="K" /></kbd>
        </div>
      </div>
      <div className="flex items-center gap-2 justify-end flex-wrap">
        <div className="text-[11px] text-gray-500 px-2 py-1 bg-white border border-gray-200 rounded-md">↻ live</div>
        <div className="text-xs px-2.5 py-1 bg-white border border-gray-200 rounded-md text-gray-900 font-medium">
          {userName} ▾
        </div>
      </div>
    </header>
  )
}
