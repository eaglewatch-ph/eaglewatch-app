import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import ImportHealthGroup from './ImportHealthGroup'
import { IMPORT_HEALTH_ID } from './import-health-hash'
import { hashTargetIn } from './hash-target'

describe('hashTargetIn (the group\'s ids)', () => {
  const inner = [IMPORT_HEALTH_ID, 'freshness', 'column-drops', 'license-offscreen']

  it('matches the group and every inner anchor, with or without the leading #', () => {
    expect(hashTargetIn('#import-health', inner)).toBe(IMPORT_HEALTH_ID)
    expect(hashTargetIn('#freshness', inner)).toBe('freshness')
    expect(hashTargetIn('column-drops', inner)).toBe('column-drops')
    expect(hashTargetIn('#license-offscreen', inner)).toBe('license-offscreen')
  })

  it('ignores other anchors, an empty hash and a malformed escape', () => {
    expect(hashTargetIn('#history', inner)).toBeNull()
    expect(hashTargetIn('', inner)).toBeNull()
    expect(hashTargetIn('#', inner)).toBeNull()
    expect(hashTargetIn('#%E0%A4%A', inner)).toBeNull()
  })

  it('does not match a gated-out panel that is not in the inner list', () => {
    expect(hashTargetIn('#column-drops', [IMPORT_HEALTH_ID, 'freshness'])).toBeNull()
  })
})

describe('ImportHealthGroup', () => {
  const scrollSpy = vi.fn()
  beforeEach(() => {
    window.location.hash = ''
    scrollSpy.mockReset()
    Element.prototype.scrollIntoView = scrollSpy
  })
  afterEach(cleanup)

  function renderGroup() {
    return render(
      <ImportHealthGroup innerIds={['freshness', 'column-drops']}>
        <section id="freshness">Freshness panel</section>
        <section id="column-drops">Drops panel</section>
      </ImportHealthGroup>,
    )
  }
  const toggle = () => screen.getByRole('button', { name: /is the data up to date/i })

  it('is collapsed by default but keeps every inner section in the DOM', () => {
    renderGroup()
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    expect(document.getElementById('freshness')).not.toBeNull()
    expect(document.getElementById('import-health-body')?.hidden).toBe(true)
    expect(toggle().getAttribute('aria-controls')).toBe('import-health-body')
  })

  it('opens from the button', () => {
    renderGroup()
    fireEvent.click(toggle())
    expect(toggle().getAttribute('aria-expanded')).toBe('true')
    expect(document.getElementById('import-health-body')?.hidden).toBe(false)
  })

  it('opens and scrolls to the target when the page loads on an inner hash', () => {
    window.location.hash = '#column-drops'
    renderGroup()
    expect(toggle().getAttribute('aria-expanded')).toBe('true')
    expect(scrollSpy).toHaveBeenCalled()
    expect(scrollSpy.mock.instances[0]).toBe(document.getElementById('column-drops'))
  })

  it('stays closed for an unrelated hash', () => {
    window.location.hash = '#history'
    renderGroup()
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
  })

  it('opens on a later hashchange', async () => {
    renderGroup()
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    await act(async () => {
      window.location.hash = '#freshness'
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    expect(toggle().getAttribute('aria-expanded')).toBe('true')
    expect(scrollSpy.mock.instances.at(-1)).toBe(document.getElementById('freshness'))
  })

  it('opens when an in-page link to the group is clicked even though the hash did not change', () => {
    render(
      <>
        <a href="#import-health">chip</a>
        <ImportHealthGroup innerIds={['freshness']}>
          <section id="freshness">Freshness panel</section>
        </ImportHealthGroup>
      </>,
    )
    fireEvent.click(screen.getByText('chip'))
    expect(toggle().getAttribute('aria-expanded')).toBe('true')
  })

  it('ignores clicks on links to other anchors', () => {
    render(
      <>
        <a href="#history">other</a>
        <ImportHealthGroup innerIds={['freshness']}>
          <section id="freshness">x</section>
        </ImportHealthGroup>
      </>,
    )
    fireEvent.click(screen.getByText('other'))
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
  })
})
