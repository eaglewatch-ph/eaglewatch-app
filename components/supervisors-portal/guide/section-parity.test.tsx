// components/supervisors-portal/guide/section-parity.test.tsx
//
// Guards the bilingual contract: both language files cover SECTION_IDS 1:1
// in order, and every section shows the same figure set (screenshots are
// shared; only captions are per-language).

import { describe, it, expect } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ReactNode } from 'react'
import { SECTION_IDS } from './sections'
import { EN_SECTIONS } from './content-en'
import { TL_SECTIONS } from './content-tl'

function figSrcs(body: ReactNode): string[] {
  const html = renderToStaticMarkup(<>{body}</>)
  return [...html.matchAll(/<img[^>]*src="([^"]+)"/g)].map((m) => m[1])
}

describe('portal guide EN/TL parity', () => {
  it('EN covers SECTION_IDS 1:1 in order', () => {
    expect(EN_SECTIONS.map((s) => s.id)).toEqual([...SECTION_IDS])
  })

  it('TL covers SECTION_IDS 1:1 in order', () => {
    expect(TL_SECTIONS.map((s) => s.id)).toEqual([...SECTION_IDS])
  })

  it('every section renders the same figures in both languages', () => {
    for (let i = 0; i < SECTION_IDS.length; i++) {
      expect(figSrcs(TL_SECTIONS[i].body), `section ${SECTION_IDS[i]}`)
        .toEqual(figSrcs(EN_SECTIONS[i].body))
    }
  })

  it('sections have non-empty labels in both languages', () => {
    for (const s of [...EN_SECTIONS, ...TL_SECTIONS]) {
      expect(s.label.trim().length).toBeGreaterThan(0)
    }
  })

  it('the licences section renders its heading and the Notify now steps in both languages', () => {
    for (const [name, sections] of [['EN', EN_SECTIONS], ['TL', TL_SECTIONS]] as const) {
      const sec = sections.find((x) => x.id === 'licences')
      expect(sec, `${name} licences section`).toBeDefined()
      expect(sec!.label.trim().length).toBeGreaterThan(0)
      const html = renderToStaticMarkup(<>{sec!.body}</>)
      // Real on-screen labels are quoted verbatim in both languages.
      for (const label of ['Notify now', 'Send now', 'Last notice', 'File renewed licence photo', 'Expired — should be off duty', 'Notify at most 50 guards at a time']) {
        expect(html, `${name}: ${label}`).toContain(label)
      }
    }
  })
})
