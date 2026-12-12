// app/api/public/ping/__tests__/route.test.ts
import { describe, it, expect } from 'vitest'
import { GET, HEAD, dynamic } from '../route'

describe('GET/HEAD /api/public/ping', () => {
  it.each([['GET', GET], ['HEAD', HEAD]] as const)('%s answers 204 with no body and Cache-Control: no-store', async (_name, handler) => {
    const res = handler()
    expect(res.status).toBe(204)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(await res.text()).toBe('')
  })

  it('is force-dynamic', () => {
    expect(dynamic).toBe('force-dynamic')
  })
})
