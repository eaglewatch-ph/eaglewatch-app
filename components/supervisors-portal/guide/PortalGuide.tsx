'use client'

// components/supervisors-portal/guide/PortalGuide.tsx
//
// The Supervisors Portal guide — one client component (client only for the
// EN ⇄ Taglish toggle; zero fetches, all content ships in the bundle).
// One source, two faces: this page is the always-current master; the shared
// GuidePrintStyles turn the same DOM into the paper/PDF face (dated
// snapshots per language are committed to docs/guides/). Default language
// is Taglish (owner decision); the choice persists in localStorage with
// SSR-safe hydration (render the default, apply the stored choice on mount).

import { useEffect, useMemo, useState } from 'react'
import { ChevronUp } from 'lucide-react'
import { makeH2, GuideHeader, GuideToc, GuidePrintStyles } from '@/components/guides/primitives'
import GuidePrintButton from '@/components/guides/GuidePrintButton'
import { TAP_ALWAYS, TAP_ICON_ALWAYS } from '@/lib/ui/tap-target'
import { EN_SECTIONS } from './content-en'
import { TL_SECTIONS } from './content-tl'
import { readStorage, writeStorage } from '@/lib/safe-storage'

type Lang = 'en' | 'tl'
const STORAGE_KEY = 'portal-guide-lang'

const UI: Record<Lang, {
  title: string; intro: string; tocLabel: string; tocHeading: string
  print: string; footer: string; langGroup: string; backToTop: string
}> = {
  en: {
    title: 'Supervisors Portal — Guide',
    intro: 'How to use the portal day to day: the DAR, inspection rounds, your roster, movements and requests, and everything else — written for field supervisors. Last updated 17 November 2026.',
    tocLabel: 'Guide contents',
    tocHeading: 'On this page',
    print: 'Print / save as PDF',
    footer: 'This guide is the master copy and lives in the app (Supervisors Portal → More → Guide). Printed/PDF copies are dated snapshots — check the app for the current version.',
    langGroup: 'Guide language',
    backToTop: 'Back to top',
  },
  tl: {
    title: 'Gabay sa Supervisors Portal',
    intro: 'Paano gamitin ang portal araw-araw: ang DAR, inspection rounds, ang roster mo, movements at requests, at iba pa — isinulat para sa mga field supervisor. Huling update: 17 Nobyembre 2026.',
    tocLabel: 'Nilalaman ng gabay',
    tocHeading: 'Nasa page na ito',
    print: 'I-print / i-save as PDF',
    footer: 'Ang guide na ito ang master copy at nakatira sa app (Supervisors Portal → More → Guide). Ang printed/PDF na kopya ay dated snapshot — ang app ang laging pinakabago.',
    langGroup: 'Wika ng gabay',
    backToTop: 'Balik sa taas',
  },
}

export default function PortalGuide() {
  const [lang, setLang] = useState<Lang>('tl')
  const [showTop, setShowTop] = useState(false)

  // SSR-safe hydration: render the Taglish default, apply the stored choice
  // after mount (avoids a server/client text mismatch).
  useEffect(() => {
    const stored = readStorage(STORAGE_KEY)
    if (stored === 'en' || stored === 'tl') setLang(stored)
  }, [])

  // Back-to-top affordance for a very long single page.
  useEffect(() => {
    const onScroll = () => setShowTop(window.scrollY > 600)
    window.addEventListener('scroll', onScroll, { passive: true })
    onScroll()
    return () => window.removeEventListener('scroll', onScroll)
  }, [])

  const pick = (l: Lang) => {
    setLang(l)
    writeStorage(STORAGE_KEY, l) // no-op on private mode / denied site data
  }

  const scrollTop = () => {
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    window.scrollTo({ top: 0, behavior: reduce ? 'auto' : 'smooth' })
  }

  const sections = lang === 'en' ? EN_SECTIONS : TL_SECTIONS
  const toc = useMemo(() => sections.map(({ id, label }) => ({ id, label })), [sections])
  const H2 = useMemo(() => makeH2(toc), [toc])
  const ui = UI[lang]

  const pill = (l: Lang, label: string) => (
    <button
      type="button"
      onClick={() => pick(l)}
      aria-pressed={lang === l}
      className={`rounded-full px-3 py-1.5 text-sm font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-600 ${TAP_ALWAYS} ${
        lang === l ? 'bg-blue-600 text-white' : 'text-gray-600 hover:bg-gray-100'
      }`}
    >
      {label}
    </button>
  )

  return (
    <div className="print-root max-w-3xl">
      <GuidePrintStyles />

      <GuideHeader
        title={ui.title}
        intro={ui.intro}
        actions={
          <>
            <div className="inline-flex items-center gap-1 rounded-full border bg-white p-1"
              role="group" aria-label={ui.langGroup}>
              {pill('tl', 'Taglish')}
              {pill('en', 'English')}
            </div>
            <GuidePrintButton label={ui.print} />
          </>
        }
      />

      <GuideToc toc={toc} label={ui.tocLabel} heading={ui.tocHeading} />

      <div className="mt-2 space-y-4 text-sm leading-6 text-gray-800">
        {sections.map((s) => (
          <section key={s.id}>
            <H2 id={s.id}>{s.label}</H2>
            {s.body}
          </section>
        ))}

        <p className="mt-8 border-t pt-4 text-xs text-gray-500">{ui.footer}</p>
      </div>

      {showTop && (
        <button
          type="button"
          onClick={scrollTop}
          aria-label={ui.backToTop}
          className={`no-print fixed bottom-[calc(5.5rem+env(safe-area-inset-bottom))] right-4 z-40 rounded-full border bg-white/95 p-3 text-gray-700 shadow-md backdrop-blur hover:bg-gray-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-600 md:bottom-6 ${TAP_ICON_ALWAYS}`}
        >
          <ChevronUp className="h-5 w-5" aria-hidden />
        </button>
      )}
    </div>
  )
}
