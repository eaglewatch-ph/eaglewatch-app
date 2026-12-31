/**
 * @vitest-environment jsdom
 */
// Why a save failed, and what the guard is told about it.
//
// The bug this locks down: a plain boolean write result is false both when the phone is out of
// space AND when the origin has site data blocked, so enqueue() attributed every
// failure to quota. On a blocked origin that is advice the guard cannot act on.
// enqueue maps the write's own outcome (idbPutChecked) and never probes the database afterwards (#1962).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'

// vi.hoisted: vi.mock's factory is lifted above these declarations otherwise.
const { idbPutChecked } = vi.hoisted(() => ({
  idbPutChecked: vi.fn(),
}))

vi.mock('@/lib/offline/idb', () => ({
  idbPutChecked,
  idbGet: vi.fn(),
  idbGetAll: vi.fn(async () => []),
  idbDelete: vi.fn(),
}))

import { mockLocalUser } from './helpers/local-user'
vi.mock('@/lib/offline/local-session', async () => (await import('./helpers/local-user')).localSessionModule())
import { SignedOutError } from '@/lib/offline/signed-out-error'
import { ACCESSIBILITY_DUE_BODY } from '@/lib/auth/account-gate'
import { enqueue, OfflineQueueError, _resetQueueRetryStreakForTests } from '@/lib/offline/queue'
import {
  offlineSaveErrorMessage,
  QUEUE_FULL_MESSAGE,
  QUEUE_UNAVAILABLE_MESSAGE,
  QUEUE_RETRY_MESSAGE,
  QUEUE_STUCK_MESSAGE,
  NOT_SIGNED_IN_AS_OWNER_MESSAGE,
  SIGNED_OUT_MESSAGE,
  SUBMIT_FAILED_MESSAGE,
} from '@/lib/offline/offline-save-error'

const item = {
  id: 'i1',
  formId: 'guard-uir',
  userId: 'u1',
  clientSubmissionId: 'cs1',
  kind: 'formdata' as const,
  payload: [['a', 'b']] as Array<[string, string]>,
  doneUrls: [],
  pendingPhotos: [],
  label: 'UIR — Theft',
}

beforeEach(() => {
  mockLocalUser('u1')
  idbPutChecked.mockReset()
  _resetQueueRetryStreakForTests()
})
afterEach(() => vi.restoreAllMocks())

describe('enqueue separates "no database" from "no space"', () => {
  it('throws QUEUE_UNAVAILABLE when the write had no database to go to (site data blocked)', async () => {
    idbPutChecked.mockResolvedValue({ status: 'unavailable', hadConnection: false })

    const err = await enqueue(item).catch((e) => e)

    expect(err).toBeInstanceOf(OfflineQueueError)
    expect(err.reason).toBe('QUEUE_UNAVAILABLE')
    expect(idbPutChecked).toHaveBeenCalledOnce()
  })

  it('throws QUEUE_FULL when the DB opened and the write still failed (quota)', async () => {
    idbPutChecked.mockResolvedValue({ status: 'failed', reason: 'quota' })

    const err = await enqueue(item).catch((e) => e)

    expect(err).toBeInstanceOf(OfflineQueueError)
    expect(err.reason).toBe('QUEUE_FULL')
    expect(idbPutChecked).toHaveBeenCalledOnce()
  })

  it('throws QUEUE_FULL for a write that failed for any other reason on a live database (an abort)', async () => {
    idbPutChecked.mockResolvedValue({ status: 'failed', reason: 'other' })
    expect(((await enqueue(item).catch((e) => e)) as OfflineQueueError).reason).toBe('QUEUE_FULL')
  })

  it('throws QUEUE_RETRY when a database had been open in this tab and the reopen finds none (a second tap can save)', async () => {
    // The write finds the connection dead, forgets it and its single reopen yields null. Site data is not blocked
    // (a database was open a moment ago), so "allow site data" would be wrong advice.
    idbPutChecked.mockResolvedValue({ status: 'unavailable', hadConnection: true })

    const err = await enqueue(item).catch((e) => e)

    expect(err).toBeInstanceOf(OfflineQueueError)
    expect(err.reason).toBe('QUEUE_RETRY')
    expect(idbPutChecked).toHaveBeenCalledOnce()
  })

  it('throws QUEUE_RETRY, not QUEUE_FULL, when the connection stayed dead through the one reopen (the write never started)', async () => {
    idbPutChecked.mockResolvedValue({ status: 'failed', reason: 'connection' })
    expect(((await enqueue(item).catch((e) => e)) as OfflineQueueError).reason).toBe('QUEUE_RETRY')
  })

  it('resolves when the write committed', async () => {
    idbPutChecked.mockResolvedValue({ status: 'committed' })
    await expect(enqueue(item)).resolves.toBeUndefined()
  })
})

