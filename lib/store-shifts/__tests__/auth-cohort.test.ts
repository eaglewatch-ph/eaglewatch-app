import { describe, it, expect } from 'vitest'
import type { IdofEntry } from '@/types/master-lists'
import { selectAuthCohort } from '../auth-cohort'

const TODAY = '2026-10-06'
const det = (id: string, status: string, start: string | null, end: string | null) => ({ id, status, start_date: start, end_date: end })
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
const perm = (count: number, start: string): IdofEntry => ({
  request_type: 'increase', post_type: 'permanent', start_date: start, end_date: null, hours_per_day: 12,
  ...Object.fromEntries(DAYS.map((d) => [`${d}_ds_count`, count])),
  ...Object.fromEntries(DAYS.map((d) => [`${d}_ns_count`, 0])),
}) as unknown as IdofEntry
const permNs = (count: number, start: string): IdofEntry => ({
  request_type: 'increase', post_type: 'permanent', start_date: start, end_date: null, hours_per_day: 12,
  ...Object.fromEntries(DAYS.map((d) => [`${d}_ds_count`, 0])),
  ...Object.fromEntries(DAYS.map((d) => [`${d}_ns_count`, count])),
}) as unknown as IdofEntry
const ids = (c: { stores: { id: string }[] }) => c.stores.map((s) => s.id)

