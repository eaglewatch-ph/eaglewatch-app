'use client'
// components/RootWidgetBoundary.tsx
//
// ── WHY THIS EXISTS ────────────────────────────────────────────────────────
// app/layout.tsx renders five client widgets on EVERY route, as siblings of
// {children}: ProgressBar, ChunkErrorReloader, StaleDeployNotice,
// RegisterServiceWorker and InstallPrompt. They sit ABOVE every nested
// error.tsx, so no route-segment boundary can catch them — Next.js falls
// straight through to app/global-error.tsx, which replaces the entire
// document. One throw in any of the five and every page of the app reads
// "Something went wrong".
//
// That is not hypothetical. PR #1168: InstallPrompt read `localStorage`, Chrome
// denies that per origin when "Cookies and site data" is blocked, the PROPERTY
// READ throws, and a guard in the field lost the whole app to a dismissible
// install banner.
//
// Fixing that one API was necessary but is not a strategy — we cannot audit our
// way to safety across every locked-down WebView and MDM policy forever. So the
// containment goes here instead: not one of these five is load-bearing for
// rendering a page. Every one of them is a resilience or convenience widget.
// A defect in the thing protecting the app must never be able to destroy the
// app. This turns the blast radius from "every page, every route" into "that
// one widget is missing for this page load".
//
// ── WHAT IT DOES AND DOES NOT CATCH ────────────────────────────────────────
// CATCHES: throws during render, and throws in useEffect / useLayoutEffect
// bodies — React surfaces commit-phase effect errors to the nearest boundary,
// which is exactly how the #1168 localStorage read reached global-error.
// DOES NOT CATCH: rejected promises (an unhandled rejection is not a React
// error), or throws inside DOM event handlers. Those route to Sentry's own
// globalHandlers instead and do not take the app down, so they are out of
// scope here — but do not read this boundary as a licence to stop handling
// them at the call site.
//
// ── WHY THE FALLBACK IS `null` ─────────────────────────────────────────────
// These widgets are invisible chrome. An error card where the install prompt
// should be tells a guard nothing they can act on and is worse than the silence.
// The failure is made loud where it can actually be acted on — Sentry, tagged
// by widget — so a broken widget is never silent to US, only to the guard.
//
// Class component because React error boundaries cannot be expressed as hooks.
// Modelled on components/dashboard/CardErrorBoundary + components/stats/CardBoundary.

import { Component, type ErrorInfo, type ReactNode } from 'react'
import { captureExceptionLazy } from '@/lib/monitoring/sentry-lazy'

type Props = {
  /** Which widget this wraps — the only handle Sentry has on WHICH one broke. */
  label: string
  children: ReactNode
}

type State = { failed: boolean }

export class RootWidgetBoundary extends Component<Props, State> {
  state: State = { failed: false }

  static getDerivedStateFromError(): State {
    return { failed: true }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // Belt and braces: this runs on the crash path, and a throw HERE would
    // escape the boundary and land us right back at global-error — the exact
    // outcome the whole file exists to prevent.
    try {
      console.error('[RootWidgetBoundary]', this.props.label, error, info.componentStack)
      // captureExceptionLazy never rejects; the catch is for a synchronous
      // throw before it gets that far (e.g. a broken module graph).
      void captureExceptionLazy(error, {
        level: 'error',
        tags: { root_widget: this.props.label },
      })
    } catch {
      /* nothing left to do — reporting a reporting failure has no audience */
    }
  }

  render() {
    // No retry affordance on purpose: nothing here is user-initiated, and a
    // widget that threw once on this device will throw again on re-mount
    // (a denied origin stays denied). It comes back on the next page load.
    return this.state.failed ? null : this.props.children
  }
}

export default RootWidgetBoundary
