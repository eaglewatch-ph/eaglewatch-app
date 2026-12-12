// components/dashboard/CardShell.tsx
import Link from 'next/link'
import type { ReactNode } from 'react'
import type { Severity } from '@/lib/dashboard/types'
import { CardFreshness } from './CardFreshness'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

type CardShellProps = {
  cardKey: string
  title: string
  subtitle: string
  heroNum?: number | string
  // heroSlot replaces the default heroNum rendering when provided. Useful for
  // cards that need a Client Component (e.g. live-updating counter from
  // realtime events) where the standard server-rendered numeric heroNum
  // can't reflect post-render state changes. The slot owns its own
  // typography + severity-color logic.
  heroSlot?: ReactNode
  // Small text right-aligned under the default heroNum (e.g. "awaiting import"). Ignored with a heroSlot.
  heroCaption?: string
  // Dim the card as "nothing here". Defaults to heroNum === 0; a card with a
  // heroSlot (whose number the shell cannot see) passes it explicitly.
  empty?: boolean
  severity?: Severity
  asOfLabel?: string
  asOfFreshness?: 'fresh' | 'stale' | 'outdated'
  asOfMs?: number
  menuSlot?: ReactNode
  viewAllHref?: string
  viewAllLabel?: string
  spanCols?: 1 | 2 | 3 | 4
  children: ReactNode
}

const heroNumColors: Record<Severity, string> = {
  ok: 'text-gray-400',
  warn: 'text-amber-600',
  danger: 'text-red-600',
}

const freshnessColors: Record<'fresh' | 'stale' | 'outdated', string> = {
  fresh: 'text-green-600',
  stale: 'text-amber-600',
  outdated: 'text-red-600',
}

const spanClasses: Record<NonNullable<CardShellProps['spanCols']>, string> = {
  1: '',
  2: 'md:col-span-2',
  3: 'md:col-span-3',
  4: 'md:col-span-4',
}

export function CardShell({
  cardKey, title, subtitle, heroNum, heroSlot, heroCaption, empty, severity = 'ok',
  asOfLabel, asOfFreshness = 'fresh', asOfMs,
  menuSlot,
  viewAllHref, viewAllLabel = 'View all →',
  spanCols, children,
}: CardShellProps) {
  // Empty/dim styling: the caller's `empty` when given; else heroNum when no
  // slot, and no dim treatment when a slot is in play (the slot owns its own
  // visual signal).
  const isEmpty = empty ?? (heroSlot === undefined && (heroNum === 0 || heroNum === '0'))
  const spanClass = spanCols ? spanClasses[spanCols] : ''

  return (
    <div
      data-card-key={cardKey}
      className={`relative bg-white border ${isEmpty ? 'border-gray-100 bg-gray-50' : 'border-gray-200'} rounded-lg p-4 ${spanClass}`}
    >
      <div className="flex items-start justify-between gap-2 mb-2">
        <div className="min-w-0">
          <h3 className={`text-sm font-semibold ${isEmpty ? 'text-gray-400' : 'text-gray-900'}`}>{title}</h3>
          <p className="text-xs text-gray-500 mt-0.5">{subtitle}</p>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {heroSlot ?? (heroNum !== undefined && (
            heroCaption ? (
              <div className="flex flex-col items-end">
                <div className={`text-2xl font-bold tabular-nums leading-none ${heroNumColors[severity]}`}>
                  {heroNum}
                </div>
                <div className="text-xs font-normal text-gray-500 whitespace-nowrap mt-1">{heroCaption}</div>
              </div>
            ) : (
              <div className={`text-2xl font-bold tabular-nums leading-none ${heroNumColors[severity]}`}>
                {heroNum}
              </div>
            )
          ))}
          {menuSlot}
        </div>
      </div>
      {children}
      {/* The "view all" link takes `inline-flex items-center` in place of
          `inline-block`: an inline-block honours the min-height but leaves its
          label pinned to the top of the 44px box. Measured desktop-identical
          either way (e2e/tap-targets/anchor-shape-probe.mjs, case C), so
          centring the label is free — hence the `md:inline-block`, which
          restores the exact pristine spelling from `md` up. */}
      {viewAllHref && (
        <Link
          href={viewAllHref}
          className={cn(
            'text-xs font-medium text-blue-600 hover:text-blue-700 mt-2 inline-flex items-center md:inline-block',
            TAP_MD,
          )}
        >
          {viewAllLabel}
        </Link>
      )}
      {asOfMs !== undefined ? (
        // Read once per render and handed down, so CardFreshness never reads
        // the clock itself. Server callers run this in the SSR pass; the one
        // client caller (LackingRelieversCard) only has asOfMs after its
        // post-mount fetch, so this branch never renders during hydration.
        <CardFreshness asOfMs={asOfMs} initialNowMs={Date.now()} />
      ) : asOfLabel ? (
        <span className={`absolute bottom-1.5 right-2 text-[9px] ${freshnessColors[asOfFreshness ?? 'fresh']}`}>
          {asOfLabel}
        </span>
      ) : null}
    </div>
  )
}
