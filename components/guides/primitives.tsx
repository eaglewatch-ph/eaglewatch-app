// components/guides/primitives.tsx
//
// Shared primitives for in-app guides (admin Post Inspections guide + the
// Supervisors Portal guide). Extracted from the admin GuideTab with no
// visual change — both guides render identical DOM through these, which is
// the "two guides can't drift" mechanism.

import type { ReactNode } from 'react'

export type TocEntry = { id: string; label: string }

/** Figure + caption. Bind the guide's asset base once: `const Fig = makeFig('/guides/foo')`. */
export function makeFig(assetBase: string) {
  return function Fig({ src, alt, caption, narrow }: {
    src: string; alt: string; caption: string; narrow?: boolean
  }) {
    return (
      <figure className={`my-4 ${narrow ? 'max-w-sm' : ''}`}>
        {/* Plain <img>: static repo asset, no remote loader needed. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={`${assetBase}/${src}`} alt={alt} loading="lazy"
          className="w-full rounded-lg border shadow-sm" />
        <figcaption className="mt-1.5 text-xs text-gray-500">{caption}</figcaption>
      </figure>
    )
  }
}

/** Guide header: title + intro on the left, actions (print button, language
 *  toggle, …) top-right; actions wrap below the intro on narrow screens.
 *  `titleAs` picks the heading element — h1 for a standalone page (portal
 *  guide), h2 when the guide is a tab inside a page (admin guide). */
export function GuideHeader({ title, intro, actions, titleAs: Title = 'h1' }: {
  title: string; intro: ReactNode; actions?: ReactNode; titleAs?: 'h1' | 'h2'
}) {
  return (
    <header className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0 flex-1 basis-64">
        <Title className="text-lg font-semibold text-gray-900">{title}</Title>
        <p className="mt-1 text-sm text-gray-600">{intro}</p>
      </div>
      {actions && (
        <div className="no-print flex shrink-0 flex-wrap items-center gap-2">{actions}</div>
      )}
    </header>
  )
}

/** Numbered section heading — the number derives from TOC order, so
 *  reordering/inserting sections stays a one-place change. scroll-mt keeps
 *  TOC anchor jumps from landing flush against the viewport edge. */
export function makeH2(toc: readonly TocEntry[]) {
  return function H2({ id, children }: { id: string; children: ReactNode }) {
    const n = toc.findIndex((t) => t.id === id) + 1
    return (
      <h2 id={id} className="mt-10 flex scroll-mt-6 items-baseline gap-2 border-b pb-2 text-lg font-semibold text-gray-900">
        <span className="text-gray-400">{n}.</span> {children}
      </h2>
    )
  }
}

/** The "On this page" contents block. Hidden in print via .no-print. */
export function GuideToc({ toc, label = 'Guide contents', heading = 'On this page' }: {
  toc: readonly TocEntry[]; label?: string; heading?: string
}) {
  return (
    <nav aria-label={label}
      className="no-print mt-4 rounded-lg border bg-gray-50 p-4 text-sm">
      <div className="mb-2 font-medium text-gray-700">{heading}</div>
      <ol className="list-inside list-decimal space-y-1 text-blue-700">
        {toc.map((t) => (
          <li key={t.id}><a className="rounded-sm hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-600" href={`#${t.id}`}>{t.label}</a></li>
        ))}
      </ol>
    </nav>
  )
}

/** Print face: isolation from the app chrome is the shared .print-root /
 *  .no-print rule in app/globals.css; this adds the guide's own layout.
 *  Figures never split across pages; headings keep their first paragraph. */
export function GuidePrintStyles() {
  return (
    <style>{`
      @media print {
        @page { margin: 14mm; }
        .print-root { max-width: none !important; }
        .print-root figure { break-inside: avoid; }
        .print-root h2 { break-after: avoid; }
        .print-root table { break-inside: avoid; }
        .print-root a { color: inherit; text-decoration: none; }
      }
    `}</style>
  )
}
