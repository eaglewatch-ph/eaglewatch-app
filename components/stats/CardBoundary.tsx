'use client'
// components/stats/CardBoundary.tsx
// The containment layer for the two statistics dashboards (UIR + Critical
// Incident). Before this there were ZERO error boundaries across
// components/{ci-stats,stats,uir-stats}: one uncontained throw in one card blanked
// the whole page. ChartCard's `state === 'error'` is a PROP the caller sets — it
// describes a fetch the caller already knows failed, and catches nothing.
//
// Class component because React error boundaries cannot be expressed as hooks
// (the API requires getDerivedStateFromError / componentDidCatch). Modelled on
// components/dashboard/CardErrorBoundary, but the fallback renders INSIDE an
// existing card/section shell, so it draws no border of its own.
//
// Two variants, because the two dashboards throw in two different places:
//
//  - `card`    — wraps a card's body inside ChartCard. Catches a throw while the
//                chart or the table twin renders, e.g. TreemapChart.impl calling
//                size.toLocaleString() on the synthetic recharts root node.
//  - `section` — wraps TieredSection's render-prop output. Catches a throw while
//                a section computes its cards' props, e.g. `r.kpis.total` or
//                `.map()` on a key the RPC was never asked for and so omitted.
//                A card-level boundary cannot catch these: they happen above the
//                card, while its element is still being built.
import { Component, type ErrorInfo, type ReactNode } from 'react'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

type Props = {
  /** Card id or section id — the log line's only handle on WHICH card broke. */
  label: string
  variant?: 'card' | 'section'
  /** Refetch, where the caller has one. Runs in addition to clearing the error. */
  onRetry?: () => void
  children: ReactNode
}

type State = { error: Error | null }

export class CardBoundary extends Component<Props, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[stats CardBoundary]', this.props.variant ?? 'card', this.props.label, error, info.componentStack)
  }

  reset = () => {
    this.setState({ error: null })
    this.props.onRetry?.()
  }

  render() {
    const { error } = this.state
    if (!error) return this.props.children
    const section = this.props.variant === 'section'
    return (
      <div
        role="alert"
        data-card-error={this.props.label}
        className={cn(
          section
            ? 'rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800'
            : 'py-6 text-center text-sm text-gray-600',
        )}
      >
        <p>
          {section
            ? 'This section could not load.'
            : "This card didn't load. Your filters are kept."}
        </p>
        <button
          type="button"
          onClick={this.reset}
          className={cn(TAP_MD, section ? 'mt-1 underline' : 'mt-2 rounded-md border px-3 text-blue-700')}
        >
          Retry
        </button>
      </div>
    )
  }
}
