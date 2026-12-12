// The shared tap + hover + keyboard popover (extracted from EstimateValue, which keeps its own tests in
// SummaryTableView.test.tsx). What matters on a phone: a tap opens it (a touch pointer entering must not open
// it first, or the tap would toggle it shut again), and what matters for keyboard users: focus goes back to the
// trigger after a click/key close but a mouse-hover open/close never moves focus.
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { InfoIconPopover, InfoPopover } from '../InfoPopover'

const TEXT = 'Filled by the app when the month ends.'

function setup() {
  return render(
    <div>
      <button type="button">before</button>
      <InfoPopover
        trigger="≈45"
        label="45, estimated — show how it is made up"
        contentLabel="How this figure is made up"
        text={TEXT}
        note="From the roster import."
        links={[{ href: '/dashboard/admin/deployment/statistics/movements', label: 'Open Movements →' }]}
      />
      <button type="button">after</button>
    </div>,
  )
}

const trigger = () => screen.getByRole('button', { name: /show how it is made up/ })
const isOpen = () => screen.queryByText(TEXT) !== null

describe('InfoPopover — content', () => {
  it('renders the trigger content and aria-label, closed by default (no content in the DOM)', () => {
    setup()
    expect(trigger().textContent).toBe('≈45')
    expect(trigger()).toHaveAttribute('aria-expanded', 'false')
    expect(isOpen()).toBe(false)
  })

  it('a tap opens a labelled panel with the text, the note and the links', async () => {
    const user = userEvent.setup()
    setup()
    await user.click(trigger())
    expect(await screen.findByText(TEXT)).toBeInTheDocument()
    expect(trigger()).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByLabelText('How this figure is made up')).toBeInTheDocument()
    expect(screen.getByText('From the roster import.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open Movements →' })).toHaveAttribute(
      'href',
      '/dashboard/admin/deployment/statistics/movements',
    )
  })

  it('several texts render one paragraph each, and custom children sit before the links', async () => {
    const user = userEvent.setup()
    render(
      <InfoPopover trigger="x" label="x info" contentLabel="x panel" text={['First sentence.', 'Second sentence.']}>
        <p>Custom child</p>
      </InfoPopover>,
    )
    await user.click(screen.getByRole('button', { name: 'x info' }))
    expect((await screen.findByText('First sentence.')).tagName).toBe('P')
    expect(screen.getByText('Second sentence.').tagName).toBe('P')
    expect(screen.getByText('Custom child')).toBeInTheDocument()
  })

  it('the ⓘ variant is an icon-only button with a 44px touch hit area', async () => {
    const user = userEvent.setup()
    render(<InfoIconPopover label="About this figure" contentLabel="About" text="Explained." />)
    const btn = screen.getByRole('button', { name: 'About this figure' })
    expect(btn.textContent).toBe('')
    expect(btn.querySelector('svg')).not.toBeNull()
    expect(btn.className).toContain('min-h-[44px]')
    expect(btn.className).toContain('min-w-[44px]')
    await user.click(btn)
    expect(await screen.findByText('Explained.')).toBeInTheDocument()
  })
})

describe('InfoPopover — tap, keyboard, dismiss', () => {
  it('a second tap closes it again', async () => {
    const user = userEvent.setup()
    setup()
    await user.click(trigger())
    expect(await screen.findByText(TEXT)).toBeInTheDocument()
    await user.click(trigger())
    expect(isOpen()).toBe(false)
  })

  it('Enter and Space toggle it from the keyboard, Escape closes it', async () => {
    const user = userEvent.setup()
    setup()
    trigger().focus()
    await user.keyboard('{Enter}')
    expect(await screen.findByText(TEXT)).toBeInTheDocument()
    await user.keyboard('{Escape}')
    expect(isOpen()).toBe(false)
    // focus is back on the trigger, so Space can open it again
    await vi.waitFor(() => expect(trigger()).toHaveFocus())
    await user.keyboard(' ')
    expect(await screen.findByText(TEXT)).toBeInTheDocument()
  })

  it('an outside click closes a pinned popover', async () => {
    const user = userEvent.setup()
    setup()
    await user.click(trigger())
    expect(await screen.findByText(TEXT)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'after' }))
    expect(isOpen()).toBe(false)
  })

  it('an outside click closes a popover that was opened by hover and then pinned by a click', async () => {
    const user = userEvent.setup()
    setup()
    await user.hover(trigger())
    expect(await screen.findByText(TEXT)).toBeInTheDocument()
    await user.click(trigger()) // pins
    await user.click(screen.getByRole('button', { name: 'after' }))
    expect(isOpen()).toBe(false)
  })
})

