// components/dashboard/OpsPills.tsx
// Tier 7 ops health pills with click-to-drill-in. Each issue pill is a
// button that opens a popover listing the underlying rows. Healthy pills
// collapse into a single "N systems healthy" chip.
'use client'
import Link from 'next/link'
import { useEffect, useRef, useState, useTransition } from 'react'
import type { OpsPill } from '@/lib/dashboard/actions/ops-pills'
import {
  getOpsPillDetails,
  type OpsPillDetails,
  type OpsPillKey,
} from '@/lib/dashboard/actions/ops-pill-details'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, loadFailedText } from '@/lib/ui/failure-text'

const pillClass = {
  green: 'border border-green-200 bg-green-50 text-green-800',
  amber: 'border border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100',
  red:   'border-2 border-red-300 bg-red-50 text-red-800 font-semibold hover:bg-red-100',
} as const

const dotClass = {
  green: 'bg-green-600',
  amber: 'bg-amber-500',
  red:   'bg-red-600',
} as const

export function OpsPills({ pills }: { pills: OpsPill[] }) {
  const healthy = pills.filter(p => p.state === 'green')
  const issues  = pills.filter(p => p.state !== 'green')

  // Single open key — only one popover at a time.
  const [openKey, setOpenKey] = useState<OpsPillKey | null>(null)
  const [details, setDetails] = useState<OpsPillDetails | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()
  const latestOpenRef = useRef<OpsPillKey | null>(null)
  const containerRef = useRef<HTMLDivElement | null>(null)

  // Fetch details when the open key changes.
  useEffect(() => {
    latestOpenRef.current = openKey
    if (openKey == null) {
      setDetails(null)
      setError(null)
      return
    }
    setDetails(null)
    setError(null)
    startTransition(async () => {
      try {
        const res = await getOpsPillDetails(openKey)
        if (latestOpenRef.current !== openKey) return
        setDetails(res)
      } catch (e) {
        if (latestOpenRef.current !== openKey) return
        if (isNextRedirect(e)) return // signed out: requireAdmin() redirects, navigation in progress
        addBreadcrumbLazy('load.failed', 'ops-pills:details')
        setError(actionFailureText(e, loadFailedText('this list')))
      }
    })
  }, [openKey])

  // Close popover on outside click and on Escape.
  useEffect(() => {
    if (openKey == null) return
    const onDown = (e: MouseEvent) => {
      if (!containerRef.current) return
      if (!containerRef.current.contains(e.target as Node)) setOpenKey(null)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenKey(null)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [openKey])

  if (pills.length === 0) return null

  return (
    <div ref={containerRef} className="relative flex flex-wrap gap-2 mt-4">
      {healthy.length > 0 && (
        <span className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs ${pillClass.green}`}>
          <span aria-hidden="true" className={`w-1.5 h-1.5 rounded-full ${dotClass.green}`} />
          <span aria-hidden="true">✓</span> {healthy.length} system{healthy.length !== 1 ? 's' : ''} healthy
          <span className="text-green-600 ml-1 text-[10px]" aria-hidden="true">
            ({healthy.map(p => p.label).join(' · ')})
          </span>
        </span>
      )}
      {issues.map((p) => {
        const isOpen = openKey === p.key
        return (
          <button
            key={p.key}
            type="button"
            onClick={() => setOpenKey(isOpen ? null : (p.key as OpsPillKey))}
            aria-expanded={isOpen}
            aria-haspopup="dialog"
            aria-label={`${p.label}: ${p.value} — click to see the list`}
            className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs transition-colors cursor-pointer ${TAP_MD} ${pillClass[p.state]} ${isOpen ? 'ring-2 ring-offset-1 ring-amber-300' : ''}`}
          >
            <span aria-hidden="true" className={`w-1.5 h-1.5 rounded-full ${dotClass[p.state]}`} />
            {p.label}: {p.value}
            <span aria-hidden="true" className="ml-1 text-[10px] opacity-60">
              {isOpen ? '▾' : '▸'}
            </span>
          </button>
        )
      })}

      {openKey != null && (
        <div
          role="dialog"
          aria-label="Ops pill details"
          className="absolute left-0 top-full mt-2 z-30 bg-white border border-gray-200 rounded-lg shadow-lg w-[min(520px,calc(100vw-32px))] max-h-[60dvh] overflow-y-auto"
        >
          {error ? (
            <div className="p-4 text-xs text-red-700 bg-red-50">
              <strong className="block mb-1">Failed to load</strong>
              <span className="font-mono text-[11px]">{error}</span>
            </div>
          ) : !details || pending ? (
            <div className="p-4 text-xs text-gray-500">Loading…</div>
          ) : (
            <>
              <div className="px-4 py-3 border-b border-gray-100 flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <h4 className="text-sm font-semibold text-gray-900">{details.title}</h4>
                  <p className="text-[11px] text-gray-500 mt-0.5">
                    {details.totalCount === 0
                      ? details.emptyMessage
                      : `Showing ${Math.min(details.items.length, details.totalCount)} of ${details.totalCount}`}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setOpenKey(null)}
                  aria-label="Close"
                  className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center text-gray-400 hover:text-gray-700 text-lg leading-none -mt-0.5')}
                >
                  ×
                </button>
              </div>
              {details.items.length === 0 ? (
                <p className="px-4 py-6 text-xs text-gray-400 text-center">
                  {details.emptyMessage}
                </p>
              ) : (
                <ul className="divide-y divide-gray-100">
                  {details.items.map(it => {
                    const row = (
                      <div className="px-4 py-2.5 hover:bg-gray-50 transition-colors">
                        <p className="text-xs font-medium text-gray-900 truncate">{it.primary}</p>
                        {it.secondary && (
                          <p className="text-[10px] text-gray-500 truncate mt-0.5">{it.secondary}</p>
                        )}
                      </div>
                    )
                    return (
                      <li key={it.id}>
                        {it.href ? (
                          <Link href={it.href} className={cn('block', TAP_MD)}>{row}</Link>
                        ) : (
                          row
                        )}
                      </li>
                    )
                  })}
                </ul>
              )}
              {details.viewAllHref && (
                <div className="px-4 py-2.5 border-t border-gray-100 bg-gray-50">
                  <Link
                    href={details.viewAllHref}
                    className={cn('inline-flex items-center md:inline text-xs font-medium text-blue-600 hover:text-blue-700', TAP_MD)}
                  >
                    Open full list →
                  </Link>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}
