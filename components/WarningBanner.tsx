'use client'

// components/WarningBanner.tsx
// The amber "your browser is stopping you from getting in" panel, shared by the
// two banners that say it: InAppBrowserBanner (Google refuses OAuth inside an
// embedded WebView) and SiteDataBlockedBanner (cookies / site data denied for
// this origin). Both sit on the sign-in page, both had hand-rolled the same
// card chrome and the same warning triangle.
//
// This is deliberately a SHELL, not a banner: it owns the frame, the icon, the
// title and the lead paragraph, and nothing else. Everything below — the
// copy-link button, the OS-specific instructions, the details/summary
// disclosure — stays in the banner that owns it. The two banners are siblings,
// not variants of one thing, and folding their bodies together here would make
// every future change to one of them a change to both.
//
// The markup this renders is byte-for-byte what the two banners rendered before
// it existed, save one fix the shared shell forced into the open: the icon is
// now always `aria-hidden`, where InAppBrowserBanner's was not.
// components/__tests__/warning-banner-markup.test.tsx pins the rest.

import type { ReactNode } from 'react'

/**
 * The warning triangle both banners show. Always `aria-hidden` — every title
 * it sits beside already states the problem in words, so announcing the icon
 * too would read the warning twice.
 */
export function WarningIcon({ className }: { className: string }) {
  return (
    <svg
      className={className}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={2}
      aria-hidden
    >
      <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v2m0 4h.01M5.07 19h13.86c1.54 0 2.5-1.67 1.73-3L13.73 4a2 2 0 00-3.46 0L3.34 16c-.77 1.33.19 3 1.73 3z" />
    </svg>
  )
}

export interface WarningBannerProps {
  /** Bold first line — what is wrong, in the guard's terms. */
  title: ReactNode
  /** The sentence under it — the consequence, and what to do about it. */
  description: ReactNode
  /** Instructions, buttons, anything else the owning banner adds below. */
  children?: ReactNode
}

export default function WarningBanner({
  title,
  description,
  children,
}: WarningBannerProps) {
  return (
    <div className="text-left bg-amber-50 border border-amber-200 rounded-xl p-4 mb-5 space-y-3">
      <div className="flex items-start gap-2">
        <WarningIcon className="w-5 h-5 flex-shrink-0 text-amber-600 mt-0.5" />
        <div>
          <p className="text-sm font-semibold text-amber-900">{title}</p>
          <p className="text-xs text-amber-800 mt-1">{description}</p>
        </div>
      </div>
      {children}
    </div>
  )
}
