// lib/sa-scope/__tests__/home.test.ts
import { describe, it, expect } from 'vitest'
import { withHeadScope } from '../home'

const base = () => ({
  storeIds: ['s-mcdo'],
  stores: [{ id: 's-mcdo', name: 'Mcdo One', clientName: 'McDonalds', detachmentId: 'd-mcdo' }],
  detachmentIds: ['d-mcdo', 'd-mcdo-only'],
  detachmentClients: { 'd-mcdo': 'McDonalds', 'd-mcdo-only': 'McDonalds' } as Record<string, string | null>,
  // McDonalds is also reached through a detachment-only assignment (no store rows for it).
  clients: ['McDonalds' as const],
})

describe('withHeadScope', () => {
  it('keeps the existing tiles and adds a head client that has NO store rows, by name', () => {
    const out = withHeadScope(base(), {
      headStores: [], headDetachmentIds: ['d-ps'], headClientNames: ['Planet Sports'], headDetachmentClients: {},
    })
    expect(out.clients).toEqual(['McDonalds', 'Planet Sports'])
    expect(out.detachmentIds).toEqual(['d-mcdo', 'd-mcdo-only', 'd-ps'])
    expect(out.storeIds).toEqual(['s-mcdo'])
  })

  it('adds head stores once: a store already in scope or repeated is not added twice', () => {
    const out = withHeadScope(base(), {
      headStores: [
        { id: 's-mcdo', name: 'Mcdo One', clientId: 'c1', clientName: 'McDonalds', detachmentId: 'd-mcdo' },
        { id: 's-ps', name: 'PS One', clientId: 'c2', clientName: 'Planet Sports', detachmentId: 'd-ps' },
        { id: 's-ps', name: 'PS One', clientId: 'c2', clientName: 'Planet Sports', detachmentId: 'd-ps' },
      ],
      headDetachmentIds: ['d-ps', 'd-mcdo'],
      headClientNames: ['Planet Sports'], headDetachmentClients: {},
    })
    expect(out.storeIds).toEqual(['s-mcdo', 's-ps'])
    expect(out.stores.map((s) => s.id)).toEqual(['s-mcdo', 's-ps'])
    expect(out.stores[1]).toEqual({ id: 's-ps', name: 'PS One', clientName: 'Planet Sports', detachmentId: 'd-ps' })
    expect(out.detachmentIds).toEqual(['d-mcdo', 'd-mcdo-only', 'd-ps'])
  })

  it('does not mutate the input scope', () => {
    const input = base()
    withHeadScope(input, { headStores: [], headDetachmentIds: ['d-ps'], headClientNames: ['Planet Sports'], headDetachmentClients: {} })
    expect(input).toEqual(base())
  })

  it('is the identity for no head scope', () => {
    expect(withHeadScope(base(), { headStores: [], headDetachmentIds: [], headClientNames: [], headDetachmentClients: {} })).toEqual(base())
  })
})

import { headBoardDetachmentIds } from '../home'

describe('headBoardDetachmentIds', () => {
  it('keeps only McDonalds / Planet Sports detachments (the ones the sound-off board covers)', () => {
    expect(headBoardDetachmentIds([
      { id: 'd1', clients: { name: 'Planet Sports' } },
      { id: 'd2', clients: { name: 'McDonalds' } },
      { id: 'd3', clients: { name: 'Jollibee' } },
      { id: 'd4', clients: null },
    ])).toEqual(['d1', 'd2'])
  })
})

import { headDetachmentClients } from '../home'

describe('detachment -> client map', () => {
  it('headDetachmentClients maps each head detachment to its client name (null when none)', () => {
    expect(headDetachmentClients([
      { id: 'd-ps', clients: { name: 'Planet Sports' } },
      { id: 'd-x', clients: null },
    ])).toEqual({ 'd-ps': 'Planet Sports', 'd-x': null })
  })

  it('withHeadScope unions the head map into the own map and keeps own entries', () => {
    const out = withHeadScope(base(), {
      headStores: [], headDetachmentIds: ['d-ps'], headClientNames: ['Planet Sports'],
      headDetachmentClients: { 'd-ps': 'Planet Sports' },
    })
    expect(out.detachmentClients).toEqual({ 'd-mcdo': 'McDonalds', 'd-mcdo-only': 'McDonalds', 'd-ps': 'Planet Sports' })
  })
})

import { excludeTerminated } from '../home'

describe('excludeTerminated (final operational home scope)', () => {
  const headStores = [
    { id: 's-open', name: 'Open', clientId: 'c1', clientName: 'McDonalds', detachmentId: 'd-open' },
    { id: 's-closed', name: 'Closed', clientId: 'c1', clientName: 'McDonalds', detachmentId: 'd-closed' },
    { id: 's-ps', name: 'PS', clientId: 'c2', clientName: 'Planet Sports', detachmentId: null },
  ]
  const merged = () => withHeadScope(base(), {
    headStores,
    headDetachmentIds: ['d-open', 'd-closed'],
    headClientNames: ['McDonalds', 'Planet Sports'],
    headDetachmentClients: { 'd-open': 'McDonalds', 'd-closed': 'McDonalds' },
  })

  it('a head SA does not see a terminated store of their client; own scope is untouched', () => {
    const out = excludeTerminated(merged(), { 'd-mcdo': 'operational', 'd-open': 'operational', 'd-closed': 'terminated' })
    expect(out.storeIds).toEqual(['s-mcdo', 's-open', 's-ps'])
    expect(out.detachmentIds).toEqual(['d-mcdo', 'd-mcdo-only', 'd-open'])
    expect(Object.keys(out.detachmentClients)).not.toContain('d-closed')
    // head client tiles stay (shown by name even when no live store)
    expect(out.clients).toEqual(['McDonalds', 'Planet Sports'])
  })

  it('sees it again once the status is back to operational', () => {
    const out = excludeTerminated(merged(), { 'd-closed': 'operational', 'd-open': 'single_post' })
    expect(out.storeIds).toContain('s-closed')
    expect(out.detachmentIds).toContain('d-closed')
  })

  it('keeps stores with no detachment and ids with no known status; does not mutate', () => {
    const input = merged()
    const snapshot = structuredClone(input)
    const out = excludeTerminated(input, {})
    expect(out).toEqual(snapshot)
    expect(input).toEqual(snapshot)
  })
})
