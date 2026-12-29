import { describe, expect, it } from 'vitest'
import { photoAlreadyUsed } from './media-duplicates'

const KEY = 'guard-soundoffs/11111111-1111-4111-8111-111111111111/a.jpg'
const SPELLINGS = [
  `https://demo.supabase.co/storage/v1/object/public/photos/${KEY}`,
  `/media/photos/${KEY}`,
  KEY,
  `https://old-host.example.test/storage/v1/object/public/photos/${KEY}`,
]

describe('photoAlreadyUsed', () => {
  // Failure caught: the same photo is accepted again because the earlier row stores it in another form.
  it('finds the same object in every stored form, in both directions', async () => {
    for (const stored of SPELLINGS) {
      for (const incoming of SPELLINGS) {
        await expect(photoAlreadyUsed(incoming, async () => ({ data: [{ photo_url: stored }], error: null }))).resolves.toBe(true)
      }
    }
  })

  // Failure caught: another upload with the same file name blocks a sound-off, or a failed read refuses one.
  it('is false for another object with the same file name, and on a failed read', async () => {
    const other = '/media/photos/guard-soundoffs/22222222-2222-4222-8222-222222222222/a.jpg'
    await expect(photoAlreadyUsed(KEY, async () => ({ data: [{ photo_url: other }], error: null }))).resolves.toBe(false)
    await expect(photoAlreadyUsed(KEY, async () => ({ data: null, error: new Error('down') }))).resolves.toBe(false)
  })
})
