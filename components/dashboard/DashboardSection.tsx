// components/dashboard/DashboardSection.tsx
'use client'
import { useState, useTransition, type ReactNode } from 'react'
import type { SectionKey, AccentColor } from '@/lib/dashboard/types'
import { setSectionCollapsed } from '@/lib/dashboard/user-prefs'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

type DashboardSectionProps = {
  sectionKey: SectionKey
  label: string
  icon: string
  accentColor: AccentColor
  defaultCollapsed: boolean
  summary: ReactNode
  children: ReactNode
}

const accentClass: Record<AccentColor, string> = {
  blue:   'border-l-blue-500',
  purple: 'border-l-purple-500',
  teal:   'border-l-teal-500',
  green:  'border-l-emerald-500',
  amber:  'border-l-amber-500',
  indigo: 'border-l-indigo-500',
  rose:   'border-l-rose-500',
}

export function DashboardSection({
  sectionKey, label, icon, accentColor,
  defaultCollapsed, summary, children,
}: DashboardSectionProps) {
  const [collapsed, setCollapsed] = useState(defaultCollapsed)
  const [, startTransition] = useTransition()

  function toggle() {
    const next = !collapsed
    setCollapsed(next)  // optimistic
    startTransition(() => {
      void setSectionCollapsed(sectionKey, next)
    })
  }

  return (
    <section id={sectionKey} className={`bg-white border border-gray-200 border-l-4 ${accentClass[accentColor]} rounded-lg mb-2.5`}>
      <button
        type="button"
        onClick={toggle}
        aria-expanded={!collapsed}
        aria-controls={`${sectionKey}-cards`}
        className={cn('w-full flex items-center gap-3 px-4 py-3 bg-gray-50 rounded-t-md text-left hover:bg-gray-100 sticky top-0 z-10', TAP_MD)}
      >
        <span aria-hidden="true" className="text-xs text-gray-600 w-4 text-center">{collapsed ? '▸' : '▾'}</span>
        <span className="text-sm font-bold text-gray-900 flex items-center gap-2 shrink-0">
          <span aria-hidden="true">{icon}</span>{label}
        </span>
        <span className="text-xs text-gray-500 flex-1 text-right">{summary}</span>
      </button>
      {!collapsed && (
        <div id={`${sectionKey}-cards`} className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-2.5 p-3.5 bg-gray-50/50 rounded-b-md">
          {children}
        </div>
      )}
    </section>
  )
}
