'use client'

import { useRef, useState, useTransition } from 'react'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { parseWorkExperienceCsv, type WorkExpCsvRow } from '@/lib/roster/work-experience-import'
import { resolveAndImport, type ResolveAndImportResult } from './actions'
import { toast } from 'sonner'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

function Spinner() {
  return (
    <svg
      className="h-4 w-4 animate-spin"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
    >
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
      <path
        className="opacity-75"
        fill="currentColor"
        d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
      />
    </svg>
  )
}

function SuccessIcon() {
  return (
    <svg className="mt-0.5 h-5 w-5 shrink-0 text-green-600" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
      <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clipRule="evenodd" />
    </svg>
  )
}

function WarnIcon() {
  return (
    <svg className="mt-0.5 h-5 w-5 shrink-0 text-amber-600" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
      <path fillRule="evenodd" d="M8.485 2.495c.673-1.167 2.357-1.167 3.03 0l6.28 10.875c.673 1.167-.17 2.625-1.516 2.625H3.72c-1.347 0-2.189-1.458-1.515-2.625L8.485 2.495zM10 6a.75.75 0 01.75.75v3.5a.75.75 0 01-1.5 0v-3.5A.75.75 0 0110 6zm0 9a1 1 0 100-2 1 1 0 000 2z" clipRule="evenodd" />
    </svg>
  )
}

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------

