import { describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'

vi.mock('../ChasePackButton', () => ({
  default: (p: { href: string; label: string; title?: string; fallbackFilename: string; disabled?: boolean }) => (
    <button type="button" disabled={p.disabled} title={p.title} data-href={p.href} data-fallback={p.fallbackFilename}>{p.label}</button>
  ),
}))

import DetachmentSelectionBar from '../DetachmentSelectionBar'
import { MAX_PACK_DETACHMENTS } from '@/lib/doc201/chase-downloads'
import { parseDocSelection } from '@/lib/doc201/doc-selection'
import { accessibilityChaseHref } from '@/lib/accessibility/chase-downloads'

const EF = '/dashboard/admin/deployment/expiring-files'
const ids = (n: number) => Array.from({ length: n }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)

const pdfBtn = (name: string) => screen.getByRole('button', { name })

describe('DetachmentSelectionBar packs', () => {
  it('shows the one-list PDF first, then page-per-store, then Excel', () => {
    render(<DetachmentSelectionBar detachmentIds={['a', 'b']} onClear={() => {}} />)
    const region = screen.getByRole('region', { name: 'Selected detachments' })
    expect(within(region).getAllByRole('button').map((b) => b.textContent)).toEqual(['PDF — one list', 'PDF — page per store', 'Excel', 'Clear'])
  })

  it('defaults to the chase print pack (unchanged for existing callers)', () => {
    render(<DetachmentSelectionBar detachmentIds={['a', 'b']} onClear={() => {}} />)
    const list = pdfBtn('PDF — one list')
    const pdf = pdfBtn('PDF — page per store')
    const xlsx = pdfBtn('Excel')
    expect(list.getAttribute('data-href')).toBe(`${EF}/print-pack/pdf?det=a,b&layout=list`)
    expect(pdf.getAttribute('data-href')).toBe(`${EF}/print-pack/pdf?det=a,b`)
    expect(xlsx.getAttribute('data-href')).toBe(`${EF}/print-pack/xlsx?det=a,b`)
    expect(list.getAttribute('data-fallback')).toBe('201-chase-pack-selection-list.pdf')
    expect(pdf.getAttribute('data-fallback')).toBe('201-chase-pack-selection.pdf')
    expect(xlsx.getAttribute('data-fallback')).toBe('201-chase-pack-selection.xlsx')
    expect(list.title).toBe("One PDF: one table of every guard in the 2 ticked detachments, 'Guard Name - Detachment'")
    expect(pdf.title).toBe('One PDF: a cover index + a chase list for each of the 2 ticked detachments')
  })

  it('the hard-copies pack points at the Hard copies routes with its own copy and filenames', () => {
    render(<DetachmentSelectionBar pack="hard-copies" detachmentIds={['a', 'b']} onClear={() => {}} />)
    const list = pdfBtn('PDF — one list')
    const pdf = pdfBtn('PDF — page per store')
    const xlsx = pdfBtn('Excel')
    expect(list.getAttribute('data-href')).toBe(`${EF}/hard-copies/pdf?det=a,b&layout=list`)
    expect(pdf.getAttribute('data-href')).toBe(`${EF}/hard-copies/pdf?det=a,b`)
    expect(xlsx.getAttribute('data-href')).toBe(`${EF}/hard-copies/xlsx?det=a,b`)
    expect(list.getAttribute('data-fallback')).toBe('201-hard-copies-selection-list.pdf')
    expect(pdf.getAttribute('data-fallback')).toBe('201-hard-copies-selection.pdf')
    expect(xlsx.getAttribute('data-fallback')).toBe('201-hard-copies-selection.xlsx')
    expect(list.title).toBe("One PDF: one table of every guard in the 2 ticked detachments, 'Guard Name - Detachment'")
    expect(pdf.title).toBe('One PDF: a Hard copies sheet for each of the 2 ticked detachments')
    expect(xlsx.title).toBe('One workbook: a Summary sheet + one Hard copies sheet per ticked detachment')
  })

  it('carries the document selection and paper on both PDFs, and never a label', () => {
    render(<DetachmentSelectionBar detachmentIds={['a']} selection={parseDocSelection('nbi_clearance')} paper="LEGAL" noun="store" onClear={() => {}} />)
    const list = pdfBtn('PDF — one list').getAttribute('data-href')!
    expect(list).toBe(`${EF}/print-pack/pdf?types=nbi_clearance&paper=legal&det=a&layout=list`)
    expect(pdfBtn('PDF — page per store').getAttribute('data-href')).toBe(`${EF}/print-pack/pdf?types=nbi_clearance&paper=legal&det=a`)
    expect(pdfBtn('PDF — one list').title).toBe("One PDF: one table of every guard in the 1 ticked store, 'Guard Name - Detachment'")
    expect(list).not.toContain('label')
  })

  it('uses hrefFor, filenameBase and storeWord when another page supplies them (Accessibility chase pack)', () => {
    const AC = '/dashboard/admin/deployment/accessibility/chase-pack'
    render(
      <DetachmentSelectionBar
        detachmentIds={['a', 'none']}
        onClear={() => {}}
        filenameBase="accessibility-chase-pack-selection"
        storeWord="detachment"
        hrefFor={(kind, o) => accessibilityChaseHref(kind, { keys: o.detachmentIds, layout: o.layout })}
      />,
    )
    expect(pdfBtn('PDF — one list').getAttribute('data-href')).toBe(`${AC}/pdf?det=a,none&layout=list`)
    expect(pdfBtn('PDF — page per detachment').getAttribute('data-href')).toBe(`${AC}/pdf?det=a,none`)
    expect(pdfBtn('Excel').getAttribute('data-href')).toBe(`${AC}/xlsx?det=a,none`)
    expect(pdfBtn('Excel').getAttribute('data-fallback')).toBe('accessibility-chase-pack-selection.xlsx')
  })

  it.each(['print', 'hard-copies'] as const)('%s pack: more than the maximum disables all three downloads with an explanatory title', (pack) => {
    render(<DetachmentSelectionBar pack={pack} detachmentIds={ids(MAX_PACK_DETACHMENTS + 1)} onClear={() => {}} />)
    for (const name of ['PDF — one list', 'PDF — page per store', 'Excel']) {
      const b = screen.getByRole('button', { name }) as HTMLButtonElement
      expect(b.disabled).toBe(true)
      expect(b.title).toContain(`Tick at most ${MAX_PACK_DETACHMENTS} detachments per download`)
    }
  })

  it('exactly the maximum is still allowed', () => {
    render(<DetachmentSelectionBar pack="hard-copies" detachmentIds={ids(MAX_PACK_DETACHMENTS)} onClear={() => {}} />)
    for (const name of ['PDF — one list', 'PDF — page per store', 'Excel']) expect((screen.getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(false)
  })
})
