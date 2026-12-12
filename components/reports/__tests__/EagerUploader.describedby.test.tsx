/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, it, expect, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

vi.mock('@/lib/storage/use-eager-uploads', () => ({
  useEagerUploads: () => ({
    items: [], urls: [], pending: false, hasError: false, addFiles: vi.fn(), retry: vi.fn(), remove: vi.fn(),
  }),
}))

import EagerUploader, { mergeDescribedBy } from '../EagerUploader'

afterEach(cleanup)

// The visible chooser (PhotoInput also renders an aria-hidden fallback input).
const fileInput = (c: HTMLElement) => c.querySelector('input[type="file"]:not([aria-hidden="true"])') as HTMLInputElement

const props = { name: 'photo_urls', folder: 'idof', userId: 'u-1' }

describe('EagerUploader describedBy', () => {
  it('sets no aria-describedby by default (other callers unchanged)', () => {
    const { container } = render(<EagerUploader {...props} />)
    expect(fileInput(container)).not.toHaveAttribute('aria-describedby')
  })

  it('points the file input at the help text id', () => {
    const { container } = render(<EagerUploader {...props} describedBy="help-1" />)
    expect(fileInput(container)).toHaveAttribute('aria-describedby', 'help-1')
  })

  it('keeps several ids, and drops blank and repeated tokens', () => {
    const { container } = render(<EagerUploader {...props} describedBy="  a  b a " />)
    expect(fileInput(container)).toHaveAttribute('aria-describedby', 'a b')
  })

  it('an empty/blank value leaves the attribute off rather than emitting ""', () => {
    const { container } = render(<EagerUploader {...props} describedBy="   " />)
    expect(fileInput(container)).not.toHaveAttribute('aria-describedby')
  })

  it('does not put it on the aria-hidden fallback input', () => {
    const { container } = render(<EagerUploader {...props} describedBy="help-1" />)
    expect(container.querySelector('input[type="file"][aria-hidden="true"]')).not.toHaveAttribute('aria-describedby')
  })
})

describe('EagerUploader variant="button"', () => {
  // Catches: the restyle hides the input from keyboard/screen-reader users or drops it from the form.
  it('keeps the real file input in the DOM, reachable through its "Upload photo" label', () => {
    const { container } = render(<EagerUploader {...props} variant="button" required describedBy="help-1" />)
    const input = screen.getByLabelText('Upload photo') as HTMLInputElement
    expect(input).toBe(fileInput(container))
    expect(input.type).toBe('file')
    expect(input).toHaveClass('sr-only')
    expect(input).toBeRequired()
    expect(input).toHaveAttribute('aria-describedby', 'help-1')
    expect(input).not.toHaveAttribute('tabindex', '-1')
    expect(screen.getByText('No photo chosen')).toBeInTheDocument()
  })
})

describe('mergeDescribedBy', () => {
  it('joins lists in order without empty or repeated tokens', () => {
    expect(mergeDescribedBy('a b', undefined, '', 'b  c', null)).toBe('a b c')
  })
  it('is undefined when there is nothing to point at', () => {
    expect(mergeDescribedBy()).toBeUndefined()
    expect(mergeDescribedBy('', '  ')).toBeUndefined()
  })
})
