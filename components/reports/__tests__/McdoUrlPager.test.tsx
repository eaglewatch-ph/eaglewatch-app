import { describe, expect, it, vi, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

vi.mock('@/components/PageSizeSelect', () => ({ default: ({ value, param }: { value: number; param: string }) => <span data-testid="size" data-param={param}>{value}</span> }))

import McdoUrlPager from '../McdoUrlPager'

afterEach(cleanup)

describe('McdoUrlPager opt-ins', () => {
  it('by default a single page shows no page buttons and no size picker (the Held, Franchise and Alerts pagers must not change)', () => {
    render(<McdoUrlPager page={1} perPage={25} total={10} basePath="/x" />)
    expect(screen.queryByRole('navigation', { name: 'Pages' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('size')).not.toBeInTheDocument()
  })

  it('alwaysShowNav keeps Prev / 1 / Next on screen for a single page, the arrows as disabled spans, and the picker writes ?size=', () => {
    render(<McdoUrlPager page={1} perPage={50} total={10} basePath="/x" alwaysShowNav sizeOptions={[25, 50, 100]} />)
    expect(screen.getByRole('navigation', { name: 'Pages' })).toBeInTheDocument()
    expect(screen.getByText('← Prev')).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByText('Next →')).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByRole('link', { name: 'Page 1' })).toHaveAttribute('aria-current', 'page')
    expect(screen.getByTestId('size')).toHaveAttribute('data-param', 'size')
  })

  it('page links keep the other params (list, size) so changing page never changes the size', () => {
    render(<McdoUrlPager page={1} perPage={50} total={120} basePath="/x" params={{ list: 'failed', size: '50' }} alwaysShowNav />)
    expect(screen.getByRole('link', { name: 'Page 2' })).toHaveAttribute('href', '/x?list=failed&size=50&page=2')
  })
})
