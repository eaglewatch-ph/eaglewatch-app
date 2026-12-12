// Shared "email accepted, in-app not written" retry contract (#2235) for the cron routes that advance a cursor only after delivery.
// Each route's own test file keeps its vi.mock() setup (it must be hoisted per file) and calls defineInAppRetryContract() with the
// route's real run() and a way to arrange "the set to report is exactly these ids". The notifier is the mocked notifyAdmins: the contract
// asserts what the ROUTE does with the result (marker, restrictChannels, cursor), not what the notifier does.
import { describe, it, expect, vi, type Mock } from 'vitest'
import { parseEmailedMarker } from '../emailed-notice'
import type { fakeAppSettings } from './fake-app-settings'

export type RetryContractOpts = {
  name: string
  cursorKey: string
  getSettings: () => ReturnType<typeof fakeAppSettings>
  notify: Mock
  /** Arrange the world so the next run reports exactly these ids (an empty list = nothing to report). */
  setIds: (ids: string[]) => void
  /** One cron run. Must REJECT when the run fails (a thrown error or a 5xx). */
  run: () => Promise<unknown>
  /** The cursor value a successful run that reported `ids` stores. */
  cursorFor: (ids: string[]) => string
  /** The ids the marker records for a send that reported `ids` (default: the same ids). */
  markerIdsFor?: (ids: string[]) => string[]
  /** Set-style notices (a run with a shrunk/grown set) also run the churn cases. */
  setStyle?: boolean
  /** The route writes its cursor only by a forward-only conditional update and never resets the marker (its cursor values never repeat, so an
   *  older generation's marker is ignored): the cursor-write failure case injects a failing update, and "marker cleared" becomes "next occurrence emails". */
  forwardOnlyCursor?: boolean
}

const ok = (over: Record<string, unknown> = {}) => ({ inAppExpected: true, inAppRowId: 'row-1', emailSent: true, ...over })
const inAppMissing = { inAppExpected: true, inAppRowId: null, emailSent: true }

