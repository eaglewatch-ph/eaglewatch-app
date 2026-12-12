import React from 'react'
import { Document, Page } from '@react-pdf/renderer'
import { s } from './styles'
import { DmcPageBody, type DmcPdfProps } from './DmcPdf'

export function DmcBundlePdf({ sheets }: { sheets: DmcPdfProps[] }) {
  return (
    <Document>
      {sheets.map((sheet, i) => (
        <Page key={i} size="LEGAL" orientation="landscape" style={s.page}>
          <DmcPageBody {...sheet} />
        </Page>
      ))}
    </Document>
  )
}
