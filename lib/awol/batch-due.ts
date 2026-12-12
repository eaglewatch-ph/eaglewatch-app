import { mondayOfWeekPHT } from '@/lib/datetime/pht'

/** Returns the ISO date string for the Monday of the week containing `date` (PHT noon anchor). */
export function getMondayOfWeek(date: string): string {
  return mondayOfWeekPHT(date)
}

export type DueCaseInput = {
  id: string
  employeeId: string
  employeeName: string
  guardCode: string
  contactNumber?: string | null
  detachmentName: string
  address: string
  currentNoticeSequence: number
  lastDutyDate: string | null
  aoControlNo: string | null
  notices?: Array<{ sequence: number; dateSent: string | null }>
}

export type DueItem = {
  caseId: string
  employeeId: string
  employeeName: string
  guardCode: string
  contactNumber: string | null
  detachmentName: string
  address: string
  nextSequence: 1 | 2 | 3 | 4
  priorNoticeDates: string[]
  isFinalNotice: boolean
  missingFields: string[]   // non-empty → can still generate but UI warns
  lastDutyDate: string | null
  aoControlNo: string | null
}

export function computeWhoIsDue(cases: DueCaseInput[], weekOf: string): DueItem[] {
  const result: DueItem[] = []
  for (const c of cases) {
    const seq = c.currentNoticeSequence
    if (seq >= 4) continue

    // Sequence 1-3: only due if last notice was sent at least 7 days ago
    if (seq >= 1) {
      const lastNotice = (c.notices ?? []).find(n => n.sequence === seq)
      if (!lastNotice?.dateSent) continue
      const lastDate = new Date(lastNotice.dateSent + 'T12:00:00Z')
      const weekDate = new Date(weekOf + 'T12:00:00Z')
      const diffDays = (weekDate.getTime() - lastDate.getTime()) / 86_400_000
      if (diffDays < 7) continue
    }

    const nextSeq = (seq + 1) as 1 | 2 | 3 | 4
    const priorNoticeDates = (c.notices ?? [])
      .filter(n => n.dateSent && n.sequence < nextSeq)
      .sort((a, b) => a.sequence - b.sequence)
      .map(n => n.dateSent!)

    const missingFields: string[] = []
    if (!c.aoControlNo) missingFields.push('ao_control_no')
    if (!c.lastDutyDate) missingFields.push('last_duty_date')

    result.push({
      caseId: c.id,
      employeeId: c.employeeId,
      employeeName: c.employeeName,
      guardCode: c.guardCode,
      contactNumber: c.contactNumber ?? null,
      detachmentName: c.detachmentName,
      address: c.address,
      nextSequence: nextSeq,
      priorNoticeDates,
      isFinalNotice: nextSeq === 4,
      missingFields,
      lastDutyDate: c.lastDutyDate,
      aoControlNo: c.aoControlNo,
    })
  }
  return result
}
