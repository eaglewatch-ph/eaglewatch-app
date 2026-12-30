// The photo column of the UIR spreadsheet, through the real route: a file leaves the app, so the app's own photo link must be absolute.
import { describe, expect, it, vi } from 'vitest'
import ExcelJS from 'exceljs'
import { NextRequest } from 'next/server'
import { fakeSupabase } from '@/lib/export/__tests__/fake-supabase'

const { createClient } = vi.hoisted(() => ({ createClient: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient }))
vi.mock('@/lib/auth', () => ({ requireSaOrAdmin: async () => ({ isAdmin: true }) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => null }))

import { GET } from '../uir/route'

describe('UIR export — photo links', () => {
  // Catches: a relative app link in the spreadsheet (it opens nothing outside the app), or a public link rewritten.
  it('writes the app\u2019s own link absolute on the app origin and a public link unchanged', async () => {
    const publicLink = 'https://x.supabase.co/storage/v1/object/public/photos/b.jpg'
    createClient.mockResolvedValue(fakeSupabase({
      guard_uirs: [{ id: 'u1', deleted_at: null, photo_urls: ['/media/photos/uir/x/a.jpg', publicLink] }],
    }).client)

    const res = await GET(new NextRequest('https://app.example.test/api/export/uir?ids=u1'))
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.load(await res.arrayBuffer())
    const sheet = workbook.getWorksheet('UIR Export')!
    const column = (sheet.getRow(1).values as unknown[]).indexOf('Photo URLs')

    expect(sheet.getRow(2).getCell(column).value).toBe(`https://app.example.test/media/photos/uir/x/a.jpg, ${publicLink}`)
  })
})
