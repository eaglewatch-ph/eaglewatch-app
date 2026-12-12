import { describe, expect, it } from 'vitest'
import { safeExtension } from './safe-extension'

describe('safeExtension', () => {
  it('keeps an ordinary extension, lowercased', () => {
    expect(safeExtension({ name: 'IMG_1234.JPG', type: 'image/jpeg' }, 'jpg')).toBe('jpg')
    expect(safeExtension({ name: 'scan.pdf', type: 'application/pdf' }, 'bin')).toBe('pdf')
    expect(safeExtension({ name: 'clip.MOV', type: 'video/quicktime' }, 'mp4')).toBe('mov')
  })

  it('never returns the whole name of a file without a dot', () => {
    expect(safeExtension({ name: 'my photo', type: 'image/jpeg' }, 'jpg')).toBe('jpg')
    expect(safeExtension({ name: 'larawan ñ', type: '' }, 'jpg')).toBe('jpg')
  })

  it('rejects extensions with unsafe characters or too long', () => {
    expect(safeExtension({ name: 'a.jp g', type: 'image/png' }, 'jpg')).toBe('png')
    expect(safeExtension({ name: 'a.ñpg', type: '' }, 'jpg')).toBe('jpg')
    expect(safeExtension({ name: 'a.toolongext', type: 'image/webp' }, 'jpg')).toBe('webp')
  })

  it('treats leading-dot and trailing-dot names as having no extension', () => {
    expect(safeExtension({ name: '.hidden', type: 'image/png' }, 'jpg')).toBe('png')
    expect(safeExtension({ name: 'photo.', type: '' }, 'jpg')).toBe('jpg')
  })

  it('falls back when name and type are missing', () => {
    expect(safeExtension({}, 'bin')).toBe('bin')
    expect(safeExtension({ name: null, type: null }, 'jpg')).toBe('jpg')
  })
})
