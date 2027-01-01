import { describe, expect, it, vi, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react'
import WifiQrPanel from '../WifiQrPanel'

// The failures caught: a refused copy looks like it worked (the user pastes whatever was copied before), and two
// buttons both called "Copy" cannot be told apart by a screen reader.
const panel = () => <WifiQrPanel ssid="Demo_Net" password="demo-pass" svg="<svg/>" pngDataUrl="data:image/png;base64,AAAA" />
const clipboard = (writeText: () => Promise<void>) => Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })

afterEach(() => { cleanup(); vi.useRealTimers() })

describe('Wi-Fi QR poster copy buttons', () => {
  it('names the two buttons differently', () => {
    render(panel())
    expect(screen.getByRole('button', { name: /^copy network name$/i })).toBeTruthy()
    expect(screen.getByRole('button', { name: /^copy password$/i })).toBeTruthy()
  })

  it('says so when the browser refuses the copy, without repeating the password', async () => {
    clipboard(vi.fn().mockRejectedValue(new Error('denied')))
    render(panel())
    // The second copy button on the poster is the password's.
    fireEvent.click(screen.getAllByRole('button', { name: /^copy/i })[1])
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe("Couldn't copy the password. Select it and copy it by hand.")
  })

  it('keeps the refusal on screen when an earlier copy was about to reset the button', async () => {
    vi.useFakeTimers()
    clipboard(vi.fn().mockResolvedValueOnce(undefined).mockRejectedValue(new Error('denied')))
    render(panel())
    const copy = screen.getAllByRole('button', { name: /^copy/i })[1]
    await act(async () => { fireEvent.click(copy) })
    await act(async () => { fireEvent.click(copy) })
    await act(async () => { vi.advanceTimersByTime(1500) })
    expect(screen.getByRole('alert')).toBeTruthy()
  })
})
