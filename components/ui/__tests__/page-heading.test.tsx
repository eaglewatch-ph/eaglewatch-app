import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import { PageHeading } from '../page-heading'

afterEach(cleanup)

describe('PageHeading', () => {
  // Two h1s break the page outline; a main action buried under a secondary one on a phone is missed.
  it('renders exactly one h1 and puts the main action first on phones', () => {
    const { container } = render(
      <PageHeading
        title="Guard movement"
        caption="23 out"
        action={<button>New request</button>}
        secondary={<button>Export</button>}
      />,
    )
    expect(container.querySelectorAll('h1')).toHaveLength(1)
    const main = screen.getByRole('button', { name: 'New request' })
    const second = screen.getByRole('button', { name: 'Export' })
    // DOM order = phone order: main first.
    expect(main.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // From md the main action goes last (right).
    expect(main.parentElement?.classList.contains('md:order-last')).toBe(true)
  })
})
