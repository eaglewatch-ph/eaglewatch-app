import React from 'react'
import { Document, Page, View, Image, Text } from '@react-pdf/renderer'
import { s } from './styles'
import { DmcPageBody, type DmcPdfProps } from './DmcPdf'

export function SignedDmcPdf(p: DmcPdfProps & { signatureDataUrl: string; signatoryName: string }) {
  const slot = (
    <View>
      <Image src={p.signatureDataUrl} style={{ height: 28, marginTop: 4 }} />
      <View style={s.sigLine}><Text>{p.signatoryName}</Text></View>
    </View>
  )
  return (
    <Document>
      <Page size="LEGAL" orientation="landscape" style={s.page}>
        <DmcPageBody {...p} approvedBySlot={slot} />
      </Page>
    </Document>
  )
}