describe('InfoPopover — focus', () => {
  const panel = () => screen.getByLabelText('How this figure is made up')

  it('a tap moves focus into the panel, and closing it by a click returns focus to the trigger', async () => {
    setup()
    // a touch tap: pointerenter is ignored, the click opens and pins it
    fireEvent.pointerEnter(trigger(), { pointerType: 'touch' })
    fireEvent.click(trigger())
    expect(await screen.findByText(TEXT)).toBeInTheDocument()
    await vi.waitFor(() => expect(panel().contains(document.activeElement)).toBe(true))
    expect(trigger()).not.toHaveFocus()
    fireEvent.click(trigger())
    expect(isOpen()).toBe(false)
    // Radix hands focus back in a 0ms timeout after the panel unmounts
    await vi.waitFor(() => expect(trigger()).toHaveFocus())
  })

  it('a keyboard open moves focus into the panel, and Escape returns it to the trigger', async () => {
    const user = userEvent.setup()
    setup()
    trigger().focus()
    await user.keyboard('{Enter}')
    expect(await screen.findByText(TEXT)).toBeInTheDocument()
    await vi.waitFor(() => expect(panel().contains(document.activeElement)).toBe(true))
    expect(trigger()).not.toHaveFocus()
    await user.keyboard('{Escape}')
    expect(isOpen()).toBe(false)
    await vi.waitFor(() => expect(trigger()).toHaveFocus())
  })

  it('a hover-open does not pull focus, and a hover close does not move it to the trigger either', async () => {
    const user = userEvent.setup()
    setup()
    const before = screen.getByRole('button', { name: 'before' })
    before.focus()
    await user.hover(trigger())
    expect(await screen.findByText(TEXT)).toBeInTheDocument()
    expect(before).toHaveFocus() // not pulled into the popover, not moved to the trigger
    await user.unhover(trigger())
    await vi.waitFor(() => expect(isOpen()).toBe(false))
    expect(before).toHaveFocus()
    expect(trigger()).not.toHaveFocus()
  })

  it('a click while hover-open pins it: leaving no longer closes it', async () => {
    const user = userEvent.setup()
    setup()
    await user.hover(trigger())
    expect(await screen.findByText(TEXT)).toBeInTheDocument()
    await user.click(trigger())
    await user.unhover(trigger())
    await new Promise((res) => setTimeout(res, 250))
    expect(isOpen()).toBe(true) // pinned: leaving does not close it
  })
})

describe('InfoPopover — hover and touch', () => {
  it('hover opens it, and leaving closes it again after the grace', async () => {
    const user = userEvent.setup()
    setup()
    await user.hover(trigger())
    expect(await screen.findByText(TEXT)).toBeInTheDocument()
    await user.unhover(trigger())
    await vi.waitFor(() => expect(isOpen()).toBe(false))
  })

  it('the pointer can travel from the trigger into the panel without it closing', async () => {
    const user = userEvent.setup()
    setup()
    await user.hover(trigger())
    const text = await screen.findByText(TEXT)
    await user.unhover(trigger())
    await user.hover(text) // inside the grace window: cancels the pending close
    await new Promise((res) => setTimeout(res, 250))
    expect(isOpen()).toBe(true)
    await user.unhover(text)
    await vi.waitFor(() => expect(isOpen()).toBe(false))
  })

  it('a mouse pointer entering opens it (so the touch case below is a real distinction)', () => {
    setup()
    fireEvent.pointerEnter(trigger(), { pointerType: 'mouse' })
    expect(isOpen()).toBe(true)
  })

  it('a touch pointer entering does not open it by itself', () => {
    setup()
    fireEvent.pointerEnter(trigger(), { pointerType: 'touch' })
    expect(isOpen()).toBe(false)
  })

  it('a touch tap (pointerenter then click) opens it once, and the next tap closes it — never open-then-shut', () => {
    setup()
    fireEvent.pointerEnter(trigger(), { pointerType: 'touch' })
    fireEvent.click(trigger())
    expect(isOpen()).toBe(true)
    // the finger lifts and leaves: touch leave must not close a tapped popover either
    fireEvent.pointerLeave(trigger(), { pointerType: 'touch' })
    expect(isOpen()).toBe(true)
    fireEvent.pointerEnter(trigger(), { pointerType: 'touch' })
    fireEvent.click(trigger())
    expect(isOpen()).toBe(false)
  })
})

