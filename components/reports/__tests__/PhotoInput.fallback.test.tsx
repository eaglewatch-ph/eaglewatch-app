import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import PhotoInput from '../PhotoInput'

afterEach(cleanup)

describe('PhotoInput "Camera not opening?" help', () => {
  it('is hidden by default and only shown for a coarse (touch) primary pointer', () => {
    render(<PhotoInput name="photo" accept="image/*" capture="environment" />)
    const help = screen.getByRole('button', { name: /camera not opening/i })
    const cls = help.className.split(/\s+/)
    expect(cls).toContain('hidden')
    expect(cls).toContain('[@media(pointer:coarse)]:inline-flex')
    expect(cls).not.toContain('inline-flex') // the unconditional display would defeat the media query
  })
})
