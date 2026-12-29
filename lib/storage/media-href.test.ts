import { describe, expect, it } from 'vitest'
import { photoHref } from './media-href'

describe('photoHref for stored forms that must not load as stored', () => {
  // Failure caught: a page loads a photo from the host written in the row, or renders a signed or query link it should not.
  it('gives the local route for another host, and no photo for an app link with a query or a signed link', () => {
    expect(photoHref('https://elsewhere.example.test/media/photos/uir/x/a.jpg')).toBe('/media/photos/uir/x/a.jpg')
    expect(photoHref('/media/photos/uir/x/a.jpg?x=1')).toBeNull()
    expect(photoHref('https://demo.supabase.co/storage/v1/object/sign/photos/uir/x/a.jpg?token=t')).toBeNull()
  })
})
