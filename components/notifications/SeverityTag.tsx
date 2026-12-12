'use client'
import { cn } from '@/lib/utils'

const SEVERITY_CONFIG: Record<string, {
  colorClass: string
  icon: React.ReactNode
}> = {
  critical: {
    colorClass: 'text-rose-600 dark:text-rose-400',
    icon: (
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round">
        <path d="M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/>
        <path d="M12 9v4M12 17h0"/>
      </svg>
    ),
  },
  high: {
    colorClass: 'text-amber-600 dark:text-amber-500',
    icon: (
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round">
        <path d="M18 15l-6-6-6 6"/>
      </svg>
    ),
  },
  medium: {
    colorClass: 'text-sky-600 dark:text-sky-400',
    icon: (
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round">
        <circle cx="12" cy="12" r="10"/>
        <path d="M12 16v-4M12 8h.01"/>
      </svg>
    ),
  },
  low: {
    colorClass: 'text-zinc-500 dark:text-zinc-400',
    icon: (
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round">
        <path d="M5 12h14"/>
      </svg>
    ),
  },
}

export function SeverityTag({ severity, className }: { severity: string; className?: string }) {
  const config = SEVERITY_CONFIG[severity] ?? SEVERITY_CONFIG.low
  return (
    <span className={cn(
      'inline-flex items-center gap-1 text-[10px] font-bold uppercase tracking-wide',
      config.colorClass,
      className,
    )}>
      {config.icon}
      {severity}
    </span>
  )
}
