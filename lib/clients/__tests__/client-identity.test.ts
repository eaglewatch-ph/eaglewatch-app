import { describe, expect, it } from 'vitest'
import {
  parseClientNumber, normalizeGroupName, parseClientIdentityFields, isClientNumberTaken,
  clientNumberFromDetails, importRpcErrorKind, CLIENT_NUMBER_ERROR,
} from '../client-identity'
import { UUID_RE } from '../../uuid'

describe('parseClientNumber', () => {
  it.each([
    ['53', 53], [53, 53], [' 53 ', 53], ['0053', 53], ['53.0', 53], [53.0, 53],
    ['1,053', 1053], ['1 053', 1053], ['2147483647', 2147483647],
  ])('%j -> %j', (raw, n) => expect(parseClientNumber(raw)).toEqual({ ok: true, value: n }))
  it.each([[''], ['   '], [null], [undefined]])('blank %j -> null', (raw) =>
    expect(parseClientNumber(raw)).toEqual({ ok: true, value: null }))
  it.each([['0'], [0], ['-1'], ['53.5'], [53.5], ['abc'], ['2147483648'], ['12345678901'], ['5e3'], ['1,05'], [Number.NaN]])(
    'rejects %j', (raw) => expect(parseClientNumber(raw)).toEqual({ ok: false }))
})

describe('normalizeGroupName', () => {
  it('trims and collapses whitespace', () => expect(normalizeGroupName('  Ayala   Properties \t')).toBe('Ayala Properties'))
  it('null -> empty', () => expect(normalizeGroupName(null)).toBe(''))
})

describe('UUID_RE', () => {
  it('matches a uuid and rejects junk', () => {
    expect(UUID_RE.test('c3c3c3c3-0000-4000-8000-000000000001')).toBe(true)
    expect(UUID_RE.test('nope')).toBe(false)
  })
})

describe('parseClientIdentityFields', () => {
  const fd = (entries: Record<string, string>) => { const f = new FormData(); for (const [k, v] of Object.entries(entries)) f.set(k, v); return f }
  it('absent keys are absent (never cleared)', () =>
    expect(parseClientIdentityFields(fd({ name: 'X' }))).toEqual({ clientNumber: { kind: 'absent' }, clientGroupId: { kind: 'absent' } }))
  it('present-but-blank clears', () =>
    expect(parseClientIdentityFields(fd({ client_number: ' ', client_group_id: '' }))).toEqual({ clientNumber: { kind: 'clear' }, clientGroupId: { kind: 'clear' } }))
  it('values set', () =>
    expect(parseClientIdentityFields(fd({ client_number: '053', client_group_id: 'c3c3c3c3-0000-4000-8000-000000000001' }))).toEqual({
      clientNumber: { kind: 'set', value: 53 }, clientGroupId: { kind: 'set', value: 'c3c3c3c3-0000-4000-8000-000000000001' } }))
  it('bad number -> the fixed error', () => expect(parseClientIdentityFields(fd({ client_number: '5x' }))).toEqual({ error: CLIENT_NUMBER_ERROR }))
  it('bad group id -> error', () => expect(parseClientIdentityFields(fd({ client_group_id: 'nope' }))).toEqual({ error: 'That group no longer exists. Reload and pick another.' }))
})

describe('DB error mapping', () => {
  const real = { code: '23505', message: 'duplicate key value violates unique constraint "clients_client_number_key"', details: 'Key (client_number)=(53) already exists.' }
  it('recognises the real PostgREST shape', () => expect(isClientNumberTaken(real)).toBe(true))
  it('bare 23505 on another constraint is not ours', () => expect(isClientNumberTaken({ code: '23505', message: 'duplicate key value violates unique constraint "clients_name_key"' })).toBe(false))
  it('reads the number from details', () => expect(clientNumberFromDetails(real.details)).toBe(53))
  it.each([
    [real, 'taken'],
    [{ code: 'P0001', message: 'client_ids_import_stale' }, 'stale'],
    [{ code: '40P01', message: 'deadlock detected' }, 'busy'],
    [{ code: '40001', message: 'could not serialize' }, 'busy'],
    [{ code: '42501', message: 'new row violates row-level security policy' }, 'denied'],
    [{ code: '22023', message: 'client_ids_import_invalid' }, 'invalid'],
    [{ code: '57014', message: 'timeout' }, 'unknown'],
  ] as const)('%j -> %s', (e, kind) => expect(importRpcErrorKind(e)).toBe(kind))
})
