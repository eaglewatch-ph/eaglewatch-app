// renderDdoPdf resolves every signature through lib/signatures (private bucket) and the banner through the bundled
// image resolver, then hands <DdoPdf> one `images` map. react-pdf itself is stubbed: this pins the wiring.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import sharp from 'sharp'

const m = vi.hoisted(() => ({ download: vi.fn(), renderToBuffer: vi.fn() }))
vi.mock('@react-pdf/renderer', () => ({ renderToBuffer: m.renderToBuffer }))
vi.mock('@/lib/ddo/pdf/DdoPdf', () => ({ default: () => null, BANNER_REF: '/ddo/banner.png' }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ storage: { from: () => ({ download: m.download }) } }),
}))

import { renderDdoPdf } from '@/lib/ddo/pdf/render'
import { clearSignatureMemo } from '@/lib/signatures/resolve'
import { signatureKey } from '@/lib/signatures/slots'
import type { DdoPrintGroup } from '@/lib/ddo/print-groups'

const row = { name: 'Guard One', designation: 'Guard', firearm: { kind: '—', makeCal: '—', serial: '—', validity: '—' } }
const page = (over: Partial<DdoPrintGroup['pages'][number]> = {}): DdoPrintGroup['pages'][number] => ({
  agencyEmail: '', ddoNo: 'DDO-1', dateLong: '', durationLabel: '', place: '', shiftLabel: '',
  signatories: {
    presidentName: '', presidentTitle: '', presidentSignatureUrl: 'sig:ddo-president/p.png',
    opsManagerName: '', opsManagerTitle: '', opsManagerSignatureUrl: '/ddo/sample-signature.png', // legacy path
    custodianName: '', custodianTitle: '', custodianSignatureUrl: 'sig:ddo-custodian/c.png',
    adminOfficerName: '', adminOfficerTitle: '', adminOfficerSignatureUrl: '',
  },
  rows: [row],
  ...over,
})

beforeEach(async () => {
  clearSignatureMemo()
  const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#000' } }).png().toBuffer()
  m.download.mockReset().mockImplementation(async () => ({ data: new Blob([new Uint8Array(png)]), error: null }))
  m.renderToBuffer.mockReset().mockResolvedValue(Buffer.from('pdf'))
})

const imagesPassed = () => (m.renderToBuffer.mock.calls[0][0] as { props: { images: Record<string, string> } }).props.images

describe('renderDdoPdf', () => {
  it('passes the banner and every printed signature, each as a JPEG data URL, and reads each bucket object once', async () => {
    const groups: DdoPrintGroup[] = [
      { pages: [page(), page()], voidLabel: null },
      { pages: [page({ showCustodian: false })], voidLabel: null },
    ]
    expect(await renderDdoPdf(groups)).toEqual(Buffer.from('pdf'))
    const images = imagesPassed()
    expect(Object.keys(images).sort()).toEqual([
      '/ddo/banner.png',
      signatureKey('ddo-custodian', 'sig:ddo-custodian/c.png'),
      signatureKey('ddo-ops-manager', '/ddo/sample-signature.png'),
      signatureKey('ddo-president', 'sig:ddo-president/p.png'),
    ].sort())
    for (const url of Object.values(images)) expect(url).toMatch(/^data:image\/jpeg;base64,/)
    expect(m.download.mock.calls.map((c) => c[0]).sort()).toEqual([
      'ddo-custodian/c.png', 'ddo-president/p.png', 'legacy/ddo-ops-manager.png',
    ])
  })

  it('a signature that cannot be resolved is simply absent: the PDF still renders', async () => {
    m.download.mockResolvedValue({ data: null, error: { message: 'Object not found' } })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(renderDdoPdf([{ pages: [page()], voidLabel: null }])).resolves.toBeInstanceOf(Buffer)
    expect(Object.keys(imagesPassed())).toEqual(['/ddo/banner.png'])
  })

  it('hidden additional signatories are not even read from the bucket', async () => {
    await renderDdoPdf([{ pages: [page({ showCustodian: false, showAdminOfficer: false })], voidLabel: null }])
    expect(m.download.mock.calls.map((c) => c[0]).sort()).toEqual(['ddo-president/p.png', 'legacy/ddo-ops-manager.png'])
  })
})
