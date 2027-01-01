// The applicant's page: what a phone shows after a tap, a poll or a lost connection.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import ApplyPhone from '../ApplyPhone'
import InstallPrompt from '@/components/pwa/InstallPrompt'
import { chime } from '@/lib/applicants/chime'
import { COPY } from '@/lib/applicants/copy'
import type { ApplyState } from '@/lib/applicants/types'
import { offlineFallbackMatcher } from '@/lib/offline/sw-offline-fallback'

vi.mock('@/lib/applicants/chime', () => ({ chime: vi.fn(), enableSound: vi.fn(() => true), isSoundOn: vi.fn(() => false) }))

const path = vi.hoisted(() => ({ current: '/apply' }))
vi.mock('next/navigation', () => ({ usePathname: () => path.current }))

const inLine = (over: Partial<Extract<ApplyState, { kind: 'in_line' }>> = {}): ApplyState => ({
  kind: 'in_line',
  firstName: 'Testa',
  number: 14,
  line: 'waiting',
  table: null,
  ahead: 3,
  calledAt: null,
  ...over,
})

const answer = (state: ApplyState) => ({ json: async () => ({ ok: true, state }) })
const never = () => new Promise<never>(() => {})

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<unknown>>()

/** One act() that also lets the answers already resolved reach the page. */
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0) })
const nextPoll = (ms = 10_000) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

function type(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
}

function fillStartForm() {
  type('First name', 'Testo')
  type('Last name', 'Sample')
  type('Cell number', '09000000001')
  type('Position you are applying for', 'security_guard')
  fireEvent.click(screen.getByRole('radio', { name: 'Yes' }))
  fireEvent.click(screen.getByRole('checkbox'))
  type('Room code', '1234')
}

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  vi.stubGlobal('fetch', fetchMock)
  path.current = '/apply'
})

afterEach(() => {
  cleanup()
  fetchMock.mockReset()
  vi.mocked(chime).mockClear()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  delete (navigator as unknown as Record<string, unknown>).userAgent
})

