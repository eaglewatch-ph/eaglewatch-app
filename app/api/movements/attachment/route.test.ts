import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

const U = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const PRIV = (k: string) => `movement-documents/${k}`
let rows: Record<string, Record<string, Record<string, unknown>>> = {}
let signed: Array<[string, number]> = []
let user: { id: string } | null = { id: 'u' }

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user } }) },
    // the session client: only rows the caller may see are in `rows` (RLS stand-in)
    from: (table: string) => ({ select: () => ({ eq: (_c: string, v: string) => ({ maybeSingle: async () => ({ data: rows[table]?.[v] ?? null, error: null }) }) }) }),
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ storage: { from: (b: string) => ({ createSignedUrl: async (k: string, ttl: number) => { signed.push([`${b}/${k}`, ttl]); return { data: { signedUrl: `https://own.test/sign/${b}/${k}?t=1` }, error: null } } }) } }),
}))
import { GET } from './route'

const get = (qs: string) => GET(new NextRequest(`http://localhost/api/movements/attachment?${qs}`))

beforeEach(() => {
  signed = []; user = { id: 'u' }
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://own.supabase.co'
  rows = {
    guard_movement_reports: {
      [U(1)]: { sl_attachment_url: PRIV('guard-movements/s/u/a.jpg'), photo_urls: [PRIV('guard-movements/p/u/0.jpg'), PRIV('guard-movements/p/u/1.jpg')], tl_attachment_url: 'https://evil.example/storage/v1/object/public/photos/guard-movements/u/old.jpg', ui_ias_url: PRIV('ias/u/x.pdf'), el_attachment_url: PRIV('guard-movements/s/../x') },
      [U(2)]: { id: U(2) },                                   // parent of two children
    },
    leave_3rd_day_status: {
      [U(11)]: { attachment_url: PRIV('guard-movements/3rd/u/a.jpg'), parent_movement_id: U(2) },
      [U(12)]: { attachment_url: PRIV('guard-movements/3rd/u/b.jpg'), parent_movement_id: U(2) },
      [U(13)]: { attachment_url: PRIV('guard-movements/3rd/u/c.jpg'), parent_movement_id: U(9) },   // parent not visible
    },
    ias_records: {
      [U(21)]: { guard_explanation_url: PRIV('ias/u/e.pdf') },
      [U(22)]: { guard_explanation_url: PRIV('discipline/ias_guard_explanation/u/moved.pdf') },
      [U(23)]: { guard_explanation_url: PRIV('guard-movements/s/u/wrong.pdf') },
    },
  }
})

const loc = (r: Response) => r.headers.get('location')

describe('GET /api/movements/attachment', () => {
  it('signs a movement column for 60 s: 302, no-store, key from the row', async () => {
    const r = await get(`m=${U(1)}&col=sl_attachment_url`)
    expect(r.status).toBe(302)
    expect(loc(r)).toBe('https://own.test/sign/movement-documents/guard-movements/s/u/a.jpg?t=1')
    expect(signed).toEqual([['movement-documents/guard-movements/s/u/a.jpg', 60]])
    expect(r.headers.get('cache-control')).toBe('private, no-store')
  })

  it('photo_urls takes the element index; a missing element is 404, a bad index 400', async () => {
    expect(loc(await get(`m=${U(1)}&col=photo_urls&i=1`))).toContain('guard-movements/p/u/1.jpg')
    expect((await get(`m=${U(1)}&col=photo_urls&i=5`)).status).toBe(404)
    expect((await get(`m=${U(1)}&col=photo_urls&i=x`)).status).toBe(400)
    expect((await get(`m=${U(1)}&col=photo_urls`)).status).toBe(400)
  })

  it('unknown or non-allowlisted column is 400 (nothing is selected)', async () => {
    for (const col of ['submitted_by', 'attachment_url', 'guard_explanation_url', '', 'sl_attachment_url,submitted_by']) {
      expect((await get(`m=${U(1)}&col=${encodeURIComponent(col)}`)).status).toBe(400)
    }
    expect((await get('')).status).toBe(400)
  })

  it('a movement the session cannot see is 404 (RLS), and so is a malformed id', async () => {
    expect((await get(`m=${U(7)}&col=sl_attachment_url`)).status).toBe(404)
    expect((await get('m=not-a-uuid&col=sl_attachment_url')).status).toBe(404)
    expect(signed).toEqual([])
  })

  it('two children of one parent each resolve their own file; a child of an invisible parent is 404', async () => {
    expect(loc(await get(`t=${U(11)}`))).toContain('guard-movements/3rd/u/a.jpg')
    expect(loc(await get(`t=${U(12)}`))).toContain('guard-movements/3rd/u/b.jpg')
    const r = await get(`t=${U(13)}`)
    expect(r.status).toBe(404)
    expect(signed).toHaveLength(2)
    expect((await get(`t=${U(99)}`)).status).toBe(404)
  })

  it('a legacy URL is rebuilt on the project origin and never follows the stored host', async () => {
    const r = await get(`m=${U(1)}&col=tl_attachment_url`)
    expect(r.status).toBe(302)
    expect(loc(r)).toBe('https://own.supabase.co/storage/v1/object/public/photos/guard-movements/u/old.jpg')
    expect(r.headers.get('cache-control')).toBe('private, no-store')
    expect(signed).toEqual([])
  })

  it('IAS: own ias/ key and a moved discipline/ias_guard_explanation/ key are signed; a guard-movements key in the IAS column is 404', async () => {
    expect(loc(await get(`ias=${U(21)}`))).toContain('movement-documents/ias/u/e.pdf')
    expect(loc(await get(`ias=${U(22)}`))).toContain('discipline/ias_guard_explanation/u/moved.pdf')
    expect((await get(`ias=${U(23)}`)).status).toBe(404)
    expect((await get(`ias=${U(98)}`)).status).toBe(404)
  })

  it('namespace per column: an ias/ key in a movement column is 404; a traversal key is 404', async () => {
    expect((await get(`m=${U(1)}&col=ui_ias_url`)).status).toBe(404)
    expect((await get(`m=${U(1)}&col=el_attachment_url`)).status).toBe(404)
    expect(signed).toEqual([])
  })

  it('no session is 401 with no-store', async () => {
    user = null
    const r = await get(`m=${U(1)}&col=sl_attachment_url`)
    expect(r.status).toBe(401)
    expect(r.headers.get('cache-control')).toBe('private, no-store')
  })
})
