import { afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import userEvent from '@testing-library/user-event'
import { CONTACTS, SECTIONS, type Section, type Template } from '@/lib/guard-guide/guard-guide'
import type { GuardProfile } from '@/lib/guard-guide/template-engine'
import { TemplateCard } from '../TemplateCard'

const TEMPLATE: Template = {
  id: 'test-format',
  title: 'Test format',
  sendTo: ['supervisor'],
  body: 'Guard Name:\nNote:\nShift: [Shift: DS|NS]',
}

const WITH_SUP: GuardProfile = {
  fullName: 'Test Guard One',
  supervisor: { name: 'SO Sample', e164: '+639001234567' },
}

let writeText: ReturnType<typeof vi.fn>

// userEvent.setup() installs its own clipboard stub, so ours goes in after it.
function setupUser() {
  const user = userEvent.setup()
  writeText = vi.fn(async () => undefined)
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
  Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true })
  return user
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('TemplateCard', () => {
  it('Copy template puts the blank format on the clipboard', async () => {
    const user = setupUser()
    render(<TemplateCard template={TEMPLATE} profile={WITH_SUP} />)
    await user.click(screen.getByRole('button', { name: 'Copy template' }))
    expect(writeText).toHaveBeenCalledWith('Guard Name:\nNote:\nShift: [DS / NS]')
    expect(await screen.findByRole('button', { name: /Copied/ })).toBeInTheDocument()
  })

  it('Copy message copies the filled text, autofilled name included', async () => {
    const user = setupUser()
    render(<TemplateCard template={TEMPLATE} profile={WITH_SUP} />)
    await user.click(screen.getByRole('tab', { name: 'Fill in and send' }))
    await user.type(screen.getByLabelText('Note'), 'All quiet')
    await user.click(screen.getByRole('button', { name: 'NS' }))
    await user.click(screen.getByRole('button', { name: 'Copy message' }))
    expect(writeText).toHaveBeenCalledWith('Guard Name: Test Guard One\nNote: All quiet\nShift: NS')
  })

  it('the Text link carries the typed message to the supervisor', async () => {
    const user = setupUser()
    render(<TemplateCard template={TEMPLATE} profile={WITH_SUP} />)
    await user.click(screen.getByRole('tab', { name: 'Fill in and send' }))
    await user.type(screen.getByLabelText('Note'), 'All quiet')
    const link = screen.getByRole('link', { name: /Text Supervisor \(SO Sample\)/ })
    const href = link.getAttribute('href') ?? ''
    expect(href.startsWith('sms:+639001234567')).toBe(true)
    const body = decodeURIComponent(href.split('body=')[1])
    expect(body).toContain('Note: All quiet')
    expect(body).toContain('Guard Name: Test Guard One')
  })

  it('without a supervisor it offers copy-and-send instead of a Text link', async () => {
    const user = setupUser()
    render(<TemplateCard template={TEMPLATE} profile={{ fullName: 'Test Guard One' }} />)
    await user.click(screen.getByRole('tab', { name: 'Fill in and send' }))
    expect(screen.queryByRole('link')).toBeNull()
    expect(screen.getByText(/Copy the message and send it to your Supervisor/)).toBeInTheDocument()
  })

  it('Start over asks first when something was typed, then resets to the autofilled values', async () => {
    const user = setupUser()
    render(<TemplateCard template={TEMPLATE} profile={WITH_SUP} />)
    await user.click(screen.getByRole('tab', { name: 'Fill in and send' }))
    await user.type(screen.getByLabelText('Note'), 'All quiet')
    await user.click(screen.getByRole('button', { name: 'Start over' }))
    await dialog()
    expect(screen.getByLabelText('Note', { selector: 'input' })).toHaveValue('All quiet')
    await user.click(await dialogBtn('Start over'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByLabelText('Note')).toHaveValue('')
    expect(screen.getByLabelText('Guard Name')).toHaveValue('Test Guard One')
  })

  it('Start over keeps the typed text when the guard cancels', async () => {
    const user = setupUser()
    render(<TemplateCard template={TEMPLATE} profile={WITH_SUP} />)
    await user.click(screen.getByRole('tab', { name: 'Fill in and send' }))
    await user.type(screen.getByLabelText('Note'), 'All quiet')
    await user.click(screen.getByRole('button', { name: 'Start over' }))
    await user.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByLabelText('Note')).toHaveValue('All quiet')
  })

  it('Start over does not ask when only auto-filled fields were touched', async () => {
    const user = setupUser()
    render(<TemplateCard template={TEMPLATE} profile={WITH_SUP} />)
    await user.click(screen.getByRole('tab', { name: 'Fill in and send' }))
    await user.type(screen.getByLabelText('Guard Name'), ' Jr')
    await user.click(screen.getByRole('button', { name: 'Start over' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(screen.getByLabelText('Guard Name')).toHaveValue('Test Guard One')
  })

  it('the touch controls are 44px', async () => {
    const user = setupUser()
    const { container } = render(<TemplateCard template={{ ...TEMPLATE, example: 'Sample example' }} profile={WITH_SUP} />)
    expect(screen.getByRole('tab', { name: 'Blank format' }).className).toContain('min-h-[44px]')
    expect(container.querySelector('summary')?.className).toContain('min-h-[44px]')
    await user.click(screen.getByRole('tab', { name: 'Fill in and send' }))
    expect(screen.getByRole('button', { name: 'DS' }).className).toContain('min-h-[44px]')
    expect(screen.getByRole('button', { name: 'Start over' }).className).toContain('min-h-[44px]')
  })

  it('the leave application fills in the time texted Post Deployment', async () => {
    const sections: readonly Section[] = SECTIONS
    const leave = sections.flatMap((s) => s.blocks).flatMap((b) => (b.type === 'template' ? [b.template] : [])).find((t) => t.id === 'leave-application')
    if (!leave) throw new Error('no leave-application template')
    const user = setupUser()
    render(<TemplateCard template={leave} profile={WITH_SUP} />)
    await user.click(screen.getByRole('tab', { name: 'Fill in and send' }))
    expect(screen.queryByLabelText('Date/Time Texted Deployment')).toBeNull()
    await user.type(screen.getByLabelText('Date/Time Texted Post Deployment'), 'Nov 6, 0705H')
    await user.click(screen.getByRole('button', { name: 'Copy message' }))
    expect(String(writeText.mock.calls.at(-1)?.[0]).split('\n')).toContain('Date/Time Texted Post Deployment: Nov 6, 0705H')
  })
})

describe('TemplateCard fill-in details', () => {
  const BLANKS: Template = {
    id: 'blanks',
    title: 'Blanks format',
    sendTo: ['supervisor'],
    body: 'SG [Surname] arrived at [Time]H\nPost: [Post]\nWhy:\nTotal Regular:',
    example: 'SG Cruz arrived at 0630H',
  }

  it('names the tabs, links them to one panel and shows the example on both', async () => {
    const user = setupUser()
    render(<TemplateCard template={BLANKS} profile={WITH_SUP} />)
    const fillTab = screen.getByRole('tab', { name: 'Fill in and send' })
    const blankTab = screen.getByRole('tab', { name: 'Blank format' })
    expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', blankTab.id)
    expect(blankTab.getAttribute('aria-controls')).toBe(screen.getByRole('tabpanel').id)
    expect(screen.getByText('See example')).toBeInTheDocument()
    await user.click(fillTab)
    expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', fillTab.id)
    expect(screen.getByText('See example')).toBeInTheDocument()
  })

  it('has no scroll box on the Blank format tab', () => {
    const { container } = render(<TemplateCard template={BLANKS} profile={WITH_SUP} />)
    expect(container.querySelector('pre')?.className).not.toContain('max-h-')
  })

  it('warns about blanks that will show brackets, and drops the warning once filled', async () => {
    const user = setupUser()
    render(<TemplateCard template={BLANKS} profile={WITH_SUP} />)
    await user.click(screen.getByRole('tab', { name: 'Fill in and send' }))
    expect(screen.getByText(/2 blanks not filled in/)).toBeInTheDocument()
    await user.type(screen.getByLabelText('Surname'), 'Cruz')
    expect(screen.getByText(/1 blank not filled in/)).toBeInTheDocument()
    await user.type(screen.getByLabelText('Post'), 'Gate 2')
    expect(screen.queryByText(/not filled in/)).toBeNull()
    await user.clear(screen.getByLabelText('Time'))
    await user.type(screen.getByLabelText('Time'), '0700H')
    await user.click(screen.getByRole('button', { name: 'Copy message' }))
    expect(writeText).toHaveBeenCalledWith('SG Cruz arrived at 0700H\nPost: Gate 2\nWhy:\nTotal Regular:')
  })

  it('uses a two-line box for long answers and the number keypad for numbers', async () => {
    const user = setupUser()
    render(<TemplateCard template={BLANKS} profile={WITH_SUP} />)
    await user.click(screen.getByRole('tab', { name: 'Fill in and send' }))
    expect(screen.getByLabelText('Why').tagName).toBe('TEXTAREA')
    expect(screen.getByLabelText('Time')).toHaveAttribute('inputmode', 'numeric')
    expect(screen.getByLabelText('Total Regular')).toHaveAttribute('inputmode', 'numeric')
    expect(screen.getByLabelText('Surname')).not.toHaveAttribute('inputmode')
  })

  it('the Send to chip dials the recipient', () => {
    render(<TemplateCard template={BLANKS} profile={WITH_SUP} />)
    expect(screen.getByRole('link', { name: /Supervisor \(SO Sample\)/ })).toHaveAttribute('href', 'tel:+639001234567')
  })

  describe('Opened progress', () => {
    const THREE: Template = { ...BLANKS, sendTo: ['supervisor', 'sic', 'discipline'] }
    const PROFILE3: GuardProfile = { ...WITH_SUP, sic: { name: 'SIC Sample', e164: '+639001234568' } }
    const HINT = 'Tap each button and send the text in your messages app.'

    async function openFill(template: Template, profile: GuardProfile) {
      const user = setupUser()
      render(<TemplateCard template={template} profile={profile} directory={CONTACTS} />)
      await user.click(screen.getByRole('tab', { name: 'Fill in and send' }))
      return user
    }

    it('shows the tap-each hint before any tap, not the old come-back wording', async () => {
      await openFill(THREE, PROFILE3)
      expect(screen.getByText(HINT)).toBeInTheDocument()
      expect(screen.queryByText(/Sent to one/)).toBeNull()
    })

    async function tap(user: ReturnType<typeof userEvent.setup>, name: RegExp) {
      const link = screen.getByRole('link', { name })
      link.addEventListener('click', (e) => e.preventDefault()) // jsdom cannot open an sms: link
      await user.click(link)
    }

    it('counts opened buttons, names the next one and finishes with all', async () => {
      const user = await openFill(THREE, PROFILE3)
      await tap(user, /^Text Supervisor/)
      expect(screen.getByRole('link', { name: 'Text Supervisor (SO Sample) · Opened ✓' })).toBeInTheDocument()
      expect(screen.getByRole('status')).toHaveTextContent('Opened 1 of 3. Next: Text SIC (SIC Sample).')
      await tap(user, /^Text SIC/)
      expect(screen.getByRole('status')).toHaveTextContent('Opened 2 of 3. Next: Text Discipline.')
      await tap(user, /^Text Discipline/)
      expect(screen.getByRole('status')).toHaveTextContent('Opened all 3.')
    })

    it('leaves a recipient without a number out of the count', async () => {
      // No SIC in the profile: SIC is copy-and-send only, so only two recipients have a button.
      const user = await openFill(THREE, WITH_SUP)
      expect(screen.getByText(/Copy the message and send it to your SIC/)).toBeInTheDocument()
      await tap(user, /^Text Supervisor/)
      expect(screen.getByRole('status')).toHaveTextContent('Opened 1 of 2. Next: Text Discipline.')
      await tap(user, /^Text Discipline/)
      expect(screen.getByRole('status')).toHaveTextContent('Opened all 2.')
    })

    it('marks the button but shows no counter with a single recipient', async () => {
      const user = await openFill(BLANKS, WITH_SUP)
      expect(screen.queryByRole('status')).toBeNull()
      await tap(user, /^Text Supervisor/)
      expect(screen.getByRole('link', { name: /· Opened ✓/ })).toBeInTheDocument()
      expect(screen.queryByRole('status')).toBeNull()
    })

    it('Start over resets the progress', async () => {
      const user = await openFill(THREE, PROFILE3)
      await tap(user, /^Text Supervisor/)
      expect(screen.getByText(/Opened 1 of 3/)).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Start over' }))
      expect(screen.getByText(HINT)).toBeInTheDocument()
      expect(screen.queryByText(/· Opened ✓/)).toBeNull()
    })
  })
})

describe('TemplateCard copy failure', () => {
  const MESSAGE = "Couldn't copy. Press and hold the message below, then choose Copy."

  it('says what to do when neither clipboard path works, and the message stays selectable', async () => {
    const user = setupUser()
    writeText.mockRejectedValue(new Error('denied'))
    document.execCommand = vi.fn(() => false)
    const { container } = render(<TemplateCard template={TEMPLATE} profile={WITH_SUP} />)
    await user.click(screen.getByRole('button', { name: 'Copy template' }))
    expect(await screen.findByText(MESSAGE)).toBeInTheDocument()
    expect(container.querySelector('pre')?.className).toContain('select-text')
    expect(screen.queryByRole('button', { name: /Copied/ })).toBeNull()
  })

  it('the fill-in copy fails the same way, and a later success clears the note', async () => {
    const user = setupUser()
    writeText.mockRejectedValueOnce(new Error('denied'))
    document.execCommand = vi.fn(() => false)
    render(<TemplateCard template={TEMPLATE} profile={WITH_SUP} />)
    await user.click(screen.getByRole('tab', { name: 'Fill in and send' }))
    await user.click(screen.getByRole('button', { name: 'Copy message' }))
    expect(await screen.findByText(MESSAGE)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Copy message' }))
    await waitFor(() => expect(screen.queryByText(MESSAGE)).toBeNull())
  })
})

describe('TemplateCard privacy', () => {
  const SENTINEL = 'SENTINEL-diagnosis-7f3a91'

  it('typed values never reach fetch, console, storage or cookies', async () => {
    const fetchSpy = vi.fn(async () => new Response('{}'))
    vi.stubGlobal('fetch', fetchSpy)
    const consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}))
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    localStorage.clear()
    sessionStorage.clear()

    const user = setupUser()
    render(<TemplateCard template={TEMPLATE} profile={WITH_SUP} />)
    await user.click(screen.getByRole('tab', { name: 'Fill in and send' }))
    await user.type(screen.getByLabelText('Note'), SENTINEL)
    expect(screen.getAllByText(new RegExp(SENTINEL)).length).toBeGreaterThan(0) // it is on screen
    await user.click(screen.getByRole('button', { name: 'Copy message' }))
    await waitFor(() => expect(writeText).toHaveBeenCalled())
    await user.click(screen.getByRole('tab', { name: 'Blank format' }))
    await user.click(screen.getByRole('button', { name: 'Copy template' }))
    await user.click(screen.getByRole('tab', { name: 'Fill in and send' }))
    await user.click(screen.getByRole('button', { name: 'Start over' }))
    await user.click(await dialogBtn('Start over'))

    const seen = JSON.stringify([
      fetchSpy.mock.calls,
      consoleSpies.map((s) => s.mock.calls),
      setItem.mock.calls,
      Object.entries(localStorage),
      Object.entries(sessionStorage),
      document.cookie,
    ])
    expect(seen).not.toContain(SENTINEL)
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(localStorage.length).toBe(0)
    expect(sessionStorage.length).toBe(0)
    expect(document.cookie).toBe('')
    vi.unstubAllGlobals()
  })
})
