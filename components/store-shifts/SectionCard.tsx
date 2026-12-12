// Section chrome for the store-shifts Dashboard: a titled, icon-led card header.
// Pure markup (no hooks) — usable from both sides of the RSC boundary.
import type { ReactNode } from 'react'
import type { LucideIcon } from 'lucide-react'
import { Card } from '@/components/ui/card'

/** Card wrapper with a titled, icon-led header — the section chrome for the tab. */
export function SectionCard({
  icon: Icon, title, hint, action, children, className, id,
}: { icon: LucideIcon; title: string; hint?: string; action?: ReactNode; children: ReactNode; className?: string; id?: string }) {
  return (
    <Card id={id} className={`gap-0 overflow-hidden py-0 ${className ?? ''}`}>
      <div className="flex flex-wrap items-start gap-2 border-b border-gray-100 px-4 py-3">
        <span className="mt-0.5 shrink-0 rounded-lg bg-gray-100 p-1.5 text-gray-500" aria-hidden="true">
          <Icon className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold text-gray-900">{title}</h2>
          {hint && <p className="mt-0.5 text-xs text-gray-500">{hint}</p>}
        </div>
        {action && <div className="ml-auto flex flex-wrap items-center gap-2 print:hidden">{action}</div>}
      </div>
      {children}
    </Card>
  )
}
