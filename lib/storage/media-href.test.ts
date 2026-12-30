import { afterEach, describe, expect, it, vi } from 'vitest'
import { exportMediaLink, photoHref } from './media-href'

const BASE = 'https://demo.supabase.co'
const KEY = 'uir/x/a.jpg'
const STORED = [
  `${BASE}/storage/v1/object/public/photos/${KEY}`,
  `https://old-host.example.test/storage/v1/object/public/photos/${KEY}`,
  `/media/photos/${KEY}`,
  `https://app.example.test/media/photos/${KEY}`,
  KEY,
]

describe('one stored form for photo and video links', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  // Failure caught: a page or an export still hands out the stored link, or a host written in the row, for one of the forms.
  it('shows every stored form as the app link, and exports it absolute', () => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', BASE)
    vi.stubEnv('NEXT_PUBLIC_MEDIA_DIRECT', '')
    for (const value of STORED) {
      expect([value, photoHref(value)]).toEqual([value, `/media/photos/${KEY}`])
      expect([value, exportMediaLink(value, 'https://app.example.test/')]).toEqual([value, `https://app.example.test/media/photos/${KEY}`])
    }
    expect(photoHref('incidents/video/x/a.mp4', 'videos')).toBe('/media/videos/incidents/video/x/a.mp4')
  })

  // Failure caught: the switch to serve straight from storage leaves app links (every newly saved photo) on the app route,
  // or changes what a file leaving the app carries.
  it('with NEXT_PUBLIC_MEDIA_DIRECT=1 shows every stored form straight from storage; exports are unchanged', () => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', `${BASE}/`)
    vi.stubEnv('NEXT_PUBLIC_MEDIA_DIRECT', '1')
    for (const value of STORED) {
      expect([value, photoHref(value)]).toEqual([value, `${BASE}/storage/v1/object/public/photos/${KEY}`])
      expect([value, exportMediaLink(value, 'https://app.example.test')]).toEqual([value, `https://app.example.test/media/photos/${KEY}`])
    }
    expect(photoHref('https://example.test/x.png')).toBe('https://example.test/x.png')
    expect(photoHref('/media/photos/uir/x/a.jpg?x=1')).toBeNull()
  })
})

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
