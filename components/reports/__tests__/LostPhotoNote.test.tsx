import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import LostPhotoNote from '../LostPhotoNote'

const html = (reason?: 'retention' | 'retired_before_save' | null) => renderToStaticMarkup(<LostPhotoNote reason={reason} />)

describe('LostPhotoNote reasons (photo_lost_reason, migration 20261019121900)', () => {
  it('no reason (legacy 2026-10-09 cleanup) keeps the original wording', () => {
    expect(html()).toContain('Photo no longer available')
    expect(html(null)).toContain('Photo no longer available')
  })
  it('retired_before_save: the offline report reached the server after the cleanup removed the file', () => {
    expect(html('retired_before_save')).toContain('Photo was cleaned up before this report reached the server.')
  })
  it('retention: removed after 3 years', () => {
    expect(html('retention')).toContain('Photo removed after 3 years')
  })
})
