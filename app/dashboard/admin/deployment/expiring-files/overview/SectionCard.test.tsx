import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import SectionCard from './SectionCard'

afterEach(cleanup)

describe('SectionCard', () => {
  it('renders an h2 title, the description, the actions and always its children', () => {
    render(
      <SectionCard title="Expiring soon" description={<p>One line.</p>} actions={<a href="#x">Act</a>}>
        <p>body</p>
      </SectionCard>,
    )
    expect(screen.getByRole('heading', { level: 2, name: 'Expiring soon' })).toBeTruthy()
    expect(screen.getByText('One line.')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Act' })).toBeTruthy()
    expect(screen.getByText('body')).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('passes aria-busy and a test id through to the card', () => {
    render(<SectionCard title="T" aria-busy data-testid="card">x</SectionCard>)
    expect(screen.getByTestId('card').getAttribute('aria-busy')).toBe('true')
  })

  it('collapsible: starts closed with the body unmounted, toggles via a button with aria-expanded / aria-controls', () => {
    render(<SectionCard title="Planner" collapsible bodyId="body-1">inside</SectionCard>)
    const btn = screen.getByRole('button', { name: /Planner/ })
    expect(btn.getAttribute('aria-expanded')).toBe('false')
    expect(btn.getAttribute('aria-controls')).toBe('body-1')
    expect(screen.queryByText('inside')).toBeNull()
    fireEvent.click(btn)
    expect(btn.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('inside').closest('#body-1')).toBeTruthy()
    // The toggle lives inside the h2, so the heading stays consistent.
    expect(screen.getByRole('heading', { level: 2 }).contains(btn)).toBe(true)
  })

  it('keepMounted hides the body instead of unmounting it', () => {
    render(<SectionCard title="Planner" collapsible keepMounted bodyId="b2">inside</SectionCard>)
    expect(screen.getByText('inside', { exact: false }).closest('#b2')?.hasAttribute('hidden')).toBe(true)
  })

  describe('openOnHash', () => {
    const scrollSpy = vi.fn()
    beforeEach(() => {
      window.location.hash = ''
      scrollSpy.mockReset()
      Element.prototype.scrollIntoView = scrollSpy
    })
    const card = () => (
      <section id="wrap">
        <SectionCard title="Folded" collapsible openOnHash={['wrap']} bodyId="b3">inside</SectionCard>
      </section>
    )
    const toggle = () => screen.getByRole('button', { name: /Folded/ })

    it('opens and scrolls to the named element when the page loads on its hash', () => {
      window.location.hash = '#wrap'
      render(card())
      expect(toggle().getAttribute('aria-expanded')).toBe('true')
      expect(scrollSpy.mock.instances.at(-1)).toBe(document.getElementById('wrap'))
    })

    it('opens on a later hashchange, and stays closed for another hash', async () => {
      window.location.hash = '#elsewhere'
      render(card())
      expect(toggle().getAttribute('aria-expanded')).toBe('false')
      await act(async () => {
        window.location.hash = '#wrap'
        window.dispatchEvent(new HashChangeEvent('hashchange'))
      })
      expect(toggle().getAttribute('aria-expanded')).toBe('true')
    })

    // Catches: a jump-nav chip clicked twice (the second click fires no hashchange) leaving the card folded.
    it('opens when an in-page link to the hash is clicked although the hash did not change', () => {
      window.location.hash = '#wrap'
      render(<><a href="#wrap">chip</a>{card()}</>)
      fireEvent.click(toggle())
      expect(toggle().getAttribute('aria-expanded')).toBe('false')
      fireEvent.click(screen.getByText('chip'))
      expect(toggle().getAttribute('aria-expanded')).toBe('true')
    })

    // Catches: ctrl/cmd-click or a target=_blank link (they open a new tab) unfolding this tab's card as a side effect.
    it('ignores modifier clicks, non-primary buttons and links that open a new tab', () => {
      render(<><a href="#wrap">chip</a><a href="#wrap" target="_blank">tab</a>{card()}</>)
      const chip = screen.getByText('chip')
      fireEvent.click(chip, { ctrlKey: true })
      fireEvent.click(chip, { metaKey: true })
      fireEvent.click(chip, { shiftKey: true })
      fireEvent.click(chip, { altKey: true })
      fireEvent.click(chip, { button: 1 })
      fireEvent.click(screen.getByText('tab'))
      expect(toggle().getAttribute('aria-expanded')).toBe('false')
    })

    it('a card that is not collapsible ignores openOnHash and shows no toggle', () => {
      window.location.hash = '#wrap'
      render(<SectionCard title="Plain" openOnHash={['wrap']}>inside</SectionCard>)
      expect(screen.queryByRole('button')).toBeNull()
      expect(screen.getByText('inside')).toBeTruthy()
    })
  })
})