export function WorkExperienceImportClient() {
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [parsedRows, setParsedRows] = useState<WorkExpCsvRow[] | null>(null)
  const [parseErrors, setParseErrors] = useState<string[]>([])
  const [fileName, setFileName] = useState<string | null>(null)
  const [result, setResult] = useState<ResolveAndImportResult | null>(null)
  const [importError, setImportError] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()

  function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    setFileName(file.name)
    setResult(null)
    setImportError(null)
    setParsedRows(null)
    setParseErrors([])

    const reader = new FileReader()
    reader.onload = (evt) => {
      const text = evt.target?.result
      if (typeof text !== 'string') return
      const { rows, errors } = parseWorkExperienceCsv(text)
      setParsedRows(rows)
      setParseErrors(errors)
    }
    reader.onerror = () => {
      setParsedRows([])
      setParseErrors(['Could not read the file. Try re-selecting it.'])
    }
    reader.readAsText(file)
  }

  function handleImport() {
    if (!parsedRows || parsedRows.length === 0) return
    setResult(null)
    setImportError(null)

    startTransition(async () => {
      const res = await resolveAndImport(parsedRows)
      if ('error' in res) {
        setImportError(res.error)
        toast.error(res.error)
        return
      }
      setResult(res)
      if (res.unmatchedCount === 0) {
        toast.success(`Imported ${res.inserted} work experience record${res.inserted === 1 ? '' : 's'}.`)
      } else {
        toast.warning(`Imported ${res.inserted} · ${res.unmatchedCount} unmatched (no employee found).`)
      }
    })
  }

  const previewRows = parsedRows?.slice(0, 10) ?? []
  const validCount = parsedRows?.length ?? 0
  const errorCount = parseErrors.length
  const canImport = validCount > 0 && !isPending

  return (
    <div className="space-y-4">
      {/* File input */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">Select CSV file</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <div>
            <label htmlFor="we-csv-file" className="block text-sm font-medium mb-1.5">
              CSV file (.csv)
            </label>
            <input
              id="we-csv-file"
              ref={fileInputRef}
              type="file"
              accept=".csv,text/csv"
              onChange={handleFileChange}
              className={cn(
                TAP_MD,
                'block w-full text-sm text-muted-foreground',
                'file:mr-4 file:py-2 file:px-4',
                'file:rounded-md file:border-0',
                'file:text-sm file:font-medium',
                'file:bg-primary file:text-primary-foreground',
                'hover:file:bg-primary/90 cursor-pointer',
              )}
              aria-describedby="we-csv-hint"
            />
            <p id="we-csv-hint" className="mt-1 text-xs text-muted-foreground">
              The file is parsed locally; a preview is shown before anything is saved.
            </p>
          </div>

          {fileName && parsedRows !== null && (
            <div className="text-sm text-muted-foreground">
              <span className="font-medium text-foreground">{fileName}</span>
              {' — '}
              <span className="text-green-700">{validCount} valid row{validCount !== 1 ? 's' : ''}</span>
              {errorCount > 0 && (
                <span className="ml-1 text-destructive">· {errorCount} error{errorCount !== 1 ? 's' : ''}</span>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Parse errors */}
      {parseErrors.length > 0 && (
        <Card className="border-destructive/40">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm text-destructive">Parse errors (rows skipped)</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="space-y-1 text-xs text-destructive list-disc list-inside">
              {parseErrors.map((err, i) => (
                <li key={i}>{err}</li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}

      {/* Preview table */}
      {parsedRows !== null && parsedRows.length > 0 && (
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm">
              Preview — first {Math.min(10, validCount)} of {validCount} valid row{validCount !== 1 ? 's' : ''}
            </CardTitle>
          </CardHeader>
          <CardContent className="p-0">
            <div className="overflow-x-auto rounded-b-lg">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Guard code</TableHead>
                    <TableHead>Full name</TableHead>
                    <TableHead>Employer</TableHead>
                    <TableHead>Position</TableHead>
                    <TableHead>Start</TableHead>
                    <TableHead>End</TableHead>
                    <TableHead>Security?</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {previewRows.map((row, i) => (
                    <TableRow key={i}>
                      <TableCell className="font-mono text-xs">{row.guardCode ?? '—'}</TableCell>
                      <TableCell className="text-xs">{row.fullName ?? '—'}</TableCell>
                      <TableCell className="text-xs">{row.employerName}</TableCell>
                      <TableCell className="text-xs">{row.positionTitle ?? '—'}</TableCell>
                      <TableCell className="text-xs whitespace-nowrap">{row.startDate ?? '—'}</TableCell>
                      <TableCell className="text-xs whitespace-nowrap">{row.endDate ?? 'ongoing'}</TableCell>
                      <TableCell className="text-xs">
                        {row.isSecurityRelated ? (
                          <span className="inline-flex items-center rounded-full bg-green-100 px-2 py-0.5 text-[10px] font-medium text-green-800">Yes</span>
                        ) : (
                          <span className="inline-flex items-center rounded-full bg-gray-100 px-2 py-0.5 text-[10px] font-medium text-gray-600">No</span>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Empty-state warning */}
      {parsedRows !== null && parsedRows.length === 0 && (
        <p className="text-sm text-muted-foreground">
          No valid rows found in the file. Check the error list above.
        </p>
      )}

      {/* Confirm button */}
      {parsedRows !== null && parsedRows.length > 0 && result === null && (
        <div className="flex items-center gap-3">
          <Button
            onClick={handleImport}
            disabled={!canImport}
            className={cn(TAP_MD, 'gap-2')}
          >
            {isPending && <Spinner />}
            {isPending ? 'Importing…' : `Confirm import (${validCount} row${validCount !== 1 ? 's' : ''})`}
          </Button>
          <p className="text-xs text-muted-foreground">
            Unrecognized employee codes/names will be skipped and reported.
          </p>
        </div>
      )}

      {/* Result summary */}
      {result !== null && (
        <div role="status" aria-live="polite">
          {result.unmatchedCount === 0 ? (
            <div className="flex items-start gap-3 rounded-lg border border-green-200 bg-green-50 p-4 text-sm">
              <SuccessIcon />
              <div>
                <p className="font-medium text-green-900">
                  Import complete — {result.inserted} record{result.inserted !== 1 ? 's' : ''} saved.
                </p>
                <p className="mt-0.5 text-green-800">
                  The Experience factor will now influence rankings in the Roster Builder and Fit engine.
                </p>
              </div>
            </div>
          ) : (
            <div className="flex items-start gap-3 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm">
              <WarnIcon />
              <div>
                <p className="font-medium text-amber-900">
                  Imported {result.inserted} record{result.inserted !== 1 ? 's' : ''} · {result.unmatchedCount} unmatched (no employee found)
                </p>
                {result.unmatchedSample.length > 0 && (
                  <div className="mt-1.5">
                    <p className="text-amber-800 text-xs mb-1">Sample of unmatched identifiers:</p>
                    <ul className="list-disc list-inside text-xs text-amber-900 space-y-0.5">
                      {result.unmatchedSample.map((s, i) => (
                        <li key={i} className="font-mono">{s}</li>
                      ))}
                    </ul>
                    {result.unmatchedCount > result.unmatchedSample.length && (
                      <p className="mt-1 text-xs text-amber-700">
                        …and {result.unmatchedCount - result.unmatchedSample.length} more. Correct the guard code or name and re-import those rows.
                      </p>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {importError !== null && (
        <div
          role="status"
          aria-live="assertive"
          className="rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive"
        >
          {importError}
        </div>
      )}
    </div>
  )
}