describe('offlineSaveErrorMessage', () => {
  it('tells a signed-out send the report was not sent and is still on the form (#2034)', () => {
    const msg = offlineSaveErrorMessage(new SignedOutError())
    expect(msg).toBe(SIGNED_OUT_MESSAGE)
    expect(msg).toBe('You are signed out, so this report was not sent. Your report is still here: keep this page open, sign in again in a new tab, then come back and send it.')
    expect(offlineSaveErrorMessage(new SignedOutError(), 'Custom.')).toBe(msg)
  })

  it('tells a send refused because of the account why, not "something went wrong" (#716)', () => {
    expect(offlineSaveErrorMessage(new Error(ACCESSIBILITY_DUE_BODY), 'Custom.'))
      .toBe('Your accessibility report is due. File it first, then try again.')
  })

  it('tells a blocked origin to change the browser setting, not to free space', () => {
    const msg = offlineSaveErrorMessage(new OfflineQueueError('QUEUE_UNAVAILABLE'))
    expect(msg).toBe(QUEUE_UNAVAILABLE_MESSAGE)
    expect(msg).toMatch(/site data/i)
    expect(msg).not.toMatch(/space|full/i)
  })

  it('tells a genuinely full phone about space', () => {
    const msg = offlineSaveErrorMessage(new OfflineQueueError('QUEUE_FULL'))
    expect(msg).toBe(QUEUE_FULL_MESSAGE)
    expect(msg).toMatch(/no room|space/i)
  })

  it('tells a transient failure to try again, without blaming site data or space (#1983)', () => {
    const msg = offlineSaveErrorMessage(new OfflineQueueError('QUEUE_RETRY'))
    expect(msg).toBe(QUEUE_RETRY_MESSAGE)
    expect(msg).toBe('Could not save this report on the phone just now. Your report is still here, so try again.')
    expect(msg).not.toMatch(/site data|space|full|browser/i)
    expect(offlineSaveErrorMessage(new OfflineQueueError('QUEUE_RETRY'), 'Custom.')).toBe(msg)
  })

  it('tells a fault that keeps failing to keep the page open and send it with signal, and never to reload (#2022)', () => {
    const msg = offlineSaveErrorMessage(new OfflineQueueError('QUEUE_STUCK'))
    expect(msg).toBe(QUEUE_STUCK_MESSAGE)
    expect(msg).toBe(
      "This phone still can't save the report. Your report is still here: keep this page open and send it when you have signal.",
    )
    // Reloading offline can drop photos that are not in the draft yet.
    expect(msg).not.toMatch(/reload|refresh|reopen|close/i)
    expect(offlineSaveErrorMessage(new OfflineQueueError('QUEUE_STUCK'), 'Custom.')).toBe(msg)
  })

  it('every reason maps to its own message (a shared string would re-create the bug)', () => {
    const reasons = ['QUEUE_UNAVAILABLE', 'QUEUE_RETRY', 'QUEUE_STUCK', 'QUEUE_FULL', 'NOT_SIGNED_IN_AS_OWNER'] as const
    const msgs = reasons.map((r) => offlineSaveErrorMessage(new OfflineQueueError(r)))
    expect(msgs).toEqual([
      QUEUE_UNAVAILABLE_MESSAGE,
      QUEUE_RETRY_MESSAGE,
      QUEUE_STUCK_MESSAGE,
      QUEUE_FULL_MESSAGE,
      NOT_SIGNED_IN_AS_OWNER_MESSAGE,
    ])
    expect(new Set(msgs).size).toBe(reasons.length)
  })

  it('maps NOT_SIGNED_IN_AS_OWNER to the different-account sentence, distinct from the other two', () => {
    const msg = offlineSaveErrorMessage(new OfflineQueueError('NOT_SIGNED_IN_AS_OWNER'))
    expect(msg).toBe(NOT_SIGNED_IN_AS_OWNER_MESSAGE)
    expect(msg).toBe(
      'This report belongs to a different account than the one signed in on this phone, so it was not saved. ' +
        'Connect to the internet, sign in again and re-open the form.',
    )
    expect(msg).not.toBe(QUEUE_FULL_MESSAGE)
    expect(msg).not.toBe(QUEUE_UNAVAILABLE_MESSAGE)
    expect(offlineSaveErrorMessage(new OfflineQueueError('NOT_SIGNED_IN_AS_OWNER'), 'Custom.')).toBe(msg)
  })

  it('leaves any other failure on the generic text', () => {
    expect(offlineSaveErrorMessage(new Error('boom'))).toBe(SUBMIT_FAILED_MESSAGE)
    expect(offlineSaveErrorMessage(undefined)).toBe(SUBMIT_FAILED_MESSAGE)
  })

  it('honours a form-specific fallback for non-queue failures only', () => {
    expect(offlineSaveErrorMessage(new Error('boom'), 'Custom.')).toBe('Custom.')
    expect(offlineSaveErrorMessage(new OfflineQueueError('QUEUE_FULL'), 'Custom.')).toBe(QUEUE_FULL_MESSAGE)
  })
})

