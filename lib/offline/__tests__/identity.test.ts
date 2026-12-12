import 'fake-indexeddb/auto'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { _resetOfflineDBForTests, idbClear, openOfflineDB } from '../idb'
import type { LocalSession } from '../local-session'

const session = vi.hoisted(() => ({ current: { kind: 'user', id: 'u1' } as LocalSession }))
vi.mock('../local-session', () => ({ localSessionUser: () => session.current }))

import {
  toCachedIdentity,
  getCachedIdentity,
  getAdmittedIdentity,
  putCachedIdentity,
  readPrescribedMap,
  type CachedIdentity,
} from '../identity'

beforeEach(async () => {
  _resetOfflineDBForTests()
  await openOfflineDB()
  await idbClear('meta')
  session.current = { kind: 'user', id: 'u1' }
})

describe('toCachedIdentity', () => {
  it('maps a guard employee row + roles into a CachedIdentity', () => {
    const out = toCachedIdentity({
      userId: 'u1',
      roles: ['guard'],
      employee: {
        id: 'e1',
        employee_type: 'guard',
        detachment_id: 'd1',
        shift: 'DS',
        guard_code: 'G-100',
        full_name: 'Juan Dela Cruz',
        detachment_name: 'Store 149',
      },
      prescribedHours: null,
    })
    expect(out).toMatchObject({
      userId: 'u1',
      roles: ['guard'],
      employeeId: 'e1',
      employeeType: 'guard',
      detachmentId: 'd1',
      detachmentName: 'Store 149',
      shift: 'DS',
      guardCode: 'G-100',
      fullName: 'Juan Dela Cruz',
      prescribedHours: null,
    })
    expect(typeof out.seededAt).toBe('number')
  })

  it('handles a user with no employee record (nulls, not throws)', () => {
    const out = toCachedIdentity({ userId: 'u2', roles: [], employee: null, prescribedHours: null })
    expect(out).toMatchObject({
      userId: 'u2',
      employeeId: null,
      employeeType: null,
      detachmentId: null,
      detachmentName: null,
    })
  })

  it('maps a supervisor assigned-detachment list through unchanged', () => {
    const out = toCachedIdentity({
      userId: 'u2',
      roles: ['supervisor'],
      employee: {
        id: 'e2',
        employee_type: 'sa',
        detachment_id: null,
        shift: null,
        guard_code: null,
        full_name: 'Supervisor Sara',
        detachment_name: null,
      },
      prescribedHours: null,
      assignedDetachments: [
        { id: 'd1', name: 'Store 149' },
        { id: 'd2', name: 'Ayala Center' },
      ],
    })
    expect(out.assignedDetachments).toEqual([
      { id: 'd1', name: 'Store 149' },
      { id: 'd2', name: 'Ayala Center' },
    ])
    expect(out.roles).toEqual(['supervisor'])
  })

  it('defaults assignedDetachments to null when omitted', () => {
    const out = toCachedIdentity({
      userId: 'u3',
      roles: ['guard'],
      employee: null,
      prescribedHours: null,
    })
    expect(out.assignedDetachments).toBeNull()
  })

  it('passes whereToReport through when provided', () => {
    const wtr = {
      address: '123 Main St, Makati',
      mapHref: 'https://www.google.com/maps/search/?api=1&query=14.5,121.0',
      supervisorName: 'Jose Santos',
      supervisorPhone: '09171234567',
      detachmentPhone: '02-8888-0000',
    }
    const out = toCachedIdentity({
      userId: 'u4',
      roles: ['guard'],
      employee: {
        id: 'e4',
        employee_type: 'guard',
        detachment_id: 'd4',
        shift: 'NS',
        guard_code: 'G-200',
        full_name: 'Pedro Reyes',
        detachment_name: 'Glorietta',
      },
      prescribedHours: { 'det-1': { prescribed_ds: 12, prescribed_ns: null } },
      whereToReport: wtr,
      dutyStreak: 7,
    })
    expect(out.whereToReport).toEqual(wtr)
    expect(out.dutyStreak).toBe(7)
    expect(out.prescribedHours).toEqual({ 'det-1': { prescribed_ds: 12, prescribed_ns: null } })
  })

  it('defaults whereToReport and dutyStreak to null when absent', () => {
    const out = toCachedIdentity({
      userId: 'u5',
      roles: ['guard'],
      employee: null,
      prescribedHours: null,
    })
    expect(out.whereToReport).toBeNull()
    expect(out.dutyStreak).toBeNull()
  })
})

