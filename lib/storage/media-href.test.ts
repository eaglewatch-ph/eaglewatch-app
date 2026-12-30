import { describe, expect, it } from 'vitest'
import { photoHref } from './media-href'

describe('photoHref for stored forms that must not load as stored', () => {
  // Failure caught: a page loads a photo from the host written in the row, or renders a signed or query link it should not.
  it('gives the local route for another host, and no photo for an app link with a query or a signed link', () => {
    expect(photoHref('https://elsewhere.example.test/media/photos/uir/x/a.jpg')).toBe('/media/photos/uir/x/a.jpg')
    expect(photoHref('/media/photos/uir/x/a.jpg?x=1')).toBeNull()
    expect(photoHref('https://demo.supabase.co/storage/v1/object/sign/photos/uir/x/a.jpg?token=t')).toBeNull()
  })

  // Failure caught: a stored string with a script or app-launch scheme becomes a link on a page or in an email.
  it('gives no link for a scheme other than http(s), in any spelling a browser reads as one', () => {
    for (const value of ['javascript:alert(1)', 'JavaScript:alert(1)', ' \u0001javascript:alert(1)', '\n\tjavascript:alert(1)',
      'java\tscript:alert(1)', 'intent://scan/#Intent;end', 'tel:000', 'vbscript:x', ' data:text/html,x']) {
      expect([value, photoHref(value)]).toEqual([value, null])
    }
    expect(photoHref('HTTPS://example.test/x.png')).toBe('HTTPS://example.test/x.png')
  })
})