describe('selectAuthCohort', () => {
  it('today = today’s non-terminated stores, regardless of dates', () => {
    const c = selectAuthCohort([det('a', 'operational', null, null), det('t', 'terminated', null, '2026-10-06')], TODAY, TODAY, new Map())
    expect(ids(c)).toEqual(['a'])
    expect(c.undatedClosed).toBe(0)
  })
  it('terminated today: out of today, in yesterday', () => {
    const dets = [det('t', 'terminated', null, TODAY)]
    expect(ids(selectAuthCohort(dets, TODAY, TODAY, new Map()))).toEqual([])
    const y = selectAuthCohort(dets, '2026-10-05', TODAY, new Map())
    expect(ids(y)).toEqual(['t'])
    expect(y.closedOnById.get('t')).toBe(TODAY)
  })
  it('end_date is inclusive (last day served)', () => {
    const dets = [det('t', 'terminated', null, '2026-09-14')]
    expect(ids(selectAuthCohort(dets, '2026-09-14', TODAY, new Map()))).toEqual(['t'])
    expect(ids(selectAuthCohort(dets, '2026-09-15', TODAY, new Map()))).toEqual([])
  })
  it('start_date after the date excludes; on/before includes', () => {
    const dets = [det('n', 'single_post', '2026-09-10', null)]
    expect(ids(selectAuthCohort(dets, '2026-09-09', TODAY, new Map()))).toEqual([])
    expect(ids(selectAuthCohort(dets, '2026-09-10', TODAY, new Map()))).toEqual(['n'])
  })
  it('a non-terminated store with a lapsed end_date is out on later past dates', () => {
    const dets = [det('x', 'operational', null, '2026-09-01')]
    expect(ids(selectAuthCohort(dets, '2026-09-02', TODAY, new Map()))).toEqual([])
  })
  it('terminated without end_date: excluded; counted only when authorized on the date', () => {
    const dets = [det('u1', 'terminated', null, null), det('u2', 'terminated', null, null)]
    const idofs = new Map([['u1', [perm(1, '2026-01-01')]], ['u2', [perm(1, '2026-10-01')]]])
    const c = selectAuthCohort(dets, '2026-09-01', TODAY, idofs)
    expect(ids(c)).toEqual([])
    expect(c.undatedClosed).toBe(1)
  })

  it('undated terminated store authorized only at night still counts as undatedClosed', () => {
    const c = selectAuthCohort([det('n', 'terminated', null, null)], '2026-09-01', TODAY, new Map([['n', [permNs(1, '2026-01-01')]]]))
    expect(ids(c)).toEqual([])
    expect(c.undatedClosed).toBe(1)
  })
  it('today keeps an operational store whose end_date already lapsed (status decides today)', () => {
    const c = selectAuthCohort([det('x', 'operational', null, '2026-09-01')], TODAY, TODAY, new Map())
    expect(ids(c)).toEqual(['x'])
  })
  it('a non-terminated store with a future end_date has no closedOn on a past date', () => {
    const c = selectAuthCohort([det('y', 'operational', null, '2026-12-31')], '2026-09-01', TODAY, new Map())
    expect(ids(c)).toEqual(['y'])
    expect(c.closedOnById.has('y')).toBe(false)
    expect(c.closedOnById.size).toBe(0)
  })

  describe("closed periods (reopened stores)", () => {
    const closures = new Map([["r", [{ closed_from: "2026-09-02", closed_to: "2026-09-30" }]]])
    const reopened = [det("r", "operational", null, null)]
    // The footnote counts only stores the ledger authorized on the date, so the store carries a permanent post.
    const authR = new Map([["r", [perm(1, "2026-01-01")]]])
    it("is in before the closure, out on both edges, in after it", () => {
      expect(ids(selectAuthCohort(reopened, "2026-09-01", TODAY, authR, closures))).toEqual(["r"])
      for (const day of ["2026-09-02", "2026-09-15", "2026-09-30"]) {
        const c = selectAuthCohort(reopened, day, TODAY, authR, closures)
        expect(ids(c)).toEqual([])
        expect(c.closedPeriod).toBe(1)
      }
      const after = selectAuthCohort(reopened, "2026-10-01", TODAY, authR, closures)
      expect(ids(after)).toEqual(["r"])
      expect(after.closedPeriod).toBe(0)
    })
    it("the today path ignores closures", () => {
      const c = selectAuthCohort(reopened, TODAY, TODAY, new Map(), new Map([["r", [{ closed_from: "2026-09-02", closed_to: "2026-12-31" }]]]))
      expect(ids(c)).toEqual(["r"])
      expect(c.closedPeriod).toBe(0)
    })
    it("a closed store the ledger did NOT authorize on the date is left out but not counted; one authorized is counted", () => {
      const noAuth = selectAuthCohort(reopened, "2026-09-15", TODAY, new Map(), closures)
      expect(ids(noAuth)).toEqual([])
      expect(noAuth.closedPeriod).toBe(0)
      // an IDOF line that starts AFTER the date authorizes nothing on it either
      const lateAuth = selectAuthCohort(reopened, "2026-09-15", TODAY, new Map([["r", [perm(1, "2026-09-20")]]]), closures)
      expect(ids(lateAuth)).toEqual([])
      expect(lateAuth.closedPeriod).toBe(0)
      const withAuth = selectAuthCohort(reopened, "2026-09-15", TODAY, authR, closures)
      expect(ids(withAuth)).toEqual([])
      expect(withAuth.closedPeriod).toBe(1)
      // two stores in one call: only the authorized one is counted
      const both = selectAuthCohort([...reopened, det("q", "operational", null, null)], "2026-09-15", TODAY, authR,
        new Map([...closures, ["q", [{ closed_from: "2026-09-02", closed_to: "2026-09-30" }]]]))
      expect(ids(both)).toEqual([])
      expect(both.closedPeriod).toBe(1)
    })
    it("closedPeriod counts a night-only authorized store closed on that date", () => {
      const c = selectAuthCohort(reopened, "2026-09-15", TODAY, new Map([["r", [permNs(1, "2026-01-01")]]]), closures)
      expect(ids(c)).toEqual([])
      expect(c.closedPeriod).toBe(1)
    })
    it("no closures argument leaves closedPeriod at 0", () => {
      expect(selectAuthCohort(reopened, "2026-09-10", TODAY, new Map()).closedPeriod).toBe(0)
    })
    it("a terminated store with a closure AND an end_date is counted once, under closedPeriod only inside the closure", () => {
      const dets = [det("r", "terminated", null, "2026-09-20")]
      const inside = selectAuthCohort(dets, "2026-09-10", TODAY, authR, closures)
      expect(ids(inside)).toEqual([])
      expect(inside.closedPeriod).toBe(1)
      expect(inside.undatedClosed).toBe(0)
      // after the closure but past the end_date: the end_date clip applies, nothing counted
      const clipped = selectAuthCohort(dets, "2026-10-02", TODAY, new Map(), closures)
      expect(ids(clipped)).toEqual([])
      expect(clipped.closedPeriod).toBe(0)
      // before the closure and within the end_date: still included as closed-since
      const before = selectAuthCohort(dets, "2026-09-01", TODAY, new Map(), closures)
      expect(ids(before)).toEqual(["r"])
      expect(before.closedOnById.get("r")).toBe("2026-09-20")
      expect(before.closedPeriod).toBe(0)
    })
    it("counts each store once even with several overlapping closures", () => {
      const many = new Map([["r", [
        { closed_from: "2026-09-02", closed_to: "2026-09-30" },
        { closed_from: "2026-09-10", closed_to: "2026-09-12" },
      ]]])
      expect(selectAuthCohort(reopened, "2026-09-11", TODAY, authR, many).closedPeriod).toBe(1)
    })
  })
})
