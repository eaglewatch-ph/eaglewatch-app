// The Beyond 12 hours text-message template, exactly as the Guard Guide shows it (topic `sup-beyond-12`). Moved here from
// lib/guard-guide/guard-guide.ts so the guide and the app's text builder (text.ts) share ONE copy; text.test.ts fails if the
// builder's labels drift from these lines. Pure data, client-safe.

/** The blank template. `[Report: INITIAL|FINAL]`-style placeholders are filled by the guide's template engine. */
export const BEYOND_12_TEMPLATE_BODY: readonly string[] = [
  'BEYOND 12 HOURS REPORT ([Report: INITIAL|FINAL])',
  'A. Incident',
  'What: Beyond 12 hours',
  'Who: [Extending guard]',
  'Where: [Detachment]',
  'When: [Date]',
  'Why: [Reason]',
  'B. Recalled Guard',
  "Recalled Guard's Name:",
  'Time Recalled by Supervisor:',
  'Time In:',
  'No. of Hours Duty:',
  'Eligible for Hazard Pay: [Hazard pay: Yes|No]',
  'C. Extending (Outgoing) Guard',
  'Shift: [Shift: Day shift|Night shift]',
  'Post Assigned:',
  'End Time of Regular Duty:',
  'Time Out:',
  'Time Extended:',
  'Reported by:',
]

/** The guide's worked example (a night shift across midnight). */
export const BEYOND_12_TEMPLATE_EXAMPLE: readonly string[] = [
  'BEYOND 12 HOURS REPORT (FINAL)',
  'A. Incident',
  'What: Beyond 12 hours',
  'Who: SG Mendoza, Paolo',
  'Where:',
  'When:',
  'Why: AWOL of SG Cruz, Ramon',
  'B. Recalled Guard',
  "Recalled Guard's Name: SG Garcia, Leo",
  'Time Recalled by Supervisor: 0716H',
  'Time In: 0734H',
  'No. of Hours Duty: 11 hrs 26 min',
  'Eligible for Hazard Pay: Yes',
  'C. Extending (Outgoing) Guard',
  'Shift: Night shift',
  'Post Assigned: EDSA Peri. Roving (Sierra-3)',
  'End Time of Regular Duty: 0700H',
  'Time Out: 0734H',
  'Time Extended: 34 min',
  'Reported by:',
]

/** The Unmanned Post report (same shape and tone; the guide has no separate topic for it). */
export const UNMANNED_TEMPLATE_LINES: readonly string[] = [
  'UNMANNED POST REPORT ([Report: INITIAL|FINAL])',
  'What: Unmanned post',
  'Who: [Absent guard]',
  'Where: [Detachment]',
  'When: [Date]',
  'Why: [Reason]',
  'Post:',
  'Unmanned From:',
  'Covering Guard:',
  'Covered At:',
  'Hours Unmanned:',
  'Reported by:',
]
