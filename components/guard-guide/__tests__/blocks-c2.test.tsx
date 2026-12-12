// Contacts card, checklist reset and rule example/consequence rendering, with fixture data (not the live guide wording).
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { CONTACTS } from '@/lib/guard-guide/contacts'
import { Checklist } from '../blocks/Checklist'
import { ContactsBlock } from '../blocks/ContactsBlock'
import { RulesBlock } from '../blocks/RulesBlock'

beforeEach(() => window.localStorage.clear())
afterEach(() => cleanup())

describe('ContactsBlock', () => {
  const head = CONTACTS.find((c) => c.group === 'head')!
  const senior = CONTACTS.find((c) => c.group === 'senior')!
  const dept = CONTACTS.find((c) => c.group === 'department')!

  it.each([head, senior])('shows the role before the name for $role', (c) => {
    render(<ContactsBlock ids={[c.id]} directory={CONTACTS} />)
    const role = screen.getByText(c.role)
    const name = screen.getByText(c.name)
    expect(role.compareDocumentPosition(name) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(role.className).toContain('font-semibold')
  })

  it('leads with the department name and what it handles', () => {
    render(<ContactsBlock ids={[dept.id]} directory={CONTACTS} />)
    expect(screen.getByText(dept.name).className).toContain('font-semibold')
    if ('handles' in dept && dept.handles) expect(screen.getByText(dept.handles)).toBeInTheDocument()
  })

  it('writes Call and Text next to the icons and makes the number a tel: link', () => {
    render(<ContactsBlock ids={[head.id]} directory={CONTACTS} />)
    const p = head.phones[0]
    const call = screen.getByRole('link', { name: new RegExp(`^Call ${head.name}`) })
    const text = screen.getByRole('link', { name: new RegExp(`^Text ${head.name}`) })
    expect(call).toHaveTextContent('Call')
    expect(text).toHaveTextContent('Text')
    expect(call.getAttribute('href')).toBe(`tel:${p.e164}`)
    expect(text.getAttribute('href')).toBe(`sms:${p.e164}`)
    const numberLink = screen.getByRole('link', { name: /^0\d{3} \d{3} \d{4}$/ })
    expect(numberLink.getAttribute('href')).toBe(`tel:${p.e164}`)
  })
})

describe('Checklist Untick all', () => {
  const items = ['First thing', 'Second thing']
  const key = 'guard-guide:test:checklist'

  it('appears only once something is ticked, clears every tick and the saved ticks', async () => {
    const user = userEvent.setup()
    render(<Checklist storageKey={key} items={items} />)
    expect(screen.queryByRole('button', { name: 'Untick all' })).toBeNull()
    await user.click(screen.getByRole('checkbox', { name: 'First thing' }))
    await user.click(screen.getByRole('checkbox', { name: 'Second thing' }))
    expect(window.localStorage.getItem(key)).toBe('[0,1]')
    const untick = screen.getByRole('button', { name: 'Untick all' })
    expect(untick.className).toContain('min-h-[44px]')
    await user.click(untick)
    expect(window.localStorage.getItem(key)).toBe('[]')
    for (const name of items) expect(screen.getByRole('checkbox', { name })).not.toBeChecked()
    expect(screen.queryByRole('button', { name: 'Untick all' })).toBeNull()
  })

  it('shows up for ticks restored from an earlier visit', async () => {
    window.localStorage.setItem(key, '[1]')
    render(<Checklist storageKey={key} items={items} />)
    expect(await screen.findByRole('button', { name: 'Untick all' })).toBeInTheDocument()
  })
})

describe('RulesBlock', () => {
  it('puts the consequence on its own line in a square 14px tag, not a pill', () => {
    render(<RulesBlock items={[{ text: 'Be early', consequence: 'Unconfirmed day-off = unauthorized day-off = AWOL' }]} />)
    const cls = screen.getByTestId('rule-consequence').className
    for (const c of ['block', 'w-fit', 'rounded-md', 'text-sm', 'py-1']) expect(cls).toContain(c)
    expect(cls).not.toContain('rounded-full')
    expect(cls).not.toContain('ml-2')
  })

  it('labels a rule example', () => {
    render(<RulesBlock items={[{ text: 'Call early', example: 'Called Supervisor at 0500H.' }]} />)
    expect(screen.getByText(/Called Supervisor at 0500H\./).textContent).toBe('Example: Called Supervisor at 0500H.')
  })
})
