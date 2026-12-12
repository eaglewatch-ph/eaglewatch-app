import type { ReactNode } from 'react'
import { Check, Info, OctagonAlert, TriangleAlert } from 'lucide-react'
import { cn } from '@/lib/utils'

// EWDS StatusChip: a word, a tone and (danger / warning required) the tone's icon, so red vs green is never the only difference. The shared component
// is not in the app yet, so this is the same shape with the canonical raw colour pairs.
export type MsTone = 'success' | 'danger' | 'warning' | 'info' | 'neutral'

const TONE: Record<MsTone, { cls: string; Icon: typeof Check | null }> = {
  success: { cls: 'bg-green-50 text-green-800', Icon: Check },
  danger: { cls: 'bg-red-50 text-red-800', Icon: OctagonAlert },
  warning: { cls: 'bg-amber-50 text-amber-900', Icon: TriangleAlert },
  info: { cls: 'bg-blue-50 text-blue-800', Icon: Info },
  neutral: { cls: 'bg-muted text-foreground/80', Icon: null },
}

export function MsChip({ tone, children, className }: { tone: MsTone; children: ReactNode; className?: string }) {
  const { cls, Icon } = TONE[tone]
  return (
    <span className={cn('inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium', cls, className)}>
      {Icon && <Icon aria-hidden="true" className="size-3" />}
      {children}
    </span>
  )
}
