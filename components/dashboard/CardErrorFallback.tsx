// components/dashboard/CardErrorFallback.tsx
'use client'

import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

type CardErrorFallbackProps = {
  cardKey: string
  title: string
  fallbackHref?: string
  error: Error
  reset: () => void
}

export function CardErrorFallback({
  cardKey, title, fallbackHref, error, reset,
}: CardErrorFallbackProps) {
  return (
    <div
      data-card-key={cardKey}
      data-error="true"
      className="relative bg-red-50 border border-red-200 rounded-lg p-4"
    >
      <h3 className="text-sm font-semibold text-red-800"><span aria-hidden="true">⚠ </span>Couldn&apos;t load</h3>
      <p className="text-xs text-red-700 mt-0.5">{title} · query failed</p>
      <p className="text-xs text-red-600 mt-2" title={error.message}>
        Network or server error. Retry or open the full page.
      </p>
      <div className="flex gap-2 mt-3">
        <button
          type="button"
          onClick={reset}
          className={cn(
            'text-xs px-2 py-1 rounded bg-red-100 text-red-800 font-medium hover:bg-red-200',
            TAP_MD,
          )}
        >
          ↻ Retry
        </button>
        {fallbackHref && (
          <a
            href={fallbackHref}
            className={cn(
              'text-xs px-2 py-1 rounded bg-white border border-red-200 text-red-700 hover:bg-red-50',
              'inline-flex items-center md:inline',
              TAP_MD,
            )}
          >
            Open page anyway
          </a>
        )}
      </div>
    </div>
  )
}
