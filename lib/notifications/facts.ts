// lib/notifications/facts.ts
export type CoverageFacts = {
  onDayOff?: number; dayOffAllowed?: number; unmannedPosts?: number;
  mdbddoRequired?: number; mdbddoPresent?: number;
}
export type NotificationFacts = {
  detachmentId?: string; detachmentName?: string;
  supervisorName?: string;
  guardName?: string; guardCode?: string; guardId?: string;
  dateStart?: string; dateEnd?: string; lengthDays?: number;
  priorStatus?: string;                 // "from Sick Leave" / "came from AWOL"
  originDetachment?: string; destinationDetachment?: string; effectiveDate?: string;
  offense?: string; iasCaseNo?: string;
  relieverName?: string; relieverHomeDetachment?: string;
  reason?: string; tally?: { agree: number; disagree: number; pending: number };
  coverage?: CoverageFacts;
}

/** Pure: build the `payload.facts` object, dropping undefined/null keys so the
 *  renderer only shows what's present. Falsy-but-defined values (0, '') are kept.
 *  Merge the returned object into the existing payload. */
export function factsToPayload(facts: NotificationFacts): { facts: NotificationFacts } {
  const clean: NotificationFacts = {}
  for (const [k, v] of Object.entries(facts)) {
    if (v === undefined || v === null) continue
    if (k === 'coverage' && v && typeof v === 'object') {
      const c: CoverageFacts = {}
      for (const [ck, cv] of Object.entries(v)) {
        if (cv !== undefined && cv !== null) (c as Record<string, unknown>)[ck] = cv
      }
      if (Object.keys(c).length) clean.coverage = c
      continue
    }
    ;(clean as Record<string, unknown>)[k] = v
  }
  return { facts: clean }
}
