// components/dashboard/CardErrorBoundary.tsx
// Per-card React error boundary so a single card's data-fetch error
// degrades to <CardErrorFallback> instead of crashing the whole dashboard
// page (which has no co-located error.tsx wrapping the Tier 2 grid).
//
// Pair with <Suspense> upstream: Suspense handles loading, this handles
// errors. Class component because React error boundaries cannot be
// expressed as hooks (the API requires componentDidCatch /
// getDerivedStateFromError).
'use client'
import { Component, type ErrorInfo, type ReactNode } from 'react'
import { CardErrorFallback } from './CardErrorFallback'

type CardErrorBoundaryProps = {
  cardKey: string
  title: string
  fallbackHref?: string
  children: ReactNode
}

type State = { error: Error | null }

export class CardErrorBoundary extends Component<CardErrorBoundaryProps, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[CardErrorBoundary]', this.props.cardKey, error, info.componentStack)
  }

  reset = () => this.setState({ error: null })

  render() {
    if (this.state.error) {
      return (
        <CardErrorFallback
          cardKey={this.props.cardKey}
          title={this.props.title}
          fallbackHref={this.props.fallbackHref}
          error={this.state.error}
          reset={this.reset}
        />
      )
    }
    return this.props.children
  }
}
