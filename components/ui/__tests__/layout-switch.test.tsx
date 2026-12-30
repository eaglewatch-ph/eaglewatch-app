// The switch and the choice behind it. Each case names the failure it catches.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { LayoutSwitch } from '../layout-switch'
import { __resetPageLayoutForTests, usePageLayout } from '@/lib/ui/use-page-layout'
import type { PageLayout } from '@/lib/ui/page-layout'

function Page({ initial }: { initial: PageLayout }) {
  const [layout, setLayout] = usePageLayout(initial)
  return (
    <>
      <LayoutSwitch value={layout} onChange={setLayout} />
      {layout === 'laptop' ? <table aria-label="Cases" /> : <ul aria-label="Cases" />}
    </>
  )
}
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const table = () => screen.queryByRole('table', { name: 'Cases' })
const cards = () => screen.queryByRole('list', { name: 'Cases' })
const forget = () => { document.cookie = 'ew_layout=; Path=/; Max-Age=0' }

beforeEach(() => { forget(); __resetPageLayoutForTests() })
afterEach(() => { cleanup(); vi.restoreAllMocks(); forget() })

describe('the layout switch', () => {
  it('shows the chosen layout only, and saves the choice', () => {
    render(<Page initial="phone" />)
    expect(screen.getByRole('button', { name: 'Phone layout' })).toHaveAttribute('aria-pressed', 'true')
    press('Laptop layout')
    expect(table()).toBeInTheDocument()
    expect(cards()).toBeNull()
    expect(screen.getByRole('button', { name: 'Laptop layout' })).toHaveAttribute('aria-pressed', 'true')
    expect(document.cookie).toContain('ew_layout=laptop')
  })

  // Back, or a sibling page the router kept, brings a payload drawn before the choice.
  it('keeps the choice over a payload that says the old layout', () => {
    const view = render(<Page initial="phone" />)
    press('Laptop layout')
    view.unmount()
    render(<Page initial="phone" />)
    expect(table()).toBeInTheDocument()
  })

  it('follows a newer choice made in another tab when this one gets focus', async () => {
    render(<Page initial="phone" />)
    press('Laptop layout')
    document.cookie = 'ew_layout=phone; Path=/'
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    expect(cards()).toBeInTheDocument()
    expect(table()).toBeNull()
  })

  // Cookies blocked: a switch that waits for the cookie would do nothing at all.
  it.each([
    ['throws', () => { throw new Error('SecurityError') }],
    ['silently does nothing', () => {}],
  ])('still switches when the cookie write %s', (_what, write) => {
    vi.spyOn(document, 'cookie', 'set').mockImplementation(write)
    render(<Page initial="phone" />)
    press('Laptop layout')
    expect(table()).toBeInTheDocument()
    press('Phone layout')
    expect(cards()).toBeInTheDocument()
  })

  it('mounts and switches when reading the cookie throws', () => {
    vi.spyOn(document, 'cookie', 'get').mockImplementation(() => { throw new Error('SecurityError') })
    render(<Page initial="phone" />)
    expect(cards()).toBeInTheDocument()
    press('Laptop layout')
    expect(table()).toBeInTheDocument()
  })
})
