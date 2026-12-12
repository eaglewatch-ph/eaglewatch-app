// lib/monitoring/pre-init-buffer.test.ts
import { describe, it, expect } from 'vitest'
import { createPreInitBuffer, PRE_INIT_BUFFER_CAP } from './pre-init-buffer'

describe('createPreInitBuffer', () => {
  it('drains items in insertion order and empties the buffer', () => {
    const buf = createPreInitBuffer()
    buf.push('a')
    buf.push('b')
    buf.push('c')
    expect(buf.drain()).toEqual(['a', 'b', 'c'])
    expect(buf.size()).toBe(0)
    expect(buf.drain()).toEqual([])
  })

  it('drops items past the cap instead of growing unboundedly', () => {
    const buf = createPreInitBuffer(3)
    for (let i = 0; i < 10; i++) buf.push(i)
    expect(buf.size()).toBe(3)
    expect(buf.drain()).toEqual([0, 1, 2])
  })

  it('defaults the cap to PRE_INIT_BUFFER_CAP', () => {
    const buf = createPreInitBuffer()
    for (let i = 0; i < PRE_INIT_BUFFER_CAP + 10; i++) buf.push(i)
    expect(buf.size()).toBe(PRE_INIT_BUFFER_CAP)
  })
})