describe('toCachedIdentity — arrivalAvailable', () => {
  const base = { userId: 'u1', roles: ['guard'], employee: null, prescribedHours: null }
  it('keeps true and false', () => {
    expect(toCachedIdentity({ ...base, arrivalAvailable: true }).arrivalAvailable).toBe(true)
    expect(toCachedIdentity({ ...base, arrivalAvailable: false }).arrivalAvailable).toBe(false)
  })
  it('defaults a missing value to false (an identity cached by the previous build has no field)', () => {
    expect(toCachedIdentity(base).arrivalAvailable).toBe(false)
  })
  it.each([['true'], [1], [null], [{}]])('treats the non-boolean %j as false', (v) => {
    expect(toCachedIdentity({ ...base, arrivalAvailable: v as unknown as boolean }).arrivalAvailable).toBe(false)
  })
})

describe('getCachedIdentity / putCachedIdentity round-trip', () => {
  it('returns null before anything is written', async () => {
    expect(await getCachedIdentity()).toBeNull()
  })

  it('persists and reads back the identity record', async () => {
    const identity: CachedIdentity = {
      userId: 'u1', employeeId: 'e1', employeeType: 'guard',
      fullName: 'Juan', guardCode: 'G-100', detachmentId: 'd1',
      detachmentName: 'Store 149', shift: 'DS', roles: ['guard'],
      prescribedHours: null, assignedDetachments: null, seededAt: 123,
    }
    await putCachedIdentity(identity)
    expect(await getCachedIdentity()).toEqual(identity)
  })
})

describe('readPrescribedMap', () => {
  it('discards a pre-2026-07-28 scalar cache', () => {
    expect(readPrescribedMap(12 as unknown as null)).toBeNull()
    expect(readPrescribedMap(null)).toBeNull()
    expect(readPrescribedMap({ d: { prescribed_ds: 8, prescribed_ns: null } }))
      .toEqual({ d: { prescribed_ds: 8, prescribed_ns: null } })
  })
})

describe('getAdmittedIdentity', () => {
  const identityFor = (userId: string): CachedIdentity => ({
    userId, employeeId: 'e1', employeeType: 'guard', fullName: 'Juan', guardCode: 'G-100',
    detachmentId: 'd1', detachmentName: 'Store 149', shift: 'DS', roles: ['guard'],
    prescribedHours: null, assignedDetachments: null, seededAt: 1,
  })

  it('returns the record when the cookie names the stamped user', async () => {
    await putCachedIdentity(identityFor('A'))
    session.current = { kind: 'user', id: 'A' }
    expect((await getAdmittedIdentity())?.userId).toBe('A')
  })

  it('returns null for A\'s record under B, unknown and signed-out', async () => {
    await putCachedIdentity(identityFor('A'))
    for (const s of [{ kind: 'user', id: 'B' }, { kind: 'unknown' }, { kind: 'signed-out' }] as LocalSession[]) {
      session.current = s
      expect(await getAdmittedIdentity()).toBeNull()
    }
  })

  it('returns null when nothing is cached', async () => {
    expect(await getAdmittedIdentity()).toBeNull()
  })

  it('registers identity as an offline resource', async () => {
    const { registeredOfflineResources } = await import('../ordered-seed')
    expect(registeredOfflineResources()).toContain('identity')
  })
})
