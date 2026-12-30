import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

// The header's Detachment list only shows sites under ?client=, so a portal link that pairs a client with a site
// outside it opens a page whose header says "— pick one —" (#632).

const redirect = vi.fn()
vi.mock('next/navigation', () => ({ redirect: (to: string) => redirect(to) }))

import PickDetachment from '../PickDetachment'

const PATH = '/dashboard/supervisors-portal/daily-reports'
const sites = [
  { id: 'det-a', name: 'Site A', clientId: 'client-x' },
  { id: 'det-b', name: 'Site B', clientId: 'client-x' },
  { id: 'det-c', name: 'Site C', clientId: 'client-y' },
]
const access = (detachments = sites) => ({
  isAdmin: false, isSupervisor: true, detachmentIds: detachments.map((d) => d.id), detachments,
})

const show = (client: string, detachments = sites) =>
  render(
    <PickDetachment
      access={access(detachments)} path={PATH} params={{ client, sup: 'sup-1' }} title="Pick a detachment" body="Body"
    />,
  )
const links = () => screen.getAllByRole('link').map((a) => [a.textContent, a.getAttribute('href')])

afterEach(() => { cleanup(); redirect.mockClear() })

describe('PickDetachment under a picked client', () => {
  it('offers only the viewer\'s sites under that client, keeping the client and the other keys', () => {
    show('client-x')
    expect(links()).toEqual([
      ['Site A', `${PATH}?sup=sup-1&client=client-x&det=det-a`],
      ['Site B', `${PATH}?sup=sup-1&client=client-x&det=det-b`],
    ])
  })

  it('offers every site and drops the client when none of them is under it', () => {
    show('client-z')
    expect(links()).toEqual([
      ['Site A', `${PATH}?sup=sup-1&det=det-a`],
      ['Site B', `${PATH}?sup=sup-1&det=det-b`],
      ['Site C', `${PATH}?sup=sup-1&det=det-c`],
    ])
  })

  it('the single-site redirect drops a client that site is not under', () => {
    show('client-x', [sites[2]])
    expect(redirect).toHaveBeenCalledWith(`${PATH}?sup=sup-1&det=det-c`)
  })
})
