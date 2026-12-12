'use client'
import { cn } from '@/lib/utils'

type Source = 'admin' | 'me' | 'supervisor'

const SOURCE_CONFIG: Record<Source, {
  label: string
  colorClass: string
  icon: React.ReactNode
}> = {
  admin: {
    label: 'Admin',
    colorClass: 'text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-950/40',
    icon: (
      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 2l8 4v6c0 5-3.5 8-8 10-4.5-2-8-5-8-10V6z"/>
      </svg>
    ),
  },
  me: {
    label: 'My item',
    colorClass: 'text-sky-700 dark:text-sky-300 bg-sky-50 dark:bg-sky-950/40',
    icon: (
      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
        <circle cx="12" cy="8" r="4"/>
        <path d="M4 21v-1a7 7 0 0 1 14 0v1"/>
      </svg>
    ),
  },
  supervisor: {
    label: 'Supervisor',
    colorClass: 'text-purple-700 dark:text-purple-300 bg-purple-50 dark:bg-purple-950/40',
    icon: (
      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 2l2.4 5 5.6.8-4 3.9 1 5.5L12 19.8 7 17.2l1-5.5-4-3.9 5.6-.8z"/>
      </svg>
    ),
  },
}

export function SourceBadge({ source, className }: { source: Source; className?: string }) {
  const config = SOURCE_CONFIG[source]
  return (
    <span className={cn(
      'inline-flex items-center gap-1 text-[9.5px] font-bold uppercase tracking-wide rounded px-1.5 py-0.5',
      config.colorClass,
      className,
    )}>
      {config.icon}
      {config.label}
    </span>
  )
}