export function defineInAppRetryContract(o: RetryContractOpts): void {
  const marker = () => parseEmailedMarker(o.getSettings().get(`${o.cursorKey}.emailed_occurrence`) ?? null)
  const markerRaw = () => o.getSettings().get(`${o.cursorKey}.emailed_occurrence`)
  const ids = (x: string[]) => (o.markerIdsFor ?? ((v) => v))(x)
  const lastRestrict = () => o.notify.mock.calls[o.notify.mock.calls.length - 1][0].restrictChannels

  describe(`${o.name}: email accepted, in-app not written (#2235)`, () => {
    it('throws, leaves the cursor unchanged and records the emailed occurrence', async () => {
      const before = o.getSettings().get(o.cursorKey)
      o.setIds(['G1'])
      o.notify.mockResolvedValue(inAppMissing)
      await expect(o.run()).rejects.toBeDefined()
      expect(o.getSettings().get(o.cursorKey)).toBe(before)
      expect(marker()?.ids).toEqual(ids(['G1']).sort())
    })

    it('the next run of the same occurrence delivers in-app only (no second email), advances the cursor and clears the marker', async () => {
      o.setIds(['G1'])
      o.notify.mockResolvedValueOnce(inAppMissing)
      await expect(o.run()).rejects.toBeDefined()
      o.notify.mockResolvedValue(ok({ emailSent: false }))
      await o.run()
      expect(o.notify).toHaveBeenCalledTimes(2)
      expect(lastRestrict()).toEqual(['in_app'])
      expect(o.getSettings().get(o.cursorKey)).toBe(o.cursorFor(['G1']))
      if (o.forwardOnlyCursor) {
        o.setIds(['G1'])
        o.notify.mockResolvedValue(ok())
        await o.run()
        expect(lastRestrict()).toBeUndefined()
      } else {
        expect(markerRaw()).toBe('')
      }
    })

    it('a throw before any email was accepted leaves no marker, so the retry emails again', async () => {
      o.setIds(['G1'])
      o.notify.mockRejectedValueOnce(new Error('boom'))
      await expect(o.run()).rejects.toBeDefined()
      expect(markerRaw()).toBeUndefined()
      o.notify.mockResolvedValue(ok())
      await o.run()
      expect(lastRestrict()).toBeUndefined()
    })

    it('an unaccepted email (emailSent false) records nothing', async () => {
      o.setIds(['G1'])
      o.notify.mockResolvedValue({ inAppExpected: true, inAppRowId: null, emailSent: false })
      await expect(o.run()).rejects.toBeDefined()
      expect(markerRaw()).toBeUndefined()
    })

    it('an unreadable marker fails open: the retry emails again (duplicate direction, never a lost notice)', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      o.setIds(['G1'])
      o.notify.mockResolvedValueOnce(inAppMissing)
      await expect(o.run()).rejects.toBeDefined()
      o.getSettings().failReadWhen = (k) => k.endsWith('.emailed_occurrence')
      o.notify.mockResolvedValue(ok())
      await o.run()
      expect(lastRestrict()).toBeUndefined()
    })

    it('the combined cursor+marker upsert failing throws and leaves both rows untouched; the next run is still in-app only', async () => {
      o.setIds(['G1'])
      o.notify.mockResolvedValue(ok())
      const s = o.getSettings()
      const before = s.get(o.cursorKey)
      if (o.forwardOnlyCursor) s.failUpdate = true
      else s.failUpsert = (rows) => rows.length === 2
      await expect(o.run()).rejects.toThrow(/app_settings cursor upsert failed \(code 57014\)/)
      expect(s.get(o.cursorKey)).toBe(before)
      expect(marker()?.ids).toEqual(ids(['G1']).sort())
      s.failUpsert = () => false
      s.failUpdate = false
      o.notify.mockResolvedValue(ok({ emailSent: false }))
      await o.run()
      expect(lastRestrict()).toEqual(['in_app'])
      expect(s.get(o.cursorKey)).toBe(o.cursorFor(['G1']))
    })

    it('email-only registry channels with a marker: the restricted send is a no-op and the cursor advances', async () => {
      o.setIds(['G1'])
      o.notify.mockResolvedValueOnce(inAppMissing)
      await expect(o.run()).rejects.toBeDefined()
      o.notify.mockResolvedValue({ inAppExpected: false, inAppRowId: null, emailSent: false })
      await o.run()
      expect(o.getSettings().get(o.cursorKey)).toBe(o.cursorFor(['G1']))
    })

    it('recurrence {G} -> none -> {G} is a NEW occurrence and emails again, even after an earlier failed run', async () => {
      o.setIds(['G1'])
      o.notify.mockResolvedValueOnce(inAppMissing)
      await expect(o.run()).rejects.toBeDefined()
      o.notify.mockResolvedValue(ok({ emailSent: false }))
      await o.run() // retry completes: cursor G, marker reset
      o.setIds([])
      await o.run() // quiet run: cursor goes back to its earlier value
      o.setIds(['G1'])
      o.notify.mockClear()
      o.notify.mockResolvedValue(ok())
      await o.run()
      expect(o.notify).toHaveBeenCalledTimes(1)
      expect(lastRestrict()).toBeUndefined()
    })

    if (o.setStyle) {
      it('a set that shrank between attempts is still the same occurrence (in-app only)', async () => {
        o.setIds(['G1', 'G2'])
        o.notify.mockResolvedValueOnce(inAppMissing)
        await expect(o.run()).rejects.toBeDefined()
        o.setIds(['G1'])
        o.notify.mockResolvedValue(ok({ emailSent: false }))
        await o.run()
        expect(lastRestrict()).toEqual(['in_app'])
      })

      it('a genuinely new id between attempts sends in full and the marker grows to the union', async () => {
        o.setIds(['G1'])
        o.notify.mockResolvedValueOnce(inAppMissing)
        await expect(o.run()).rejects.toBeDefined()
        o.setIds(['G1', 'G2'])
        o.notify.mockResolvedValueOnce(inAppMissing)
        await expect(o.run()).rejects.toBeDefined()
        expect(lastRestrict()).toBeUndefined()
        expect(marker()?.ids).toEqual(ids(['G1', 'G2']).sort())
      })
    }
  })
}
