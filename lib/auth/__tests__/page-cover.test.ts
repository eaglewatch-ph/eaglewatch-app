/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it } from 'vitest'
import { isPageCovered, PAGE_COVER_ATTR } from '@/lib/auth/page-cover'

afterEach(() => { document.body.replaceChildren() })

describe('isPageCovered', () => {
  it('is false on a plain page', () => {
    expect(isPageCovered()).toBe(false)
  })

  it('is true while an element carries the cover attribute, false once it is gone', () => {
    const el = document.createElement('div')
    el.setAttribute(PAGE_COVER_ATTR, '')
    document.body.appendChild(el)
    expect(isPageCovered()).toBe(true)
    el.remove()
    expect(isPageCovered()).toBe(false)
  })
})
