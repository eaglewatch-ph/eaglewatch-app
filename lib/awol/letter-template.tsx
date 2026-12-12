// lib/awol/letter-template.tsx
// react-pdf AWOL Notice Letter — official Eagle Watch format. Pure component:
// no I/O, no server imports. Wording lives in lib/awol/letter-copy.ts (tested).
//
// Rebuilt 2026-07-02 to match the office's actual letters (AWOLNOTICE 07-06-26):
//   • Times New Roman body (the official letters are serif)
//   • "Dear Sir/Ma'am," salutation
//   • "You rendered your last duty on <date> at <det> <clause> you no longer
//      showed up in this office nor filed any vacation leave or resignation."
//   • 2nd notice onward: "The Eaglewatch Office had already sent the following:"
//      + "1st Letter : <date>" list
//   • "You are hereby instructed to report to this office as soon as possible
//      for your assignment in <det> and claim your assignment order control
//      number: <AO>"
//   • Printed signatories: "Yours truly," (Deployment Officer) + two
//      side-by-side "Noted by:" blocks (Deployment Manager | HR Manager)
//   • NO "within 5 days" paragraph, NO "This is your Nth AWOL Notice" banner.

import { Document, Page, Text, View, Image, StyleSheet } from '@react-pdf/renderer'
import path from 'path'
import {
  bodySentence,
  priorLetterLines,
  reportSentence,
  PRIOR_LETTERS_LEAD,
  type AwolReason,
} from '@/lib/awol/letter-copy'

// Times New Roman is one of the 14 standard PDF fonts built into @react-pdf —
// no Font.register / TTF needed. This matches the official letters (serif).
const BANNER = path.join(process.cwd(), 'public', 'eaglewatch-banner.png')

export type AwolLetterData = {
  date: string                                    // PHT Monday e.g. '2026-07-06' (batch week_of)
  guardName: string                               // canonical full_name, e.g. 'Guya, Puvomi F.'
  address: string                                 // full mailing address
  lastDutyDate: string                            // 'June 16, 2026' (pre-formatted)
  detachmentName: string
  reason: AwolReason
  reasonClause?: string | null                    // free-text connective clause for rare cases
  sequence: 1 | 2 | 3 | 4
  priorLetters: { sequence: number; date: string }[]  // dates already sent (pre-formatted)
  aoControlNo?: string | null
  signatories: {
    deploymentOfficerName: string
    deploymentOfficerTitle: string
    deploymentManagerName: string
    deploymentManagerTitle: string
    hrManagerName: string
    hrManagerTitle: string
  }
}

const s = StyleSheet.create({
  page:      { paddingTop: 28, paddingBottom: 40, paddingHorizontal: 56, fontFamily: 'Times-Roman', fontSize: 12, color: '#111827' },
  banner:    { width: 480, height: 52, alignSelf: 'center', marginBottom: 4 },
  divider:   { borderBottomWidth: 1, borderBottomColor: '#0f172a', marginBottom: 22 },
  date:      { marginBottom: 20 },
  addrBlock: { marginBottom: 18, lineHeight: 1.4 },
  addrName:  { fontFamily: 'Times-Roman', fontWeight: 'bold' },
  salute:    { marginBottom: 12 },
  body:      { lineHeight: 1.5, marginBottom: 12, textAlign: 'justify' },
  priorList: { marginBottom: 12, marginLeft: 24 },
  priorLine: { lineHeight: 1.5 },
  closing:   { marginTop: 18 },
  sigName:   { fontFamily: 'Times-Roman', fontWeight: 'bold' },
  sigTitle:  {},
  sigSpace:  { height: 34 },       // wet-signature space above the typed name
  notedRow:  { flexDirection: 'row', marginTop: 26 },
  notedCol:  { flex: 1, paddingRight: 12 },
})

export function AwolLetterPdf({ data }: { data: AwolLetterData }) {
  const {
    date, guardName, address, lastDutyDate, detachmentName, reason, reasonClause,
    sequence, priorLetters, aoControlNo, signatories,
  } = data

  const dateText = fmtDate(date)
  const priorLines = sequence >= 2 ? priorLetterLines(priorLetters) : []
  const body = bodySentence({ lastDutyDate, detachmentName, reason, reasonClause })
  const report = reportSentence(detachmentName, aoControlNo)

  return (
    <Document>
      <Page size="A4" style={s.page}>
        <Image src={BANNER} style={s.banner} />
        <View style={s.divider} />

        <Text style={s.date}>{dateText}</Text>

        <View style={s.addrBlock}>
          <Text style={s.addrName}>{guardName}</Text>
          <Text>{address}</Text>
        </View>

        <Text style={s.salute}>Dear Sir/Ma&apos;am,</Text>

        <Text style={s.body}>
          {body}
          {priorLines.length > 0 ? ` ${PRIOR_LETTERS_LEAD}` : ''}
        </Text>

        {priorLines.length > 0 && (
          <View style={s.priorList}>
            {priorLines.map((line, i) => (
              <Text key={i} style={s.priorLine}>{line}</Text>
            ))}
          </View>
        )}

        <Text style={s.body}>{report}</Text>

        {/* Signatories — printed names, official layout */}
        <View style={s.closing}>
          <Text>Yours truly,</Text>
          <View style={s.sigSpace} />
          <Text style={s.sigName}>{signatories.deploymentOfficerName || ' '}</Text>
          <Text style={s.sigTitle}>{signatories.deploymentOfficerTitle}</Text>
        </View>

        <View style={s.notedRow}>
          <View style={s.notedCol}>
            <Text>Noted by:</Text>
            <View style={s.sigSpace} />
            <Text style={s.sigName}>{signatories.deploymentManagerName || ' '}</Text>
            <Text style={s.sigTitle}>{signatories.deploymentManagerTitle}</Text>
          </View>
          <View style={s.notedCol}>
            <Text>Noted by:</Text>
            <View style={s.sigSpace} />
            <Text style={s.sigName}>{signatories.hrManagerName || ' '}</Text>
            <Text style={s.sigTitle}>{signatories.hrManagerTitle}</Text>
          </View>
        </View>
      </Page>
    </Document>
  )
}

function fmtDate(iso: string): string {
  // '2026-07-06' → 'July 6, 2026' (noon-UTC anchor keeps the calendar day stable)
  const d = new Date(iso + 'T12:00:00Z')
  return d.toLocaleDateString('en-PH', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' })
}
