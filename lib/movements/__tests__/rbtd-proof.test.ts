// rbtdProof: the proof-file count and links of a waiting return request (#2609 PR 3b-2b, design §13.3). Each case names the failure it catches.
import { describe, expect, it } from 'vitest'
import { rbtdProof, type RbtdProofLeave, type RbtdProofRow } from '../rbtd-proof'

const RBTD = '11111111-0000-4000-8000-000000000001'
const LEAVE = '22222222-0000-4000-8000-000000000002'
const LEAVE_2 = '22222222-0000-4000-8000-000000000003'
const key = (slot: string, name: string) => `movement-documents/guard-movements/${slot}/33333333-0000-4000-8000-000000000004/${name}`

const row = (over: Partial<RbtdProofRow> = {}): RbtdProofRow => ({
  id: RBTD, rbtd_leave_type: 'on_sick_leave', rbtd_leave_start: '2026-12-01', ...over,
})
const leave = (over: Partial<RbtdProofLeave> = {}): RbtdProofLeave => ({
  id: LEAVE, movement_type: 'on_sick_leave', effective_date: '2026-12-01', ...over,
})
const href = (id: string, col: string) => `/api/movements/attachment?m=${id}&col=${col}`

describe('rbtdProof', () => {
  it('counts the screening proof carried over from the original leave and links it with the LEAVE id', () => {
    // Catches: a request whose proof sits on the leave reading "Proof: none" (or linking the RBTD id, a file that is not there).
    const p = rbtdProof(
      row({ rbtd_texted_attachment_url: key('rbtd_texted_attachment', '1-a.jpg') }),
      [leave({ scr_called_attachment_url: key('scr_called_attachment', '1-b.png'), scr_proof_attachment_url: key('scr_proof_attachment', '1-c.pdf') })],
    )
    expect(p.count).toBe(3)
    const carried = p.files.filter((f) => f.fromLeave)
    expect(carried.map((f) => f.href)).toEqual([href(LEAVE, 'scr_called_attachment_url'), href(LEAVE, 'scr_proof_attachment_url')])
    expect(carried.every((f) => f.label.endsWith('(from leave)'))).toBe(true)
    expect(p.files.find((f) => !f.fromLeave)?.href).toBe(href(RBTD, 'rbtd_texted_attachment_url'))
  })

  it('an own file wins over the carried one for the same slot (no double count)', () => {
    // Catches: the same slot counted twice when the filer re-uploaded the file on the return request.
    const p = rbtdProof(
      row({ rbtd_texted_attachment_url: key('rbtd_texted_attachment', '1-a.jpg') }),
      [leave({ scr_texted_attachment_url: key('scr_texted_attachment', '1-z.jpg') })],
    )
    expect(p.count).toBe(1)
    expect(p.files[0].fromLeave).toBe(false)
  })

  it('counts a legacy URL and marks images by extension', () => {
    // Catches: a pre-move legacy photos URL dropped from the count, or its thumbnail not shown.
    const legacy = 'https://x.supabase.co/storage/v1/object/public/photos/guard-movements/rbtd_proof_attachment/u/1-a.JPG'
    const p = rbtdProof(row({ rbtd_proof_attachment_url: legacy }), [leave()])
    expect(p.count).toBe(1)
    expect(p.files[0]).toMatchObject({ href: href(RBTD, 'rbtd_proof_attachment_url'), image: true, fromLeave: false })
  })

  it('no files anywhere is a real 0 (a leave that is not carry-eligible, nothing attached)', () => {
    // Catches: "none" shown as "—" (unknown) for a request that really has nothing, hiding that the filer sent no proof.
    const p = rbtdProof(row({ rbtd_leave_type: null, rbtd_leave_start: null }), [])
    expect(p).toEqual({ count: 0, files: [] })
    expect(rbtdProof(row(), [leave()]).count).toBe(0)
  })

  it('a failed leave lookup gives an unknown count, never 0', () => {
    // Catches: a swallowed query error reading "Proof: none" while the proof sits on the leave.
    expect(rbtdProof(row({ rbtd_texted_attachment_url: key('rbtd_texted_attachment', '1-a.jpg') }), 'error').count).toBeNull()
  })

  it('two leaves with the same type and start date give an unknown count and carry nothing', () => {
    // Catches: proof carried from the wrong one of two ambiguous leaves.
    const p = rbtdProof(row(), [
      leave({ scr_texted_attachment_url: key('scr_texted_attachment', '1-a.jpg') }),
      leave({ id: LEAVE_2, scr_called_attachment_url: key('scr_called_attachment', '1-b.jpg') }),
    ])
    expect(p.count).toBeNull()
    expect(p.files).toEqual([])
  })

  it('a carry-eligible request with an empty screening slot and no matching leave is unknown, not 0', () => {
    // Catches: "none" shown when the leave could not be found (only a nearby date) and might hold the proof.
    expect(rbtdProof(row(), [leave({ effective_date: '2026-11-28' })]).count).toBeNull()
    expect(rbtdProof(row(), []).count).toBeNull()
    // control: all three own screening slots filled, so no lookup is needed
    const full = row({
      rbtd_texted_attachment_url: key('rbtd_texted_attachment', '1-a.jpg'),
      rbtd_called_attachment_url: key('rbtd_called_attachment', '1-b.jpg'),
      rbtd_proof_attachment_url: key('rbtd_proof_attachment', '1-c.jpg'),
    })
    expect(rbtdProof(full, []).count).toBe(3)
  })

  it('an invalid stored reference makes the count unknown and is never linked', () => {
    // Catches: a malformed ref counted as a file (or linked to a 400) and a wrong number shown as exact.
    const p = rbtdProof(
      row({ rbtd_leave_type: null, rbtd_leave_start: null, rbtd_proof_attachment_url: 'guard-movements/bare-key.jpg', rbtd_called_attachment_url: key('rbtd_called_attachment', '1-a.jpg') }),
      [],
    )
    expect(p.count).toBeNull()
    expect(p.files.map((f) => f.href)).toEqual([href(RBTD, 'rbtd_called_attachment_url')])
  })

  it('a well-formed reference outside the movement namespace is not counted or linked', () => {
    // Catches: an IAS-namespace key in a movement column counted as proof and linked to a URL the attachment route answers 404.
    const p = rbtdProof(
      row({
        rbtd_leave_type: null, rbtd_leave_start: null,
        rbtd_proof_attachment_url: 'movement-documents/ias/33333333-0000-4000-8000-000000000004/1-a.jpg',
        rbtd_called_attachment_url: key('rbtd_called_attachment', '1-b.jpg'),
      }),
      [],
    )
    expect(p.count).toBeNull()
    expect(p.files.map((f) => f.href)).toEqual([href(RBTD, 'rbtd_called_attachment_url')])
  })

  it('pdf, svg and heic are links, never images', () => {
    // Catches: an <img> for a file the browser cannot (or must not) draw inline: a script-capable svg, a pdf.
    const p = rbtdProof(
      row({
        rbtd_leave_type: null, rbtd_leave_start: null,
        rbtd_attachment_url: key('rbtd_attachment', '1-a.pdf'),
        rbtd_guard_explanation_url: key('rbtd_guard_explanation', '1-b.svg'),
        rbtd_atd_attachment_url: key('rbtd_atd_attachment', '1-c.heic'),
        rbtd_proof_attachment_url: key('rbtd_proof_attachment', '1-d.webp'),
      }),
      [],
    )
    expect(p.count).toBe(4)
    // column order: attachment, proof, explanation, atd
    expect(p.files.map((f) => f.image)).toEqual([false, true, false, false])
  })

  it('the client never gets a stored reference, only routes', () => {
    // Catches: a raw private key leaking into the RSC payload.
    const p = rbtdProof(row({ rbtd_proof_attachment_url: key('rbtd_proof_attachment', '1-a.jpg') }), [leave()])
    expect(JSON.stringify(p)).not.toContain('movement-documents')
    expect(JSON.stringify(p)).not.toContain('guard-movements')
  })
})
