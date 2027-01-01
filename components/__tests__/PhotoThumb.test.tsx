import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import PhotoThumb from '../PhotoThumb'

const BASE = 'http://127.0.0.1:54321/storage/v1/object/public/photos/'
const LINK = '/media/photos/'

describe('PhotoThumb', () => {
  it('renders the thumbnail of a stored photo first, as the app link', () => {
    render(<PhotoThumb src={`${BASE}sound/u1/1.jpg`} alt="Sound-off photo" className="w-8" loading="lazy" />)
    const img = screen.getByAltText('Sound-off photo')
    expect(img.getAttribute('src')).toBe(`${LINK}sound/u1/1.jpg.thumb.jpg`)
    expect(img.className).toBe('w-8')
    expect(img.getAttribute('loading')).toBe('lazy')
  })
  it('falls back to the original when the thumbnail fails to load, and stays there', () => {
    const onError = vi.fn()
    render(<PhotoThumb src={`${BASE}sound/u1/1.jpg`} alt="p" onError={onError} />)
    const img = screen.getByAltText('p')
    fireEvent.error(img)
    expect(img.getAttribute('src')).toBe(`${LINK}sound/u1/1.jpg`)
    fireEvent.error(img)   // the original failing too does not loop
    expect(img.getAttribute('src')).toBe(`${LINK}sound/u1/1.jpg`)
    expect(onError).toHaveBeenCalledTimes(2)
  })
  it('uses the original straight away where no thumbnail exists (guard-movements/, other buckets, non-URLs)', () => {
    const { rerender } = render(<PhotoThumb src={`${BASE}guard-movements/s1/u1/m.jpg`} alt="p" />)
    expect(screen.getByAltText('p').getAttribute('src')).toBe(`${LINK}guard-movements/s1/u1/m.jpg`)
    rerender(<PhotoThumb src="blob:http://localhost/abc" alt="p" />)
    expect(screen.getByAltText('p').getAttribute('src')).toBe('blob:http://localhost/abc')
  })
  it('a new src starts over with its own thumbnail after an earlier failure', () => {
    const { rerender } = render(<PhotoThumb src={`${BASE}a/1.jpg`} alt="p" />)
    fireEvent.error(screen.getByAltText('p'))
    expect(screen.getByAltText('p').getAttribute('src')).toBe(`${LINK}a/1.jpg`)
    rerender(<PhotoThumb src={`${BASE}a/2.jpg`} alt="p" />)
    expect(screen.getByAltText('p').getAttribute('src')).toBe(`${LINK}a/2.jpg.thumb.jpg`)
  })
  it('swaps at mount when the server-rendered thumbnail already failed (complete with no pixels)', () => {
    const complete = vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockReturnValue(true)
    render(<PhotoThumb src={`${BASE}a/1.jpg`} alt="p" />)   // jsdom: naturalWidth is 0
    expect(screen.getByAltText('p').getAttribute('src')).toBe(`${LINK}a/1.jpg`)
    complete.mockRestore()
  })
})