describe('every offline-capable form routes its catch through the helper', () => {
  // Without this, a form added later silently reverts to "Something went wrong.
  // Please try again." for both causes — the exact state this change fixed.
  const REPO = resolve(__dirname, '../../..')
  const read = (rel: string) => readFileSync(resolve(REPO, rel), 'utf8')

  const FORMS = [
    'app/dashboard/supervisors-portal/daily-reports/augmentation/new/AugmentationForm.tsx',
    'app/dashboard/reports/securityassistant/mcdonalds/inspection/new/SAInspectionSPForm.tsx',
    'app/dashboard/reports/securityassistant/planet-sports/inspection/det/new/SAInspectionDetForm.tsx',
    'app/dashboard/reports/securityassistant/planet-sports/inspection/new/SAInspectionSPForm.tsx',
    'app/dashboard/reports/securityassistant/inspection/det/new/SAInspectionDetForm.tsx',
    'app/dashboard/reports/securityassistant/inspection/other/new/OtherActivityForm.tsx',
    'app/dashboard/reports/securityassistant/soundoff/new/NewSASoundoffForm.tsx',
    'app/dashboard/reports/securityassistant/critical-incident/new/SACriticalIncidentForm.tsx',
    'components/beyond-12/Beyond12Form.tsx',
    'app/dashboard/reports/guard/uir/new/GuardUirNewForm.tsx',
    'app/dashboard/reports/guard/soundoff/new/NewGuardSoundoffForm.tsx',
    'app/dashboard/reports/guard/arrival/ConfirmArrivalForm.tsx',
  ]

  it('the list still matches the tree (a new form must be added here)', () => {
    // Anti-blindness: checking only the files already in FORMS would pass
    // forever while a 13th form went uncovered, so SCAN the tree and compare
    // sets. Adding a form without adding it here reds this test.
    const walk = (dir: string): string[] =>
      readdirSync(resolve(REPO, dir), { withFileTypes: true }).flatMap((e) =>
        e.name === 'node_modules' ? []
          : e.isDirectory() ? walk(`${dir}/${e.name}`)
          : e.name.endsWith('.tsx') ? [`${dir}/${e.name}`]
          : [],
      )
    // app/ plus the shared Beyond 12 form (it lives in components/ because two pages use it).
    const actual = [...walk('app'), ...walk('components/beyond-12')]
      .filter((f) => /\bsubmitWithOfflineFallback\(/.test(read(f)))
      .sort()
    expect(actual).toEqual([...FORMS].sort())
  })

  for (const f of FORMS) {
    it(`${f.split('/').pop()} surfaces the cause`, () => {
      const src = read(f)
      expect(src).toContain("from '@/lib/offline/offline-save-error'")
      expect(src).toMatch(/offlineSaveErrorMessage\(err2?\b/)
    })
  }
})
