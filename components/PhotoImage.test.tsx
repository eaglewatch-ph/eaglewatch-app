// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import PhotoImage from './PhotoImage'

afterEach(cleanup)

describe('PhotoImage', () => {
  // Failure caught: the image optimizer, which sends no session, is asked for the app's own link and the photo breaks.
  it("never sends the app's own link through the optimizer", () => {
    const { container } = render(<PhotoImage src="/media/photos/uir/x/a.jpg" alt="" width={32} height={32} />)
    expect(container.querySelector('img')!.getAttribute('src')).toBe('/media/photos/uir/x/a.jpg')
  })
})
