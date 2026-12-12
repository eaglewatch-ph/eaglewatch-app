import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import SendTextCard from '../SendTextCard'

const TEXT = 'BEYOND 12 HOURS REPORT (FINAL)\nGuard: SG Cruz & co = 100%'
const RECIPIENTS = [
  { label: 'Post Deployment', e164: '+639000000001' },
  { label: 'Manhour: DMC Auditor', e164: '+639000000002' },
]
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1'
const ANDROID_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36'

function setUa(ua: string) { vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(ua) }
function setClipboard(value: unknown) { Object.defineProperty(navigator, 'clipboard', { value, configurable: true }) }
const render_ = () => render(<SendTextCard text={TEXT} recipients={RECIPIENTS} initiallyOpen />)

afterEach(() => { cleanup(); vi.restoreAllMocks(); setClipboard(undefined) })

describe('SendTextCard', () => {
  it('one send link per recipient, each carrying the encoded body', () => {
    setUa(ANDROID_UA)
    render_()
    const links = screen.getAllByRole('link')
    expect(links.map((l) => l.textContent)).toEqual(['Send as text to Post Deployment', 'Send as text to Manhour: DMC Auditor'])
    expect(links[0].getAttribute('href')).toBe(`sms:+639000000001?body=${encodeURIComponent(TEXT)}`)
    expect(links[1].getAttribute('href')).toBe(`sms:+639000000002?body=${encodeURIComponent(TEXT)}`)
  })

  it('uses the iPhone body separator once the phone is known', () => {
    setUa(IPHONE_UA)
    render_()
    expect(screen.getAllByRole('link')[0].getAttribute('href')).toBe(`sms:+639000000001&body=${encodeURIComponent(TEXT)}`)
  })

  it('Copy writes the text and says Copied. in an always-present polite live region', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    setClipboard({ writeText })
    render_()
    const region = screen.getByRole('status')
    expect(region.getAttribute('aria-live')).toBe('polite')
    expect(region.textContent).toBe('')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Copy' })) })
    expect(writeText).toHaveBeenCalledWith(TEXT)
    expect(screen.getByRole('status')).toBe(region) // the same node: screen readers announce the change
    expect(region.textContent).toBe('Copied.')
  })

  it.each([
    ['there is no clipboard', undefined],
    ['the clipboard refuses', { writeText: () => Promise.reject(new Error('denied')) }],
  ])('falls back to "Select and copy the text above" when %s', async (_n, clipboard) => {
    setClipboard(clipboard)
    render_()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Copy' })) })
    expect(screen.getByRole('status').textContent).toContain('Select and copy the text above')
  })
})
