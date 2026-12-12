/**
 * @vitest-environment jsdom
 */
import { describe, expect, it } from 'vitest'
import { lockBodyScroll } from '../body-scroll-lock'

describe('lockBodyScroll', () => {
  it('stays locked until the last holder releases, in any order, then restores the original', () => {
    document.body.style.overflow = 'auto'
    const a = lockBodyScroll()
    const b = lockBodyScroll()
    expect(document.body.style.overflow).toBe('hidden')
    a()
    expect(document.body.style.overflow).toBe('hidden')
    a() // idempotent
    expect(document.body.style.overflow).toBe('hidden')
    b()
    expect(document.body.style.overflow).toBe('auto')
  })
})
