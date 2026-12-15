'use client'
import Link from 'next/link'
import { useState } from 'react'
import {
  PlayCircle, Volume2, FileText, FileSignature, GraduationCap, Check, Lock, ChevronDown,
  type LucideIcon,
} from 'lucide-react'
import { SetBreadcrumbs } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import type { ModuleToc, TocStep, TocStepType } from '@/types/training'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

const STEP_ICON: Record<TocStepType, LucideIcon> = {
  video: PlayCircle, audio: Volume2, guide: FileText, acknowledgement: FileSignature, exam: GraduationCap,
}

/**
 * In-page navigation for a module: sets the shell breadcrumb trail (My
 * Training › Module › current step) plus a collapsible "Module contents" table of contents that
 * lets a guard jump between the module's lessons + exam. Shown atop the lesson
 * player and the exam intro/review.
 */
export function ModuleNav({ toc, currentTitle, as }: { toc: ModuleToc; currentTitle: string; as?: string }) {
  const [open, setOpen] = useState(true)
  const homeHref = as ? `/dashboard/training?as=${as}` : '/dashboard/training'
  const currentIndex = toc.steps.findIndex((s) => s.state === 'current')
  return (
    <div className="space-y-3">
      <SetBreadcrumbs items={[{ label: 'My Training', href: homeHref }, { label: toc.moduleTitle }, { label: currentTitle }]} />
      <div className="rounded-xl border bg-card">
        <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open}
                aria-controls="module-toc"
                className={`flex w-full items-center justify-between gap-2 px-4 py-2.5 text-sm font-semibold text-foreground ${TAP_ALWAYS}`}>
          <span>Module contents</span>
          <span className="flex items-center gap-2 text-xs font-normal text-muted-foreground">
            {currentIndex >= 0 ? `Step ${currentIndex + 1} of ${toc.steps.length}` : `${toc.steps.length} steps`}
            <ChevronDown className={`size-4 transition-transform duration-200 motion-reduce:transition-none ${open ? 'rotate-180' : ''}`} aria-hidden="true" />
          </span>
        </button>
        {open && (
          <ol id="module-toc" className="space-y-0.5 border-t px-2 py-2">
            {toc.steps.map((s) => <StepRow key={s.key} step={s} />)}
          </ol>
        )}
      </div>
    </div>
  )
}

function StepRow({ step }: { step: TocStep }) {
  const Icon = STEP_ICON[step.type]
  const inner = (
    <div className={`flex items-center gap-3 rounded-lg px-2.5 py-2 text-sm ${
      step.state === 'current' ? 'bg-info-bg font-medium text-info-fg'
      : step.state === 'locked' ? 'text-muted-foreground'
      : 'text-foreground hover:bg-muted'}`}>
      <span className="flex size-6 shrink-0 items-center justify-center" aria-hidden="true">
        {step.state === 'done' ? <Check className="size-4 text-success-fg" />
        : step.state === 'locked' ? <Lock className="size-3.5" />
        : <Icon className={`size-4 ${step.state === 'current' ? 'text-info-fg' : 'text-muted-foreground'}`} />}
      </span>
      <span className="min-w-0 flex-1 break-words">{step.title}</span>
      {step.state === 'current' && <span className="shrink-0 text-xs text-info-fg">You&apos;re here</span>}
      {step.state === 'done' && <span className="shrink-0 text-xs text-success-fg">Done</span>}
      {step.state === 'locked' && <span className="shrink-0 text-xs text-muted-foreground">Locked</span>}
    </div>
  )
  // locked = not yet reachable; current = already here → render both as plain rows.
  if (step.state === 'locked' || step.state === 'current') {
    return <li aria-current={step.state === 'current' ? 'step' : undefined}>{inner}</li>
  }
  return <li><Link href={step.href} className={`block ${TAP_ALWAYS}`}>{inner}</Link></li>
}