describe('ApplyPhone', () => {
  // Catches: a double tap on a slow connection signing up twice.
  it('sends one request for two quick taps on Submit', async () => {
    fetchMock.mockImplementation(never)
    render(<ApplyPhone initialState={{ kind: 'none' }} turnstileSiteKey={null} />)
    fillStartForm()
    const form = screen.getByRole('button', { name: 'Get my number' }).closest('form')!
    await act(async () => {
      fireEvent.submit(form)
      fireEvent.submit(form)
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][0]).toBe('/api/public/apply/register')
  })

  // Catches: a phone left open since yesterday still showing yesterday's number.
  it("replaces yesterday's number when the poll answers welcome back", async () => {
    fetchMock.mockResolvedValue(answer({ kind: 'welcome_back', firstName: 'Testa' }))
    render(<ApplyPhone initialState={inLine()} turnstileSiteKey={null} />)
    expect(screen.getByText('014')).toBeInTheDocument()
    await settle()
    expect(screen.queryByText('014')).toBeNull()
    expect(screen.getByRole('button', { name: "Get today's number" })).toBeInTheDocument()
  })

  // Catches: an answer for the previous person, still on its way, replacing the new person's number.
  it('ignores a poll answer that arrives after "Sign up another person"', async () => {
    let answerOldPoll: (value: unknown) => void = () => {}
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => { answerOldPoll = resolve }))
    fetchMock.mockImplementationOnce(async () => answer(inLine({ firstName: 'Testo', number: 15 })))
    fetchMock.mockImplementation(never)
    render(<ApplyPhone initialState={inLine()} turnstileSiteKey={null} />)
    await settle()
    fireEvent.click(screen.getByRole('button', { name: /not testa/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Sign up another person' }))
    fillStartForm()
    fireEvent.submit(screen.getByRole('button', { name: 'Get my number' }).closest('form')!)
    await settle()
    expect(screen.getByText('015')).toBeInTheDocument()
    await act(async () => { answerOldPoll(answer(inLine())) })
    await settle()
    expect(screen.getByText('015')).toBeInTheDocument()
    expect(screen.queryByText('014')).toBeNull()
  })

  // Catches: a dropped request wiping the number off the screen.
  it('keeps the number and says "No connection" when a poll fails', async () => {
    fetchMock.mockResolvedValue({ json: async () => ({ ok: false, error: 'try_again' }) })
    render(<ApplyPhone initialState={inLine()} turnstileSiteKey={null} />)
    await settle()
    expect(screen.getByText('014')).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('No connection')
  })

  // Catches: the full-screen "Go to Table" covering the warning, so an old call reads as a live one.
  it('says "No connection" inside the full-screen call', async () => {
    fetchMock.mockResolvedValue({ json: async () => ({ ok: false, error: 'try_again' }) })
    render(<ApplyPhone initialState={inLine({ line: 'called', table: 3, ahead: null })} turnstileSiteKey={null} />)
    await settle()
    expect(screen.getByText('Go to Table 3').closest('.fixed')).toContainElement(screen.getByRole('status'))
    expect(screen.getByRole('status')).toHaveTextContent('No connection')
  })

  // Catches: HR calls the same number again and the phone stays silent.
  it('chimes again for a later call', async () => {
    const called = (calledAt: string) => answer(inLine({ line: 'called', table: 3, ahead: null, calledAt }))
    fetchMock.mockResolvedValueOnce(called('2030-01-02T01:00:00Z'))
    fetchMock.mockResolvedValueOnce(called('2030-01-02T01:00:00Z'))
    fetchMock.mockResolvedValue(called('2030-01-02T01:05:00Z'))
    render(<ApplyPhone initialState={inLine()} turnstileSiteKey={null} />)
    await settle()
    expect(screen.getByText('Go to Table 3')).toBeInTheDocument()
    expect(chime).toHaveBeenCalledTimes(1)
    await nextPoll()
    expect(chime).toHaveBeenCalledTimes(1)
    await nextPoll()
    expect(chime).toHaveBeenCalledTimes(2)
  })

  // Catches (#745): a phone that blocks all cookies getting its number, then losing it to a blank sign-up form, or
  // keeping yesterday's number (numbers start again each day) as today's.
  it('keeps the number on a phone that blocks cookies, says why, and drops it when the queue day changes', async () => {
    let number = 14
    let day = '2030-01-02'
    let down = false
    // the poll answers a second later, so the sign-up's own answer is on screen first
    const later = (value: unknown) => new Promise((resolve) => setTimeout(() => resolve(value), 1_000))
    fetchMock.mockImplementation((url) => {
      if (url === '/api/public/apply/register') {
        return Promise.resolve(answer(inLine({ firstName: 'Testo', number: ++number })))
      }
      return later(down ? { json: async () => ({ ok: false, error: 'try_again' }) } : answer({ kind: 'none', noCookie: true, day }))
    })
    const signUp = async () => {
      fillStartForm()
      fireEvent.submit(screen.getByRole('button', { name: 'Get my number' }).closest('form')!)
      await settle()
      await settle()
      expect(screen.getByText(/3 ahead of you/)).toBeInTheDocument()
      await nextPoll(1_000)
    }
    const expectKept = async (shown: string) => {
      expect(screen.getByText(shown)).toBeInTheDocument()
      expect(screen.getByText(/this phone blocks cookies/i)).toHaveAttribute('aria-live', 'assertive')
      expect(screen.queryByText(/3 ahead of you/)).toBeNull()
      expect(screen.queryByRole('button', { name: 'Get my number' })).toBeNull()
      expect(screen.queryByRole('button', { name: 'Sound on' })).toBeNull()
      // it keeps asking, and a lost answer adds no "No connection" to a page that says it cannot update
      down = true
      const asked = fetchMock.mock.calls.length
      await nextPoll(60_000)
      expect(fetchMock.mock.calls.length).toBeGreaterThan(asked)
      expect(screen.queryByRole('status')).toBeNull()
      down = false
      await nextPoll(60_000)
      expect(screen.getByText(shown)).toBeInTheDocument()
    }
    render(<ApplyPhone initialState={{ kind: 'none' }} turnstileSiteKey={null} />)
    await signUp()
    await expectKept('015')

    // the next person on the same phone is told the same; Cancel goes back to the kept number
    fireEvent.click(screen.getByRole('button', { name: /not testo/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Sign up another person' }))
    await signUp()
    await expectKept('016')
    fireEvent.click(screen.getByRole('button', { name: /not testo/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Sign up another person' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await nextPoll(1_000)
    await expectKept('016')

    day = '2030-01-03'
    await nextPoll(60_000)
    expect(screen.queryByText('016')).toBeNull()
    expect(screen.getByRole('button', { name: 'Get my number' })).toBeInTheDocument()
  })

  // Catches: a cookie-blocking phone that signs up again after a missed call or a finished visit being told to wait
  // for a number that will not appear.
  it.each([
    ['not_here', COPY.en.notHere],
    ['done', COPY.en.done],
    ['left', COPY.en.done],
  ] as const)('keeps the sentence for %s on a phone that blocks cookies', async (line, sentence) => {
    fetchMock.mockResolvedValue(answer({ kind: 'none', noCookie: true, day: '2030-01-02' }))
    render(<ApplyPhone initialState={inLine({ line, ahead: null })} turnstileSiteKey={null} />)
    await settle()
    expect(screen.getByText(sentence)).toBeInTheDocument()
    expect(screen.queryByText(/this phone blocks cookies/i)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Sound on' })).toBeNull()
  })

  // Catches: a phone whose record HR deleted being left on a number that no longer exists.
  it('shows the start form when the poll answers a plain none', async () => {
    fetchMock.mockResolvedValue(answer({ kind: 'none' }))
    render(<ApplyPhone initialState={inLine()} turnstileSiteKey={null} />)
    await settle()
    expect(screen.queryByText('014')).toBeNull()
    expect(screen.getByRole('button', { name: 'Get my number' })).toBeInTheDocument()
  })

  // Catches: "Go to Table 3" staying full screen for good once the page can no longer hear that the call is over.
  it('leaves the full-screen call, but keeps the number, when the cookie goes missing', async () => {
    fetchMock.mockResolvedValue(answer({ kind: 'none', noCookie: true, day: '2030-01-02' }))
    render(<ApplyPhone initialState={inLine({ line: 'called', table: 3, ahead: null })} turnstileSiteKey={null} />)
    await settle()
    expect(screen.queryByText('Go to Table 3')).toBeNull()
    expect(screen.getByText('014').closest('.fixed')).toBeNull()
    expect(screen.getByText(/this phone blocks cookies/i)).toBeInTheDocument()
  })

  // Catches: the bot check failing to load and leaving a dead button, with no word why and no way to try again.
  it('says the check could not load when its script fails, and loads it again on request', async () => {
    render(<ApplyPhone initialState={{ kind: 'none' }} turnstileSiteKey="test-site-key" />)
    const scripts = () => document.querySelectorAll('script[src*="turnstile"]')
    fireEvent.error(scripts()[0])
    await settle()
    expect(screen.getByRole('alert')).toHaveTextContent('could not load')
    expect(screen.getByRole('button', { name: 'Get my number' })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(scripts()).toHaveLength(2)
    let giveToken: (token: string) => void = () => {}
    vi.stubGlobal('turnstile', {
      render: (_box: unknown, options: { callback: (token: string) => void }) => {
        giveToken = options.callback
        return 'widget-1'
      },
      reset: vi.fn(),
    })
    fireEvent.load(scripts()[1])
    await act(async () => giveToken('test-token'))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('button', { name: 'Get my number' })).toBeEnabled()
    scripts().forEach((script) => script.remove())
  })

  // Catches: someone slow to type, or who has not ticked the box yet, being told the check could not load.
  it('says nothing about a check that is on screen and only waiting for the applicant', async () => {
    const renderCheck = vi.fn(() => 'widget-1')
    vi.stubGlobal('turnstile', { render: renderCheck, reset: vi.fn() })
    render(<ApplyPhone initialState={{ kind: 'none' }} turnstileSiteKey="test-site-key" />)
    await nextPoll(60_000)
    expect(renderCheck).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('what an applicant is not shown', () => {
  function beIosSafari() {
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1',
    })
  }

  // Catches: the "Install Eaglewatch App" banner covering an applicant's button, or leaving a blank strip for it.
  it('offers no app install on /apply, and pads nothing', async () => {
    beIosSafari()
    document.body.style.paddingBottom = ''
    for (const current of ['/apply', '/apply/screen']) {
      path.current = current
      await act(async () => { render(<InstallPrompt />) })
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(document.body.style.paddingBottom).toBe('')
      cleanup()
    }
  })

  // Catches: an applicant with no signal getting the guard report forms of /offline; or everyone else losing that page.
  it('keeps the /offline page away from /apply only', () => {
    const navigation = (url: string) => ({ request: { destination: 'document' as const, mode: 'navigate' as const, url } })
    expect(offlineFallbackMatcher(navigation('https://app.test/apply'))).toBe(false)
    expect(offlineFallbackMatcher(navigation('https://app.test/apply/screen'))).toBe(false)
    expect(offlineFallbackMatcher(navigation('https://app.test/dashboard'))).toBe(true)
  })
})
