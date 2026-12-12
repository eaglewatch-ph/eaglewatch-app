import { describe, it, expect, vi, beforeEach } from 'vitest'

let current: Headers
vi.mock('next/headers', () => ({ headers: async () => current }))

import { isActionRender } from '@/lib/next/is-action-render'

beforeEach(() => { current = new Headers() })

describe('isActionRender', () => {
  it('is true when the request carries the Next-Action header (a server-action POST)', async () => {
    current = new Headers({ 'Next-Action': 'abc123' })
    expect(await isActionRender()).toBe(true)
  })

  it('is false for a plain page load', async () => {
    current = new Headers({ accept: 'text/html' })
    expect(await isActionRender()).toBe(false)
  })

  it('is false for a router.refresh() RSC GET (RSC header, no Next-Action)', async () => {
    current = new Headers({ RSC: '1' })
    expect(await isActionRender()).toBe(false)
  })
})
